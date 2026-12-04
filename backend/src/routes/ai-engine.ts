/**
 * AI 引擎任务、AI 背调、海外竞标日报路由。
 *
 * 由 server.ts 拆分而来：代码逐字迁移，注册顺序与拆分前一致。
 * 共享逻辑与全局中间件在 ../server-core.ts。
 */
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { canSeeOwner, hasIamPermission, isPlatformIdentity, requireAuth } from "../auth.js";
import { AI_ENGINE_ADAPTERS, AI_ENGINE_CLAUDE_EFFORTS, AI_ENGINE_CLAUDE_MODELS, AI_ENGINE_CLI_EFFORTS, AI_ENGINE_CLI_MODELS, AI_ENGINE_CLI_RESEARCH_MODES, AI_ENGINE_CODEX_EFFORTS, AI_ENGINE_CODEX_MODELS, EMAIL_ENGINE_SOURCES, readTeamAiEngineSettings, RESEARCH_ENGINE_SOURCES, sanitizeTeamAiEngineSettings, writeTeamAiEngineSettings } from "../ai-engine-settings.js";
import { buildTeamBusinessContext } from "../business-context.js";
import { buildAcquisitionCliPrompt, buildTenderDailyCliPrompt, collectReportedTenderLines, type TenderDailyReport } from "../ai-engine-prompts.js";
import { type AiEngineJob } from "../ai-engine-jobs.js";
import { listEngineRunners, readEngineCliQueueStatus, waitForEngineCliTask, type EngineCliQueueView } from "../ai-engine-service.js";
import { autoPrecheckEmails, emailVerificationPolicy, getEmailVerification, verifyEmail } from "../email-verifier.js";
import { lookupDecisionMakerContacts, type DecisionMakerLookupContact } from "../lead-providers.js";
import { providerApiKeys } from "../provider-key-pool.js";
import {
  buildQuotaExhaustedMessage,
  recordProviderKeyQuotaUsage,
  selectProviderKeysForExecution
} from "../provider-quota-guard.js";
import { companyNameFromWebsiteReference, normalizeWebsiteReference, withProspectVerificationReport } from "../prospect-verification.js";
import { type Lead, type ProviderConnection, type SessionUser, type WebsiteOpportunity } from "../types.js";
import { getStore } from "../store.js";
import { formatPhoneForStorage } from "../phone-normalization.js";
import { queueWebsiteProbe, waitForWebsiteProbeAttempt, WebsiteProbeError } from "../website-probe.js";
import {
  asyncRoute,
  autoSaveResearchForReview,
  backgroundResearchRequestSchema,
  buildBackgroundResearch,
  companyProfileForTeam,
  contactEmailEntrySchema,
  createLeadFromSource,
  engineJobRepositoryOrNull,
  engineRequestWaitMs,
  finalizeEngineCliJob,
  getProviderConnection,
  listBackgroundResearchRecords,
  mergeEntityContactEmails,
  normalizeContactEmailEntries,
  normalizeResearchWebsiteUrl,
  persistBackgroundResearchRecord,
  persistCandidateChanges,
  persistProviderOpportunities,
  publicEngineJob,
  readProviderConnectionConfiguration,
  resolveLeadWebsite,
  runEngineCliJob,
  syncAcquisitionFindingsFromEvents,
  websiteContactAiExtractor,
  websiteDomainKey
} from "../server-core.js";

/**
 * 引擎作业的可见性。
 *
 * 这里刻意**不直接**用 canSeeOwner()：canSeeOwner 对已接入 IAM 的账号要求先由中间件
 * 解析 iamDataScope，否则只看 iamPermissions 就直接返回 false（auth.ts: `if (user.iamPermissions) return false;`）。
 * 引擎作业是「随用随建」的留档——创建它的业务员必须能回读自己的作业，
 * 所以规则是：本人作业永远可见 → 跨团队不可见 → 有 IAM 数据范围时按范围判 → 否则同团队管理员可见。
 */
function engineJobVisible(user: SessionUser, job: AiEngineJob) {
  if (job.ownerId && job.ownerId === user.id) return true;
  if (job.teamId && job.teamId !== user.teamId) return false;
  if (user.iamDataScope) return canSeeOwner(user, job.ownerId, job.teamId);
  if (isPlatformIdentity(user)) return false;
  return user.role === "admin" || user.role === "super_admin" || user.role === "manager";
}

const aiAcquisitionRequestSchema = z.object({
  goal: z.string().trim().max(500).optional().default(""),
  productKeywords: z.string().trim().max(300).optional().default(""),
  countries: z.string().trim().max(200).optional().default(""),
  industry: z.string().trim().max(200).optional().default(""),
  customerType: z.string().trim().max(200).optional().default(""),
  excludeKeywords: z.string().trim().max(200).optional().default(""),
  limit: z.coerce.number().int().min(1).max(30).optional().default(8),
  runnerId: z.string().trim().max(80).optional().default("")
});

// ---------------------------------------------------------------------------
// 海外竞标日报（工作主页 · CLI 通道）
//
// 「每天查询」的实现方式：服务器不做定时器，而是前端每次打开工作主页时调
// POST /api/tender-daily/run（不带 force）。幂等规则：
//   今天已有成功的日报 → 直接复用留档结果，不再打扰 CLI；
//   今天已有跑着的作业 → 返回同一份作业，绝不重复派发；
//   今天还没有       → 组提示词（公司资料里的主营产品 = 相关性锚点）派一次 CLI。
// 这样机器开着的第一个工作时段就会自动产出当天日报，也随时可以手动重查。
// ---------------------------------------------------------------------------

function tenderDailyDate() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * 竞标日报的相关性锚点：公司资料里的主营产品为空时，从团队自己的业务数据里
 * 推导高频产品词（搜客候选的业务方向 + 成交记录的产品）。推不出来就留空，
 * 让日报按「全球招标、通用工业品」口径跑，并在 notes 里说明局限。
 */
function teamProductKeywordFallback(teamId: string) {
  const store = getStore();
  const counts = new Map<string, number>();
  const bump = (value: unknown) => {
    const text = String(value || "").trim();
    if (!text) return;
    for (const token of text.split(/[，,、;；/|·]+/u).map((item) => item.trim()).filter((item) => item.length >= 2 && item.length <= 60)) {
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  };
  store.websiteOpportunities.filter((item) => item.teamId === teamId).forEach((item) => bump(item.business));
  store.deals.filter((item) => item.teamId === teamId).forEach((item) => bump(item.product));
  return [...counts.entries()].sort((left, right) => right[1] - left[1]).slice(0, 10).map(([token]) => token).join("、");
}

function tenderReportFromJob(job: AiEngineJob): TenderDailyReport | null {
  if (job.status !== "succeeded" || !job.resultJson) return null;
  try {
    const parsed = JSON.parse(job.resultJson) as { report?: TenderDailyReport };
    return parsed.report || null;
  } catch {
    return null;
  }
}

export function registerAiEngineRoutes(app: Express) {
  app.post("/api/ai-engine/acquire", requireAuth, asyncRoute(async (req, res) => {
    const body = aiAcquisitionRequestSchema.parse(req.body);
    if (!body.goal && !body.productKeywords && !body.industry) {
      res.status(400).json({ message: "请至少填写获客目标、产品关键词或行业之一" });
      return;
    }
    const searchBiz = await buildTeamBusinessContext(req.user!.teamId, {
      scene: "search",
      target: {
        business: [body.goal, body.productKeywords, body.industry, body.customerType].filter(Boolean).join(" "),
        country: body.countries
      }
    });
    const result = await runEngineCliJob(req.user!, {
      kind: "search",
      entityType: "prospect-acquisition",
      entityId: `acq_${Date.now()}`,
      request: { query: { ...body } },
      prompt: buildAcquisitionCliPrompt({
        goal: body.goal,
        productKeywords: body.productKeywords || searchBiz.matchedProductsEnglish,
        countries: body.countries || searchBiz.aiContext.targetMarkets,
        industry: body.industry,
        customerType: body.customerType,
        excludeKeywords: body.excludeKeywords || searchBiz.aiContext.excludedIndustries,
        limit: body.limit,
        ourBusinessContext: searchBiz.promptBlock
      }),
      runnerId: body.runnerId || undefined,
      waitMs: engineRequestWaitMs()
    });
    if (result.pending) {
      res.status(202).json({ acquisition: null, ...result });
      return;
    }
    res.json(result.payload);
  }));

  // ---------------------------------------------------------------------------
  // CLI 获客任务历史：引擎作业本就按 kind=search + entityType=prospect-acquisition
  // 留档在 ai_engine_jobs（request_json 存派单参数、result_json 存入池统计），
  // 这里把它翻出来给搜客任务队列重建历史卡——任务卡不再「刷新即蒸发」，
  // 历史以数据库为准，可见性沿用 engineJobVisible（本人 / 数据范围内 / 管理层）。
  // ---------------------------------------------------------------------------
  app.get("/api/ai-engine/acquire-history", requireAuth, asyncRoute(async (req, res) => {
    const repository = engineJobRepositoryOrNull();
    if (!repository) {
      res.status(503).json({ message: "AI 引擎作业需要 MySQL 持久化档位" });
      return;
    }
    const parseStored = (raw: string | null): Record<string, unknown> => {
      try { return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}; } catch { return {}; }
    };
    const jobs = (await repository.listTeamByKind(req.user!.teamId, "search", 80))
      .filter((job) => job.entityType === "prospect-acquisition" && engineJobVisible(req.user!, job))
      .slice(0, 12);
    res.json({
      jobs: jobs.map((job) => ({
        engineJob: publicEngineJob(job),
        request: (parseStored(job.requestJson).query || {}) as Record<string, unknown>,
        acquisition: (parseStored(job.resultJson).acquisition || null) as Record<string, unknown> | null
      }))
    });
  }));

  app.post("/api/ai-background-research", requireAuth, asyncRoute(async (req, res) => {
    const body = backgroundResearchRequestSchema.parse(req.body);
    const outcome = await buildBackgroundResearch(req.user!, body);
    if (!outcome) {
      res.status(404).json({
        message: body.entityType === "lead"
          ? "线索不存在或无权访问"
          : body.entityType === "customer"
            ? "客户不存在或无权访问"
            : "搜客候选不存在或无权访问"
      });
      return;
    }
    if (outcome.kind === "research") {
      await persistBackgroundResearchRecord(req.user!, outcome.research);
      res.json({ research: outcome.research, engineJob: null });
      return;
    }
    const result = await runEngineCliJob(req.user!, {
      kind: "research",
      entityType: body.entityType,
      entityId: body.entityId,
      request: { skeleton: outcome.skeleton },
      prompt: outcome.prompt,
      runnerId: body.runnerId,
      // 与获客口径一致：请求内只等 10 秒（任务创建 + 前几秒执行），到点 202 交前端轮询，
      // 等待动画点按钮即亮，不再让 HTTP 请求挂住背调页面 75 秒。
      waitMs: engineRequestWaitMs()
    });
    if (result.pending) {
      res.status(202).json({ research: null, ...result });
      return;
    }
    if (result.payload.failed) {
      res.status(400).json({ research: null, ...result.payload });
      return;
    }
    res.json(result.payload);
  }));

  /** 读取线索 / 客户 / 候选已自动保存的历史背调报告 */
  app.get("/api/ai-background-research/:entityType/:entityId", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["lead", "customer", "prospect"]).safeParse(req.params.entityType);
    if (!entityType.success) {
      res.status(400).json({ message: "不支持的背调对象类型" });
      return;
    }
    const entityId = String(req.params.entityId || "").trim();
    const store = getStore();
    const entity = entityType.data === "lead"
      ? store.leads.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId))
      : entityType.data === "customer"
        ? store.customers.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId))
        : store.websiteOpportunities.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId));
    if (!entity) {
      res.status(404).json({ message: "对象不存在或无权访问" });
      return;
    }
    const records = await listBackgroundResearchRecords(req.user!, entityType.data, entityId, 10);
    const parsePayload = (raw: string) => {
      try {
        const parsed = JSON.parse(raw || "null") as Record<string, unknown> | null;
        const inner = (parsed?.research as Record<string, unknown>) ?? parsed;
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          return { ...inner, entityType: entityType.data, entityId };
        }
        return inner;
      } catch {
        return null;
      }
    };
    const latest = records[0] || null;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      research: latest ? parsePayload(latest.payloadJson) : null,
      completedAt: latest?.createdAt || null,
      engine: latest?.engine || "",
      history: records.map((record) => ({
        id: record.id,
        score: record.score,
        verdict: record.verdict,
        summary: record.summary,
        engine: record.engine,
        crmOnly: record.crmOnly,
        createdAt: record.createdAt,
        research: parsePayload(record.payloadJson)
      }))
    });
  }));

  /** 把背调结果里勾选核实的字段写回到线索 / 客户 / 候选，并写入一条留痕记录 */
  app.post("/api/ai-background-research/:entityType/:entityId/apply", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["lead", "customer", "prospect"]).safeParse(req.params.entityType);
    if (!entityType.success) {
      res.status(400).json({ message: "不支持的背调对象类型" });
      return;
    }
    const body = z.object({
      company: z.string().trim().max(200).optional(),
      country: z.string().trim().max(80).optional(),
      website: z.string().trim().max(500).optional(),
      business: z.string().trim().max(300).optional(),
      contact: z.string().trim().max(120).optional(),
      email: z.string().trim().max(180).optional(),
      extraEmails: z.array(z.union([z.string(), contactEmailEntrySchema])).max(12).optional(),
      phone: z.string().trim().max(80).optional(),
      whatsapp: z.string().trim().max(80).optional(),
      remark: z.string().trim().max(1200).optional(),
      summary: z.string().trim().max(1200).optional(),
      verdict: z.string().trim().max(160).optional(),
      score: z.number().min(0).max(100).optional(),
      recordNote: z.boolean().optional().default(true)
    }).parse(req.body || {});
    const entityId = String(req.params.entityId || "").trim();
    const store = getStore();
    const now = new Date().toISOString();
    const updatedFields: string[] = [];

    if (entityType.data === "lead") {
      const lead = store.leads.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId));
      if (!lead) { res.status(404).json({ message: "线索不存在或无权访问" }); return; }
      if (body.company) { lead.company = body.company; updatedFields.push("公司名"); }
      if (body.country) { lead.country = body.country; updatedFields.push("国家/地区"); }
      if (body.website) { lead.sourceUrl = normalizeResearchWebsiteUrl(body.website) || body.website; updatedFields.push("公司官网"); }
      if (body.contact) { lead.contact = body.contact; updatedFields.push("联系人"); }
      if (body.email) { lead.email = body.email; updatedFields.push("邮箱"); }
      if (body.extraEmails?.length) {
        const merged = mergeEntityContactEmails(lead, body.extraEmails);
        if (merged.added.length) updatedFields.push(`备用邮箱(${merged.added.length}个)`);
      } else if (body.email && lead.extraEmails?.length) {
        lead.extraEmails = normalizeContactEmailEntries(lead.email, lead.extraEmails);
      }
      if (body.phone) { lead.phone = formatPhoneForStorage(body.phone, lead.country); updatedFields.push("电话"); }
      if (body.whatsapp) { lead.whatsapp = formatPhoneForStorage(body.whatsapp, lead.country); updatedFields.push("WhatsApp"); }
      const remarkText = body.remark || body.business || "";
      if (remarkText) {
        lead.remark = lead.remark && !lead.remark.includes(remarkText)
          ? `${lead.remark}\n${remarkText}`.slice(0, 1200)
          : remarkText;
        updatedFields.push("业务备注");
      }
      lead.lastActivityAt = "刚刚";
      if (body.recordNote || updatedFields.length) {
        const noteParts = [
          body.verdict ? `背调结论（${body.score ?? "-"}分）：${body.verdict}` : "已保存背调资料",
          body.summary ? body.summary.slice(0, 320) : "",
          updatedFields.length ? `已回写字段：${updatedFields.join("、")}` : ""
        ].filter(Boolean);
        store.leadActivities.unshift({
          id: `la_${randomUUID()}`,
          leadId: lead.id,
          type: "note",
          content: noteParts.join("；"),
          operatorId: req.user!.id,
          nextFollowAt: lead.nextFollowAt || "",
          createdAt: now
        });
      }
      await store.persist();
      res.json({ ok: true, lead, updatedFields });
      return;
    }

    if (entityType.data === "customer") {
      const customer = store.customers.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId));
      if (!customer) { res.status(404).json({ message: "客户不存在或无权访问" }); return; }
      if (body.company) { customer.company = body.company; updatedFields.push("公司名"); }
      if (body.country) { customer.country = body.country; updatedFields.push("国家/地区"); }
      if (body.website) { customer.website = normalizeResearchWebsiteUrl(body.website) || body.website; updatedFields.push("公司官网"); }
      if (body.contact) { customer.contact = body.contact; updatedFields.push("联系人"); }
      if (body.email) { customer.email = body.email; updatedFields.push("邮箱"); }
      if (body.extraEmails?.length) {
        const merged = mergeEntityContactEmails(customer, body.extraEmails);
        if (merged.added.length) updatedFields.push(`备用邮箱(${merged.added.length}个)`);
      } else if (body.email && customer.extraEmails?.length) {
        customer.extraEmails = normalizeContactEmailEntries(customer.email, customer.extraEmails);
      }
      if (body.phone) { customer.phone = formatPhoneForStorage(body.phone, customer.country); updatedFields.push("电话"); }
      if (body.whatsapp) { customer.whatsapp = formatPhoneForStorage(body.whatsapp, customer.country); updatedFields.push("WhatsApp"); }
      if (body.recordNote || updatedFields.length) {
        const noteParts = [
          body.verdict ? `背调结论（${body.score ?? "-"}分）：${body.verdict}` : "已保存背调资料",
          body.summary ? body.summary.slice(0, 320) : "",
          updatedFields.length ? `已回写字段：${updatedFields.join("、")}` : ""
        ].filter(Boolean);
        store.customerActivities.unshift({
          id: `ca_${randomUUID()}`,
          customerId: customer.id,
          type: "note",
          content: noteParts.join("；"),
          operatorId: req.user!.id,
          nextReminder: "",
          createdAt: now
        });
      }
      await store.persist();
      res.json({ ok: true, customer, updatedFields });
      return;
    }

    const prospect = store.websiteOpportunities.find((item) => item.id === entityId && canSeeOwner(req.user!, item.ownerId, item.teamId));
    if (!prospect) { res.status(404).json({ message: "搜客候选不存在或无权访问" }); return; }
    if (body.company) { prospect.company = body.company; updatedFields.push("公司名"); }
    if (body.country) { prospect.country = body.country; updatedFields.push("国家/地区"); }
    if (body.website) { prospect.website = normalizeResearchWebsiteUrl(body.website) || body.website; updatedFields.push("官网"); }
    if (body.business) { prospect.business = body.business; updatedFields.push("主营业务"); }
    if (body.contact) { prospect.contact = body.contact; updatedFields.push("联系人"); }
    if (body.email || body.phone || body.whatsapp) {
      const incoming = [body.email, body.phone, body.whatsapp].filter(Boolean) as string[];
      const existingTokens = String(prospect.contactInfo || "")
        .split(/\s*(?:\||\/|;|；|,|，)\s*/u)
        .map((token) => token.trim())
        .filter(Boolean);
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const token of [...incoming, ...existingTokens]) {
        const key = token.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(token);
      }
      prospect.contactInfo = merged.join(" | ").slice(0, 320);
      updatedFields.push("联系方式");
    }
    await persistCandidateChanges(store, [prospect], false);
    res.json({ ok: true, prospect, updatedFields });
  }));

  interface WebsiteInvestigateTask {
    id: string;
    ownerId: string;
    teamId: string;
    url: string;
    domain: string;
    company: string;
    entityType: "lead" | "prospect";
    entityId: string;
    candidateId: string;
    leadId: string;
    source?: "crm" | "ai" | "cli";
    status: "queued" | "probing" | "researching" | "completed" | "failed";
    stageText: string;
    probeEmails: string[];
    score?: number;
    verdict?: string;
    engineJobId?: string;
    queue?: EngineCliQueueView | null;
    error?: string;
    createdAt: string;
    updatedAt: string;
    completedAt?: string;
  }

  const websiteInvestigateTasks = new Map<string, WebsiteInvestigateTask>();

  function rememberInvestigateTask(task: WebsiteInvestigateTask) {
    websiteInvestigateTasks.set(task.id, task);
    while (websiteInvestigateTasks.size > 200) {
      const oldest = websiteInvestigateTasks.keys().next().value as string | undefined;
      if (!oldest) break;
      websiteInvestigateTasks.delete(oldest);
    }
  }

  const TLD_COUNTRY_MAP: Record<string, string> = {
    ".ae": "United Arab Emirates", ".sa": "Saudi Arabia", ".qa": "Qatar", ".kw": "Kuwait", ".om": "Oman",
    ".eg": "Egypt", ".de": "Germany", ".uk": "United Kingdom", ".fr": "France", ".it": "Italy",
    ".es": "Spain", ".nl": "Netherlands", ".pl": "Poland", ".au": "Australia", ".ca": "Canada",
    ".jp": "Japan", ".br": "Brazil", ".mx": "Mexico", ".in": "India", ".tr": "Turkey",
    ".sg": "Singapore", ".my": "Malaysia", ".th": "Thailand", ".vn": "Vietnam", ".id": "Indonesia",
    ".za": "South Africa", ".kr": "South Korea", ".us": "United States"
  };

  async function registerWebsiteInvestigateTarget(
    user: SessionUser,
    rawUrl: string,
    countryInput: string,
    target: "lead" | "prospect",
    initialNote?: string
  ) {
    const rawNormalized = normalizeResearchWebsiteUrl(rawUrl);
    if (!rawNormalized) {
      return { ok: false as const, status: 400, message: "请输入有效的公司官网地址（例如 https://example.com）" };
    }
    const httpsUrl = rawNormalized.replace(/^http:\/\//iu, "https://");
    const website = normalizeWebsiteReference(httpsUrl);
    const domain = websiteDomainKey(website);
    if (!domain || !domain.includes(".")) {
      return { ok: false as const, status: 400, message: "无法识别该网址的合法域名，请检查后重试" };
    }
    if ([".cn", ".hk", ".mo", ".tw"].some((suffix) => domain.endsWith(suffix))) {
      return { ok: false as const, status: 403, message: "按合规策略，中国及港澳台域名不支持自动官网探测与调查" };
    }
    const inferredCountry = countryInput.trim()
      || Object.entries(TLD_COUNTRY_MAP).find(([suffix]) => domain.endsWith(suffix))?.[1]
      || "";

    const store = getStore();
    await store.reloadProspectCandidates?.();
    let candidate = store.websiteOpportunities.find((item) =>
      item.teamId === user.teamId
      && item.ownerId === user.id
      && websiteDomainKey(item.website || "") === domain
    );
    const createdAt = new Date().toISOString();
    const placeholder = (value?: string) => !value?.trim() || /^(?:待核实|待人工核实|待维护|待确认|未知|-|—)$/u.test(value.trim());
    if (!candidate) {
      const fresh = withProspectVerificationReport({
        id: `web_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        company: companyNameFromWebsiteReference(website),
        business: "待核实",
        country: inferredCountry || "待核实",
        website,
        contact: "待核实",
        contactInfo: "",
        description: "通过网址一键调查登记。",
        ownerId: user.id,
        teamId: user.teamId,
        status: "preview",
        shortlistedAt: target === "prospect" ? createdAt : undefined,
        createdAt,
        parseMode: "reference",
        source: "website-reference",
        sourceLabel: "网址一键调查",
        sourceEvidence: []
      }, createdAt);
      const persistence = persistProviderOpportunities([fresh], { rawCount: 1, deduplicatedCount: 0 });
      await persistCandidateChanges(store, persistence.opportunities, true);
      candidate = store.websiteOpportunities.find((item) => item.id === persistence.opportunities[0]?.id) || persistence.opportunities[0];
    } else if (inferredCountry && placeholder(candidate.country)) {
      candidate.country = inferredCountry;
    }

    let lead: Lead | null = null;
    if (target === "lead") {
      lead = store.leads.find((item) =>
        !item.deletedAt
        && canSeeOwner(user, item.ownerId, item.teamId)
        && ((candidate!.leadId && item.id === candidate!.leadId) || websiteDomainKey(resolveLeadWebsite(item)) === domain)
      ) || null;
      if (!lead) {
        const created = createLeadFromSource(user, {
          company: !placeholder(candidate.company) ? candidate.company : companyNameFromWebsiteReference(website),
          contact: !placeholder(candidate.contact) ? candidate.contact : "",
          country: !placeholder(candidate.country) ? candidate.country : inferredCountry,
          email: "",
          phone: "",
          wechat: "",
          source: "网址一键调查",
          intent: "中",
          stage: "新线索",
          estimatedAmount: 0,
          nextFollowAt: "",
          remark: !placeholder(candidate.business) ? candidate.business : "",
          inquiryContent: "",
          sourceType: "outbound",
          sourceChannel: "website-investigate",
          sourceCampaign: "",
          externalId: "",
          sourceUrl: website,
          website
        });
        lead = created.lead;
      } else {
        if (!lead.sourceUrl) lead.sourceUrl = website;
        if (inferredCountry && placeholder(lead.country)) lead.country = inferredCountry;
      }
      candidate.leadId = lead.id;
      if (initialNote) {
        store.leadActivities.unshift({
          id: `la_inv_${randomUUID().slice(0, 12)}`,
          leadId: lead.id,
          type: "note",
          content: initialNote,
          operatorId: user.id,
          nextFollowAt: lead.nextFollowAt || "",
          createdAt
        });
      }
      await store.persist();
      await persistCandidateChanges(store, [candidate], false);
    }

    const entityType: "lead" | "prospect" = target === "lead" && lead ? "lead" : "prospect";
    const entityId = entityType === "lead" ? lead!.id : candidate.id;
    return {
      ok: true as const,
      website,
      domain,
      inferredCountry,
      candidate,
      lead,
      entityType,
      entityId
    };
  }

  async function executeWebsiteInvestigatePipeline(
    user: SessionUser,
    reg: {
      website: string;
      domain: string;
      inferredCountry: string;
      candidate: WebsiteOpportunity;
      lead: Lead | null;
      entityType: "lead" | "prospect";
      entityId: string;
    },
    options: { source?: "crm" | "ai" | "cli"; runnerId?: string; asyncMode: boolean },
    task?: WebsiteInvestigateTask
  ) {
    const store = getStore();
    const { candidate, lead, website, inferredCountry, entityType, entityId } = reg;
    const placeholder = (value?: string) => !value?.trim() || /^(?:待核实|待人工核实|待维护|待确认|未知|-|—)$/u.test(value.trim());

    if (task) {
      task.status = "probing";
      task.stageText = "正在访问官网公开页面提取公司信息与邮箱…";
      task.updatedAt = new Date().toISOString();
    }

    let probeStatus: "completed" | "failed" | "skipped" = "skipped";
    let probeMessage = "已跳过官网探测";
    let probeEvidence = candidate.websiteProbeAttempts?.[0]?.evidence || null;
    if (probeEvidence) {
      probeStatus = "completed";
      probeMessage = "已复用 24 小时内官网探测结果";
    } else if (!["test", "e2e"].includes(process.env.NODE_ENV || "")) {
      try {
        const queued = await queueWebsiteProbe(
          store,
          candidate,
          user.id,
          async (current) => { await persistCandidateChanges(store, [current], false); },
          { extractPublicContacts: websiteContactAiExtractor(user), allowUnidentifiedCountry: true }
        );
        const finished = await waitForWebsiteProbeAttempt(store, candidate.id, queued.attempt.id, options.asyncMode ? 20_000 : 15_000);
        probeEvidence = finished?.evidence || null;
        if (probeEvidence) {
          probeStatus = "completed";
          probeMessage = "官网公开页面探测完成";
        } else {
          probeStatus = finished?.status === "failed" ? "failed" : "skipped";
          probeMessage = finished?.failureMessage || "官网可访问但未提取到结构化公开字段";
        }
      } catch (error) {
        probeStatus = "failed";
        probeMessage = error instanceof WebsiteProbeError || error instanceof Error ? error.message : "官网探测失败";
      }
    }

    const probedCompany = probeEvidence?.legalName || probeEvidence?.organizationName || "";
    const probedCountry = probeEvidence?.addressCountry || inferredCountry;
    const probedBusiness = probeEvidence?.businessCategory || "";
    const probedEmailsRaw: Array<{ email: string; name?: string; title?: string; source?: string }> = [];
    const seenProbedEmail = new Set<string>();
    const pushProbedEmail = (email: string, name?: string, title?: string, source?: string) => {
      const clean = String(email || "").trim();
      const key = clean.toLowerCase();
      if (!clean || !clean.includes("@") || seenProbedEmail.has(key)) return;
      seenProbedEmail.add(key);
      probedEmailsRaw.push({ email: clean, name, title, source });
    };
    for (const contactItem of probeEvidence?.aiStructuredContacts || []) {
      for (const email of contactItem.emails || []) {
        pushProbedEmail(email, contactItem.kind === "person" ? contactItem.name : "", contactItem.title || "", "官网探测");
      }
    }
    for (const email of probeEvidence?.publicContactEmails || []) {
      pushProbedEmail(email, "", "", "官网探测");
    }
    if (probeEvidence?.publicContactEmail) {
      pushProbedEmail(probeEvidence.publicContactEmail, "", "", "官网探测");
    }
    const probedEmail = probedEmailsRaw[0]?.email || "";
    const allProbedEmails = probedEmailsRaw.map((item) => item.email);
    const probedPhone = probeEvidence?.publicContactPhones?.[0]
      || probeEvidence?.aiStructuredContacts?.flatMap((item) => [...(item.phones || []), ...(item.whatsapp || [])])[0]
      || "";
    const probedContact = probeEvidence?.aiStructuredContacts?.find((item) => item.kind === "person" && item.name)?.name
      || probeEvidence?.publicContactNames?.[0]?.name
      || "";
    if (probedCompany && (placeholder(candidate.company) || candidate.company.toLowerCase() === companyNameFromWebsiteReference(website).toLowerCase())) {
      candidate.company = probedCompany;
    }
    if (probedCountry && placeholder(candidate.country)) candidate.country = probedCountry;
    if (probedBusiness && placeholder(candidate.business)) candidate.business = probedBusiness;
    if (probedContact && placeholder(candidate.contact)) candidate.contact = probedContact;
    if ((probedEmail || probedPhone) && !candidate.contactInfo) {
      candidate.contactInfo = allProbedEmails.length ? allProbedEmails.join(" / ") : probedPhone;
    }
    await persistCandidateChanges(store, [candidate], false);
    if (allProbedEmails.length) {
      void autoPrecheckEmails(user.teamId, allProbedEmails).catch(() => undefined);
    }
    if (lead) {
      if (probedCompany && (placeholder(lead.company) || /^https?:\/\//iu.test(lead.company) || lead.company.toLowerCase() === companyNameFromWebsiteReference(website).toLowerCase())) {
        lead.company = probedCompany;
      }
      if (probedCountry && placeholder(lead.country)) lead.country = probedCountry;
      if (!lead.sourceUrl) lead.sourceUrl = website;
      if (probedContact && !lead.contact) lead.contact = probedContact;
      if (probedEmailsRaw.length) mergeEntityContactEmails(lead, probedEmailsRaw);
      if (probedPhone && !lead.phone) lead.phone = probedPhone;
      if (probedBusiness && !lead.remark) lead.remark = probedBusiness;
      await store.persist();
    }

    const probeSummary = {
      status: probeStatus,
      message: probeMessage,
      company: probedCompany,
      country: probedCountry,
      business: probedBusiness,
      email: probedEmail,
      emails: allProbedEmails,
      phone: probedPhone,
      contact: probedContact
    };
    if (task) {
      task.probeEmails = allProbedEmails;
      task.company = lead?.company || candidate.company || task.company;
      task.status = "researching";
      task.stageText = allProbedEmails.length
        ? `官网探测发现 ${allProbedEmails.length} 个邮箱，正在后台执行背景调查…`
        : "官网探测完成，正在后台执行背景调查…";
      task.updatedAt = new Date().toISOString();
    }

    const outcome = await buildBackgroundResearch(user, {
      entityType,
      entityId,
      source: options.source,
      runnerId: options.runnerId || undefined
    });
    if (!outcome) {
      if (task) {
        task.status = "failed";
        task.error = "未能发起背景调查";
        task.stageText = "未能发起背景调查";
        task.updatedAt = new Date().toISOString();
      }
      return { kind: "error" as const, probeSummary, message: "调查对象创建成功，但未能发起背调" };
    }
    if (outcome.kind === "research") {
      await persistBackgroundResearchRecord(user, outcome.research);
      const saved = await autoSaveResearchForReview(user, outcome.research, {
        notify: options.asyncMode,
        label: options.asyncMode ? "后台网址调查" : "网址一键调查"
      });
      if (task) {
        task.status = "completed";
        task.company = saved.company || outcome.research.company || task.company;
        task.score = outcome.research.score;
        task.verdict = outcome.research.verdict;
        task.stageText = "后台调查已完成并自动保存，可点击审阅";
        task.completedAt = new Date().toISOString();
        task.updatedAt = task.completedAt;
      }
      return { kind: "research" as const, probeSummary, research: outcome.research };
    }
    const cliResult = await runEngineCliJob(user, {
      kind: "research",
      entityType,
      entityId,
      request: { skeleton: outcome.skeleton, autoReviewBackfill: true },
      prompt: outcome.prompt,
      runnerId: options.runnerId || undefined,
      waitMs: options.asyncMode ? 0 : engineRequestWaitMs()
    });
    if (task) {
      const jobId = cliResult.pending
        ? (cliResult.engineJob as { id?: string } | undefined)?.id
        : ((cliResult.payload.engineJob as { id?: string } | undefined)?.id);
      if (jobId) task.engineJobId = jobId;
      if (cliResult.pending) {
        task.status = "researching";
        task.queue = cliResult.queue || null;
        task.stageText = cliResult.queue?.label || "本机 CLI 正在后台背调，完成后自动保存并通知审阅…";
      } else {
        const resPayload = cliResult.payload as { failed?: boolean; message?: string; research?: { company?: string; score?: number; verdict?: string } };
        if (resPayload?.failed) {
          task.status = "failed";
          const errText = resPayload.message || "CLI 调查失败";
          task.error = errText;
          task.stageText = errText;
        } else {
          task.status = "completed";
          task.company = resPayload?.research?.company || task.company;
          task.score = resPayload?.research?.score;
          task.verdict = resPayload?.research?.verdict;
          task.stageText = "CLI 后台调查已完成并自动保存，可点击审阅";
          task.completedAt = new Date().toISOString();
        }
      }
      task.updatedAt = new Date().toISOString();
    }
    return { kind: "cli" as const, probeSummary, cliResult };
  }

  /** 查询当前用户的网址后台调查进度（含 CLI 作业自动同步收尾） */
  app.get("/api/website-investigate/tasks", requireAuth, asyncRoute(async (req, res) => {
    const user = req.user!;
    const entityTypeFilter = typeof req.query.entityType === "string" ? req.query.entityType : "";
    const entityIdFilter = typeof req.query.entityId === "string" ? req.query.entityId : "";
    const mine = [...websiteInvestigateTasks.values()]
      .filter((t) =>
        t.ownerId === user.id
        && t.teamId === user.teamId
        && (!entityTypeFilter || t.entityType === entityTypeFilter)
        && (!entityIdFilter || t.entityId === entityIdFilter)
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 30);

    const repo = engineJobRepositoryOrNull();
    for (const task of mine) {
      if (task.status === "researching" && task.engineJobId && repo) {
        const job = await repo.get(task.engineJobId).catch(() => null);
        if (!job) continue;
        if (job.status === "running" && job.cliTaskId) {
          const snapshot = await waitForEngineCliTask(user, job.cliTaskId, 100).catch(() => null);
          if (snapshot && ["succeeded", "failed", "cancelled"].includes(snapshot.status)) {
            const finalized = await finalizeEngineCliJob(user, job, snapshot).catch(() => null);
            if (finalized && !finalized.pending) {
              const fp = finalized as { failed?: boolean; message?: string; research?: { company?: string; score?: number; verdict?: string } };
              if (fp.failed) {
                task.status = "failed";
                const errText = fp.message || "CLI 调查失败";
                task.error = errText;
                task.stageText = errText;
                task.queue = null;
              } else {
                task.status = "completed";
                task.company = fp.research?.company || task.company;
                task.score = fp.research?.score;
                task.verdict = fp.research?.verdict;
                task.stageText = "CLI 后台调查已完成并自动保存，可点击审阅";
                task.queue = null;
                task.completedAt = new Date().toISOString();
              }
              task.updatedAt = new Date().toISOString();
            }
          } else {
            const queue = await readEngineCliQueueStatus(user, job.cliTaskId).catch(() => null);
            task.queue = queue;
            if (queue?.label) {
              task.stageText = queue.label;
              task.updatedAt = new Date().toISOString();
            }
          }
        } else if (job.status === "succeeded") {
          try {
            const parsed = JSON.parse(job.resultJson || "{}") as { research?: { company?: string; score?: number; verdict?: string } };
            task.company = parsed.research?.company || task.company;
            task.score = parsed.research?.score;
            task.verdict = parsed.research?.verdict;
          } catch { /* ignore */ }
          task.status = "completed";
          task.stageText = "CLI 后台调查已完成并自动保存，可点击审阅";
          task.queue = null;
          const finishedIso = job.finishedAt || new Date().toISOString();
          task.completedAt = finishedIso;
          task.updatedAt = finishedIso;
        } else if (job.status === "failed") {
          task.status = "failed";
          const errText = job.errorMessage || "CLI 调查未完成";
          task.error = errText;
          task.stageText = errText;
          task.queue = null;
          task.updatedAt = job.finishedAt || new Date().toISOString();
        }
      }
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({ tasks: mine });
  }));

  /**
   * 网址一键调查：粘贴 1 个或多个海外潜在客户网址。
   * - async=true（前端默认）：立即登记建档并返回 202，后台自动完成官网探测 + 背调 + 自动补全保存 + 站内审阅通知；
   * - async=false（兼容同步调用）：串行完成并返回完整结果。
   */
  app.post("/api/website-investigate", requireAuth, asyncRoute(async (req, res) => {
    const body = z.object({
      url: z.string().trim().max(500).optional(),
      urls: z.array(z.string().trim().min(3).max(500)).min(1).max(10).optional(),
      country: z.string().trim().max(80).optional().default(""),
      target: z.enum(["lead", "prospect"]).optional().default("lead"),
      source: z.enum(["crm", "ai", "cli"]).optional(),
      runnerId: z.string().trim().max(80).optional().default(""),
      async: z.boolean().optional().default(false)
    }).parse(req.body || {});
    const user = req.user!;
    const rawList = (body.urls?.length ? body.urls : body.url ? [body.url] : [])
      .map((item) => item.trim())
      .filter(Boolean);
    if (!rawList.length) {
      res.status(400).json({ message: "请输入有效的客户网址" });
      return;
    }

    if (body.async) {
      const accepted: Array<{
        reg: Extract<Awaited<ReturnType<typeof registerWebsiteInvestigateTarget>>, { ok: true }>;
        task: WebsiteInvestigateTask;
      }> = [];
      const rejected: Array<{ url: string; message: string }> = [];

      for (const rawUrl of rawList) {
        const reg = await registerWebsiteInvestigateTarget(
          user,
          rawUrl,
          body.country,
          body.target,
          `已提交网址后台调查（${rawUrl}），系统正在后台自动探测官网并执行背景调查，完成后自动保存供审阅。`
        );
        if (!reg.ok) {
          rejected.push({ url: rawUrl, message: reg.message });
          continue;
        }
        const now = new Date().toISOString();
        const task: WebsiteInvestigateTask = {
          id: `winv_${randomUUID().slice(0, 12)}`,
          ownerId: user.id,
          teamId: user.teamId,
          url: reg.website,
          domain: reg.domain,
          company: reg.lead?.company || reg.candidate.company,
          entityType: reg.entityType,
          entityId: reg.entityId,
          candidateId: reg.candidate.id,
          leadId: reg.lead?.id || "",
          source: body.source,
          status: "queued",
          stageText: "已建档排队，即将开始官网探测与背景调查…",
          probeEmails: [],
          createdAt: now,
          updatedAt: now
        };
        rememberInvestigateTask(task);
        accepted.push({ reg, task });
      }

      if (!accepted.length) {
        res.status(rejected[0]?.message.includes("合规") ? 403 : 400).json({
          message: rejected[0]?.message || "没有有效的海外客户网址可提交",
          rejected
        });
        return;
      }

      // 脱离当前 HTTP 请求，在后台顺序完成探测 + 背调 + 自动保存 + 通知
      void (async () => {
        for (const item of accepted) {
          try {
            await executeWebsiteInvestigatePipeline(
              user,
              item.reg,
              { source: body.source, runnerId: body.runnerId || undefined, asyncMode: true },
              item.task
            );
          } catch (error) {
            item.task.status = "failed";
            item.task.error = error instanceof Error ? error.message : "后台调查异常";
            item.task.stageText = item.task.error;
            item.task.updatedAt = new Date().toISOString();
          }
        }
      })();

      res.status(202).json({
        accepted: true,
        async: true,
        tasks: accepted.map((item) => item.task),
        rejected,
        candidate: accepted[0].reg.candidate,
        lead: accepted[0].reg.lead,
        entityType: accepted[0].reg.entityType,
        entityId: accepted[0].reg.entityId,
        message: `已提交 ${accepted.length} 个网址至后台自动调查，完成后将自动保存并通知审阅`
      });
      return;
    }

    // 同步模式（兼容既有单网址接口调用与自动化测试）
    const reg = await registerWebsiteInvestigateTarget(user, rawList[0], body.country, body.target);
    if (!reg.ok) {
      res.status(reg.status).json({ message: reg.message });
      return;
    }
    const run = await executeWebsiteInvestigatePipeline(
      user,
      reg,
      { source: body.source, runnerId: body.runnerId || undefined, asyncMode: false }
    );
    if (run.kind === "error") {
      res.status(500).json({ message: run.message, candidate: reg.candidate, lead: reg.lead, probe: run.probeSummary });
      return;
    }
    if (run.kind === "research") {
      res.json({
        candidate: reg.candidate,
        lead: reg.lead,
        probe: run.probeSummary,
        entityType: reg.entityType,
        entityId: reg.entityId,
        research: run.research,
        engineJob: null,
        pending: false
      });
      return;
    }
    if (run.cliResult.pending) {
      res.status(202).json({
        candidate: reg.candidate,
        lead: reg.lead,
        probe: run.probeSummary,
        entityType: reg.entityType,
        entityId: reg.entityId,
        research: null,
        ...run.cliResult
      });
      return;
    }
    res.json({
      candidate: reg.candidate,
      lead: reg.lead,
      probe: run.probeSummary,
      entityType: reg.entityType,
      entityId: reg.entityId,
      ...run.cliResult.payload
    });
  }));

  const ENRICH_PROVIDER_META: Record<"hunter" | "apollo" | "clearout", { label: string; defaultBaseUrl: string }> = {
    hunter: { label: "Hunter.io", defaultBaseUrl: "https://api.hunter.io/v2" },
    apollo: { label: "Apollo.io", defaultBaseUrl: "https://api.apollo.io" },
    clearout: { label: "Clearout.io", defaultBaseUrl: "https://api.clearout.io/v2" }
  };

  function resolveEnrichProviderCredential(user: SessionUser, providerId: "hunter" | "apollo" | "clearout"): {
    apiKey: string;
    baseUrl: string;
    connection?: ProviderConnection;
    apiKeys?: string[];
  } | null {
    const conn = getProviderConnection(user, providerId);
    const read = readProviderConnectionConfiguration(conn);
    if (read.readable && conn?.status === "active" && read.configuration.apiKey) {
      return {
        apiKey: read.configuration.apiKey,
        baseUrl: read.configuration.baseUrl || ENRICH_PROVIDER_META[providerId].defaultBaseUrl,
        connection: conn,
        apiKeys: providerApiKeys(read.configuration)
      };
    }
    // 兼容：若用户在「邮箱验证」里配了 Clearout / Hunter 的 Key，也自动复用
    const verifyPolicy = emailVerificationPolicy();
    if ((providerId === "clearout" || providerId === "hunter") && verifyPolicy.provider === providerId && verifyPolicy.apiKey) {
      return {
        apiKey: verifyPolicy.apiKey,
        baseUrl: ENRICH_PROVIDER_META[providerId].defaultBaseUrl
      };
    }
    return null;
  }

  app.get("/api/contacts/enrich-providers", requireAuth, (req, res) => {
    const providers = (["hunter", "apollo", "clearout"] as const).map((id) => ({
      id,
      label: ENRICH_PROVIDER_META[id].label,
      configured: Boolean(resolveEnrichProviderCredential(req.user!, id))
    }));
    res.json({ providers });
  });

  /**
   * 手动按需调用 Hunter.io / Apollo.io / Clearout.io 查找指定线索/客户/候选的决策人邮箱。
   * 仅由用户手动点击触发，不自动消耗付费额度。
   */
  app.post("/api/contacts/enrich-lookup", requireAuth, asyncRoute(async (req, res) => {
    const body = z.object({
      entityType: z.enum(["lead", "customer", "prospect"]),
      entityId: z.string().trim().min(1).max(120),
      providers: z.array(z.enum(["hunter", "apollo", "clearout"])).min(1).max(3).optional(),
      domain: z.string().trim().max(255).optional().default(""),
      contactName: z.string().trim().max(120).optional().default(""),
      verifyFound: z.boolean().optional().default(false)
    }).parse(req.body || {});
    const user = req.user!;
    const store = getStore();
    let company = "";
    let website = "";
    let existingEmails: string[] = [];

    if (body.entityType === "lead") {
      const lead = store.leads.find((item) => item.id === body.entityId && canSeeOwner(user, item.ownerId, item.teamId));
      if (!lead) { res.status(404).json({ message: "线索不存在或无权访问" }); return; }
      company = lead.company;
      website = resolveLeadWebsite(lead);
      existingEmails = [lead.email, ...(lead.extraEmails || []).map((item) => item.email)].filter(Boolean);
    } else if (body.entityType === "customer") {
      const customer = store.customers.find((item) => item.id === body.entityId && canSeeOwner(user, item.ownerId, item.teamId));
      if (!customer) { res.status(404).json({ message: "客户不存在或无权访问" }); return; }
      company = customer.company;
      website = customer.website || "";
      existingEmails = [customer.email || "", ...(customer.extraEmails || []).map((item) => item.email)].filter(Boolean);
    } else {
      const prospect = store.websiteOpportunities.find((item) => item.id === body.entityId && canSeeOwner(user, item.ownerId, item.teamId));
      if (!prospect) { res.status(404).json({ message: "候选不存在或无权访问" }); return; }
      company = prospect.company;
      website = prospect.website || "";
      existingEmails = (prospect.extractedContacts || []).flatMap((item) => item.emails || []);
    }

    const extractDomain = (raw: string) => {
      const text = raw.trim();
      if (!text) return "";
      if (text.includes("@") && !text.includes("://")) {
        const host = text.split("@")[1]?.toLowerCase() || "";
        if (/^(gmail|googlemail|outlook|hotmail|live|yahoo|qq|163|126|sina|foxmail|icloud)\./.test(host)) return "";
        return host;
      }
      return websiteDomainKey(normalizeResearchWebsiteUrl(text) || text);
    };
    const domain = extractDomain(body.domain)
      || extractDomain(website)
      || existingEmails.map((item) => extractDomain(item)).find(Boolean)
      || "";
    if (!domain || !domain.includes(".")) {
      res.status(400).json({ message: "未识别到客户企业域名，请先补充公司官网或在弹窗中填入域名后再查找" });
      return;
    }

    const requestedProviders = body.providers?.length
      ? body.providers
      : (["hunter", "apollo", "clearout"] as const).filter((id) => Boolean(resolveEnrichProviderCredential(user, id)));
    const providersToCheck = requestedProviders.length ? requestedProviders : (["hunter", "apollo", "clearout"] as const);
    const existingSet = new Set(existingEmails.map((item) => item.trim().toLowerCase()));

    const providerStatuses: Array<{
      provider: "hunter" | "apollo" | "clearout";
      label: string;
      configured: boolean;
      status: "ok" | "unconfigured" | "error";
      count: number;
      message: string;
    }> = [];
    const collected: DecisionMakerLookupContact[] = [];

    await Promise.all(providersToCheck.map(async (providerId) => {
      const label = ENRICH_PROVIDER_META[providerId].label;
      const cred = resolveEnrichProviderCredential(user, providerId);
      if (!cred) {
        providerStatuses.push({
          provider: providerId,
          label,
          configured: false,
          status: "unconfigured",
          count: 0,
          message: `尚未配置 ${label} API Key，请先到「AI 配置」中填写并启用`
        });
        return;
      }
      try {
        let hits: DecisionMakerLookupContact[] = [];
        if (cred.connection && cred.apiKeys?.length) {
          const selection = selectProviderKeysForExecution({
            providerId,
            connection: cred.connection,
            apiKeys: cred.apiKeys
          });
          if (selection.blockedByQuota) {
            throw new Error(buildQuotaExhaustedMessage(label, cred.apiKeys.length, selection.policy));
          }
          let lastError: unknown = null;
          let succeeded = false;
          for (let idx = 0; idx < selection.candidates.length; idx += 1) {
            const candidate = selection.candidates[idx]!;
            try {
              hits = await lookupDecisionMakerContacts(
                providerId,
                { apiKey: candidate.apiKey, baseUrl: cred.baseUrl },
                { domain, company, contactName: body.contactName }
              );
              recordProviderKeyQuotaUsage(cred.connection, providerId, candidate.keyId, 1);
              try {
                await store.persistProviderConnectionQuotaPolicy?.(cred.connection);
              } catch {
                // Keep completed lookup result if persistence fails.
              }
              succeeded = true;
              break;
            } catch (candidateErr) {
              lastError = candidateErr;
              const msg = candidateErr instanceof Error ? candidateErr.message : "";
              const looksQuotaOrRate = /429|402|403|quota|limit|credit|exhausted|rate/i.test(msg);
              if (!looksQuotaOrRate || idx === selection.candidates.length - 1) throw candidateErr;
            }
          }
          if (!succeeded && lastError) throw lastError;
        } else {
          hits = await lookupDecisionMakerContacts(providerId, cred, {
            domain,
            company,
            contactName: body.contactName
          });
        }
        collected.push(...hits);
        providerStatuses.push({
          provider: providerId,
          label,
          configured: true,
          status: "ok",
          count: hits.length,
          message: hits.length ? `找到 ${hits.length} 条联系人记录` : "未在该域名下查到公开决策人邮箱"
        });
      } catch (error) {
        providerStatuses.push({
          provider: providerId,
          label,
          configured: true,
          status: "error",
          count: 0,
          message: error instanceof Error ? error.message : `${label} 查询失败`
        });
      }
    }));

    // 去重并合并（同邮箱保留高置信度与更完整姓名职位）
    const deduped = new Map<string, DecisionMakerLookupContact>();
    for (const item of collected) {
      const key = (item.email || `${item.name}|${item.title}`).trim().toLowerCase();
      if (!key) continue;
      const prev = deduped.get(key);
      if (!prev) {
        deduped.set(key, { ...item });
      } else {
        deduped.set(key, {
          ...prev,
          name: prev.name || item.name,
          title: prev.title || item.title,
          confidence: Math.max(prev.confidence, item.confidence),
          verificationHint: prev.verificationHint || item.verificationHint
        });
      }
    }
    const foundEmails = [...deduped.values()].map((item) => item.email).filter(Boolean);
    if (foundEmails.length) {
      if (body.verifyFound) {
        await Promise.all(foundEmails.slice(0, 10).map((email) => verifyEmail(user.teamId, email).catch(() => undefined)));
      } else {
        await autoPrecheckEmails(user.teamId, foundEmails).catch(() => undefined);
      }
    }
    const results = [...deduped.values()]
      .sort((a, b) => (Number(Boolean(b.email)) - Number(Boolean(a.email))) || (b.confidence - a.confidence))
      .map((item) => {
        const verifyRecord = item.email ? getEmailVerification(user.teamId, item.email) : undefined;
        return {
          ...item,
          sourceLabel: ENRICH_PROVIDER_META[item.source].label,
          alreadySaved: item.email ? existingSet.has(item.email.trim().toLowerCase()) : false,
          verifiedStatus: verifyRecord?.status || "",
          verifiedReason: verifyRecord?.reason || ""
        };
      });

    res.json({
      domain,
      company,
      results,
      providerStatuses
    });
  }));

  app.get("/api/tender-daily/latest", requireAuth, asyncRoute(async (req, res) => {
    const repository = engineJobRepositoryOrNull();
    if (!repository) {
      res.status(503).json({ message: "竞标日报需要 MySQL 持久化档位" });
      return;
    }
    const jobs = await repository.listTeamByKind(req.user!.teamId, "tender", 1);
    const job = jobs[0] || null;
    if (!job) {
      res.json({ report: null, engineJob: null, pending: false });
      return;
    }
    res.json({ report: tenderReportFromJob(job), engineJob: publicEngineJob(job), pending: job.status === "running" });
  }));

  app.post("/api/tender-daily/run", requireAuth, asyncRoute(async (req, res) => {
    const body = z.object({
      /** true = 无视当天缓存强制重查 */
      force: z.boolean().optional(),
      /** 本次重点关注的地区（可选，默认全球） */
      regions: z.string().trim().max(300).optional(),
      /** 本次附加的检索提示（可选） */
      note: z.string().trim().max(500).optional()
    }).strict().parse(req.body || {});
    const repository = engineJobRepositoryOrNull();
    if (!repository) {
      res.status(503).json({ message: "竞标日报需要 MySQL 持久化档位" });
      return;
    }
    const today = tenderDailyDate();
    if (!body.force) {
      const jobs = await repository.listTeamByKind(req.user!.teamId, "tender", 5);
      const running = jobs.find((job) => job.status === "running" && job.createdAt.slice(0, 10) === today);
      if (running) {
        res.status(202).json({ report: null, engineJob: publicEngineJob(running), pending: true, reused: true });
        return;
      }
      const doneToday = jobs.find((job) => job.status === "succeeded" && (job.finishedAt || job.createdAt).slice(0, 10) === today);
      if (doneToday) {
        res.json({ report: tenderReportFromJob(doneToday), engineJob: publicEngineJob(doneToday), pending: false, reused: true });
        return;
      }
    }
    const tenderBiz = await buildTeamBusinessContext(req.user!.teamId, { scene: "tender" });
    const profile = tenderBiz.profile;
    const productKeywords = profile.productSummary.trim()
      || tenderBiz.matchedProductsEnglish
      || teamProductKeywordFallback(req.user!.teamId);
    // 跨期去重：把近 7 天已报过的条目指纹交给 CLI。日报检索窗口是 14 天且每天自动跑，
    // 不给历史清单它就会照着同一批公告天天重报一遍——同一份日报连续三天长得一样，
    // 等于把「今日新增情报」退化成了「本月存量清单」。
    const recentJobs = await repository.listTeamByKind(req.user!.teamId, "tender", 8);
    const previouslyReported = collectReportedTenderLines(
      recentJobs.map((job) => tenderReportFromJob(job)),
      { excludeDate: today, days: 7 }
    );
    const prompt = buildTenderDailyCliPrompt({
      reportDate: today,
      companyName: profile.companyName,
      productSummary: productKeywords,
      regions: body.regions || tenderBiz.aiContext.targetMarkets || "",
      focusNote: body.note || "",
      previouslyReported,
      ourBusinessContext: tenderBiz.promptBlock
    });
    const result = await runEngineCliJob(req.user!, {
      kind: "tender",
      entityType: "tender",
      entityId: `daily-${today}`,
      request: {
        reportDate: today,
        productSummary: productKeywords,
        productSummarySource: profile.productSummary.trim() ? "company_profile" : "team_data_fallback",
        regions: body.regions || "",
        note: body.note || "",
        previouslyReportedCount: previouslyReported.length
      },
      prompt,
      // 与背调/开发信同口径：请求内只等一小段，到点 202 交前端轮询
      waitMs: engineRequestWaitMs()
    });
    if (result.pending) {
      res.status(202).json(result);
      return;
    }
    const payload = result.payload as { failed?: boolean; message?: string };
    if (payload.failed) {
      res.status(400).json({ report: null, pending: false, failed: true, message: payload.message || "竞标日报查询失败" });
      return;
    }
    res.json({ ...payload, pending: false });
  }));

  app.get("/api/ai-engine/settings", requireAuth, asyncRoute(async (req, res) => {
    const settings = await readTeamAiEngineSettings(req.user!.teamId);
    const runners = await listEngineRunners(req.user!);
    res.json({
      settings,
      canManage: hasIamPermission(req.user!, "system.settings.manage"),
      runners,
      researchSources: RESEARCH_ENGINE_SOURCES,
      emailSources: EMAIL_ENGINE_SOURCES,
      adapters: AI_ENGINE_ADAPTERS,
      // 模型清单由后端给：三处白名单（本文件 / CLI --help / Runner）以后升级 CLI 时只改后端这一份
      cliModels: AI_ENGINE_CLI_MODELS,
      cliEfforts: AI_ENGINE_CLI_EFFORTS,
      // Codex 的模型 / 档位单独一份：两个 CLI 的模型命名互不相通
      codexModels: AI_ENGINE_CODEX_MODELS,
      codexEfforts: AI_ENGINE_CODEX_EFFORTS,
      // Claude Code 的模型 / 档位：别名或完整 ID，同样独立一份
      claudeModels: AI_ENGINE_CLAUDE_MODELS,
      claudeEfforts: AI_ENGINE_CLAUDE_EFFORTS,
      cliResearchModes: AI_ENGINE_CLI_RESEARCH_MODES,
      // 首选 CLI 不可用时会自动改用其它 CLI，所以「能执行」= 任一 CLI 在线可用
      cliReady: runners.some((runner) => runner.online && AI_ENGINE_ADAPTERS.some((adapter) => runner.capabilities.includes(adapter))),
      // 每个 CLI 当前是否有在线 Runner 可用：设置页据此提示「两个都配了可选 / 只配了一个会自动用它」
      adapterAvailability: Object.fromEntries(AI_ENGINE_ADAPTERS.map((adapter) => [
        adapter,
        runners.some((runner) => runner.online && runner.capabilities.includes(adapter))
      ]))
    });
  }));

  app.put("/api/ai-engine/settings", requireAuth, asyncRoute(async (req, res) => {
    if (!hasIamPermission(req.user!, "system.settings.manage")) {
      res.status(403).json({ message: "当前账号没有系统设置权限" });
      return;
    }
    const body = z.object({
      researchSource: z.enum(["crm", "ai", "cli"]).optional(),
      emailSource: z.enum(["template", "ai", "cli"]).optional(),
      cliAdapter: z.enum(["workbuddy", "codex", "claude"]).optional(),
      // 空串 = 跟随 CLI 默认；非白名单值由 sanitizeTeamAiEngineSettings 回落到旧值
      cliModel: z.string().trim().max(60).optional(),
      cliEffort: z.string().trim().max(20).optional(),
      // Codex 模型：空串 = 跟随本机 ~/.codex/config.toml；非法字符由 sanitize 回落到旧值
      codexModel: z.string().trim().max(64).optional(),
      codexEffort: z.string().trim().max(20).optional(),
      // Claude 模型：别名（opus / sonnet / haiku）或完整 ID；空串 = 跟随当前账号默认
      claudeModel: z.string().trim().max(64).optional(),
      claudeEffort: z.string().trim().max(20).optional(),
      cliWorkspace: z.string().trim().max(1000).optional(),
      cliTimeoutSeconds: z.number().int().min(60).max(86_400).optional(),
      cliResearchMode: z.enum(["fast", "deep"]).optional(),
      runnerId: z.string().trim().max(80).optional()
    }).strict().parse(req.body);
    const current = await readTeamAiEngineSettings(req.user!.teamId);
    const saved = await writeTeamAiEngineSettings(sanitizeTeamAiEngineSettings(req.user!.teamId, {
      ...current,
      ...body,
      updatedBy: req.user!.id,
      updatedAt: new Date().toISOString()
    }, current));
    res.json({ settings: saved, canManage: true });
  }));

  /**
   * 轮询引擎作业。
   * 前端在收到 202（CLI 还在跑）后调这里；这里最多等 20 秒再回，减少空转请求。
   * 作业一旦收尾，结果会留档在 resultJson 里，重复调用只会返回同一份结果。
   */
  app.get("/api/ai-engine/jobs/:id", requireAuth, asyncRoute(async (req, res) => {
    const repository = engineJobRepositoryOrNull();
    if (!repository) {
      res.status(503).json({ message: "AI 引擎作业需要 MySQL 持久化档位" });
      return;
    }
    const job = await repository.get(req.params.id);
    if (!job || !engineJobVisible(req.user!, job)) {
      res.status(404).json({ message: "引擎作业不存在或无权访问" });
      return;
    }
    if (job.status !== "running") {
      res.json({
        engineJob: publicEngineJob(job),
        pending: false,
        payload: job.resultJson ? JSON.parse(job.resultJson) as Record<string, unknown> : null
      });
      return;
    }
    if (!job.cliTaskId) {
      await repository.finish(job.id, "failed", "", "引擎作业没有关联到本机任务");
      res.status(409).json({ message: "引擎作业没有关联到本机任务", engineJob: publicEngineJob({ ...job, status: "failed" }) });
      return;
    }
    const snapshot = await waitForEngineCliTask(req.user!, job.cliTaskId, 5_000);
    if (!snapshot || !["succeeded", "failed", "cancelled"].includes(snapshot.status)) {
      // 获客作业：轮询顺路做增量入池——CLI 边搜边打 @@FOUND@@ 标记，前端实时显示已找到几家
      const acquiredCount = await syncAcquisitionFindingsFromEvents(job, [
        ...(snapshot?.events || []).map((event) => event.message),
        snapshot?.resultText || ""
      ]);
      const queue = await readEngineCliQueueStatus(req.user!, job.cliTaskId).catch(() => null);
      res.json({ engineJob: publicEngineJob(job), pending: true, payload: null, acquiredCount, queue });
      return;
    }
    const payload = await finalizeEngineCliJob(req.user!, job, snapshot);
    const refreshed = await repository.get(job.id);
    res.json({ engineJob: publicEngineJob(refreshed || job), pending: false, payload });
  }));
}
