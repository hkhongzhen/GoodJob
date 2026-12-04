import { randomUUID } from "node:crypto";
import { callAiModel, extractJsonObject } from "./ai-model-runtime.js";
import { currentAiModelConfig } from "./ai-model-selection.js";
import { readJsonSetting, writeJsonSetting } from "./json-settings.js";
import { getStore } from "./store.js";
import type { AiModelConfig, CompanyProfile, Product, SessionUser } from "./types.js";

export type BusinessContextScene = "research" | "whatsapp" | "email" | "search" | "tender";

export interface BusinessProductLine {
  id: string;
  nameZh: string;
  nameEn: string;
  targetScenarios: string;
  keyStrengths: string;
  keywords: string[];
  linkedCategories: string[];
  enabled: boolean;
}

export interface BusinessPreprocessedSummary {
  digestZh: string;
  digestEn: string;
  processedAt: string;
  mode: "ai" | "rule";
}

export interface TeamBusinessAiContext {
  elevatorPitch: string;
  companyIntro: string;
  coreAdvantages: string[];
  targetMarkets: string;
  idealCustomerProfile: string;
  excludedIndustries: string;
  tonePreference: string;
  productLines: BusinessProductLine[];
  preprocessedSummary?: BusinessPreprocessedSummary;
  updatedBy: string;
  updatedAt: string;
}

export interface BusinessContextTarget {
  company?: string;
  country?: string;
  business?: string;
  remark?: string;
  researchSummary?: string;
}

export interface MatchedProductLine {
  line: BusinessProductLine;
  score: number;
  matchedTerms: string[];
  sampleSkus: Array<{ nameEn: string; nameZh: string; model: string; hsCode: string }>;
}

export interface RoutedTeamBusinessContext {
  scene: BusinessContextScene;
  budgetChars: number;
  usedChars: number;
  profile: CompanyProfile;
  aiContext: TeamBusinessAiContext;
  /** 全部已启用产品线（若尚未配置产品线则自动从产品目录/主营产品聚合兜底） */
  activeProductLines: BusinessProductLine[];
  /** 按目标企业上下文评分后的匹配结果（仅保留命中项，未全部命中时兜底全部） */
  matchedLines: MatchedProductLine[];
  /** 全部启用产品线按得分降序的完整清单（含 0 分未命中项，供预览页切换试测） */
  allScoredLines: MatchedProductLine[];
  matchedLineSummary: string;
  matchedProductsEnglish: string;
  catalogIndexLines: string[];
  promptBlock: string;
  hasExplicitCatalog: boolean;
}

export interface BusinessSetupChecklist {
  companyReady: boolean;
  catalogReady: boolean;
  aiPremiseReady: boolean;
  engineReady: boolean;
  completedCount: number;
  totalCount: number;
  percent: number;
  allReady: boolean;
  productCount: number;
  productLineCount: number;
}

export const BUSINESS_CONTEXT_SCENE_BUDGETS: Record<BusinessContextScene, number> = {
  research: 2200,
  whatsapp: 320,
  email: 720,
  search: 600,
  tender: 380
};

export const BUSINESS_AI_CONTEXT_KEY_PREFIX = "business_ai_context:";

export function businessAiContextSettingKey(teamId: string) {
  return `${BUSINESS_AI_CONTEXT_KEY_PREFIX}${String(teamId || "default").trim() || "default"}`;
}

export function defaultTeamBusinessAiContext(): TeamBusinessAiContext {
  return {
    elevatorPitch: "",
    companyIntro: "",
    coreAdvantages: [],
    targetMarkets: "",
    idealCustomerProfile: "",
    excludedIndustries: "",
    tonePreference: "",
    productLines: [],
    updatedBy: "",
    updatedAt: ""
  };
}

const DIRTY_PLACEHOLDER_PATTERN = /^(?:none(?:\s+specified(?:\s+in\s+(?:the\s+)?input(?:\s+data)?)?)?|not\s+(?:specified|provided|applicable|available)|n\/?a|null|undefined|暂无|未提及|未提供|未指定|无)$/iu;

function cleanText(value: unknown, maxLen: number) {
  const normalized = String(value ?? "").trim().replace(/\s+/gu, " ");
  if (!normalized || DIRTY_PLACEHOLDER_PATTERN.test(normalized)) return "";
  return normalized.slice(0, maxLen);
}

function cleanMultilineText(value: unknown, maxLen: number) {
  return String(value ?? "")
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, maxLen);
}

function cleanStringArray(raw: unknown, maxItems: number, maxLen: number): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，、;\n]+/u)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const val = cleanText(item, maxLen);
    if (!val) continue;
    const key = val.toLocaleLowerCase("en-US");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function sanitizeProductLine(raw: unknown, fallbackIndex = 0): BusinessProductLine | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const nameZh = cleanText(record.nameZh, 120);
  const nameEn = cleanText(record.nameEn, 160);
  const targetScenarios = cleanText(record.targetScenarios, 320);
  const keyStrengths = cleanText(record.keyStrengths, 260);
  const keywords = cleanStringArray(record.keywords, 16, 48);
  const linkedCategories = cleanStringArray(record.linkedCategories, 10, 80);
  if (!nameZh && !nameEn && !targetScenarios) return null;
  const id = cleanText(record.id, 64) || `pl_${Date.now().toString(36)}_${fallbackIndex}_${randomUUID().slice(0, 6)}`;
  return {
    id,
    nameZh: nameZh || nameEn,
    nameEn: nameEn || "",
    targetScenarios,
    keyStrengths,
    keywords,
    linkedCategories,
    enabled: record.enabled !== false
  };
}

export function sanitizeTeamBusinessAiContext(raw: unknown, actorId = ""): TeamBusinessAiContext {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const linesRaw = Array.isArray(input.productLines) ? input.productLines : [];
  const seenLineIds = new Set<string>();
  const productLines = linesRaw
    .map((item, idx) => sanitizeProductLine(item, idx))
    .filter((item): item is BusinessProductLine => Boolean(item))
    .slice(0, 20)
    .map((line, idx) => {
      if (!seenLineIds.has(line.id)) {
        seenLineIds.add(line.id);
        return line;
      }
      const dedupedId = `${line.id}_${idx}`.slice(0, 64);
      seenLineIds.add(dedupedId);
      return { ...line, id: dedupedId };
    });
  const rawSummary = input.preprocessedSummary && typeof input.preprocessedSummary === "object"
    ? (input.preprocessedSummary as Record<string, unknown>)
    : null;
  const preprocessedSummary = rawSummary && (cleanText(rawSummary.digestZh, 500) || cleanText(rawSummary.digestEn, 500))
    ? {
        digestZh: cleanText(rawSummary.digestZh, 500),
        digestEn: cleanText(rawSummary.digestEn, 500),
        processedAt: cleanText(rawSummary.processedAt, 40) || new Date().toISOString(),
        mode: rawSummary.mode === "ai" ? ("ai" as const) : ("rule" as const)
      }
    : undefined;
  return {
    elevatorPitch: cleanText(input.elevatorPitch, 320),
    companyIntro: cleanMultilineText(input.companyIntro, 2400),
    coreAdvantages: cleanStringArray(input.coreAdvantages, 8, 160),
    targetMarkets: cleanText(input.targetMarkets, 320),
    idealCustomerProfile: cleanText(input.idealCustomerProfile, 500),
    excludedIndustries: cleanText(input.excludedIndustries, 360),
    tonePreference: cleanText(input.tonePreference, 240),
    productLines,
    ...(preprocessedSummary ? { preprocessedSummary } : {}),
    updatedBy: cleanText(input.updatedBy, 64) || actorId,
    updatedAt: cleanText(input.updatedAt, 40) || new Date().toISOString()
  };
}

export async function readTeamBusinessAiContext(teamId: string): Promise<TeamBusinessAiContext> {
  const saved = await readJsonSetting<Partial<TeamBusinessAiContext> | null>(
    businessAiContextSettingKey(teamId),
    null
  );
  if (!saved) return defaultTeamBusinessAiContext();
  return sanitizeTeamBusinessAiContext(saved, saved.updatedBy || "");
}

export async function writeTeamBusinessAiContext(
  teamId: string,
  value: TeamBusinessAiContext
): Promise<TeamBusinessAiContext> {
  const clean = sanitizeTeamBusinessAiContext(value, value.updatedBy);
  await writeJsonSetting(businessAiContextSettingKey(teamId), clean);
  return clean;
}

/** 读取团队生效的公司基础档案（若公司资料字段留空则自动用默认启用抬头补全，与 companyProfileForTeam 同口径）。 */
export function readEffectiveCompanyProfile(teamId: string): CompanyProfile {
  const store = getStore();
  const explicit = store.companyProfiles.find((item) => item.teamId === teamId);
  const base: CompanyProfile = explicit || {
    teamId,
    companyName: "",
    website: "",
    productSummary: "",
    address: "",
    phone: "",
    email: "",
    updatedBy: "",
    updatedAt: ""
  };
  const letterhead = (store.documentLetterheads || [])
    .filter((item) => item.teamId === teamId && item.enabled !== false && Boolean(item.companyName))
    .sort((left, right) => Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault)))[0];
  if (!letterhead) return base;
  return {
    ...base,
    companyName: base.companyName || letterhead.companyName,
    website: base.website || letterhead.website || "",
    address: base.address || letterhead.address || "",
    phone: base.phone || letterhead.phone || "",
    email: base.email || letterhead.email || ""
  };
}

export function teamCatalogProducts(teamId: string): Product[] {
  return getStore().products.filter((item) => !item.teamId || item.teamId === teamId);
}

export function teamCatalogCategories(teamId: string): string[] {
  const store = getStore();
  const configured = store.teamSystemSettings.find((s) => s.teamId === teamId)?.productCategories || [];
  const fromProducts = teamCatalogProducts(teamId).map((item) => item.category);
  const map = new Map<string, string>();
  for (const raw of [...configured, ...fromProducts]) {
    const clean = cleanText(raw, 80);
    if (clean) map.set(clean.toLocaleLowerCase("zh-CN"), clean);
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

const TOKEN_STOP_WORDS = new Set([
  "in", "on", "at", "to", "of", "by", "or", "as", "is", "be", "an", "it", "us", "we", "up", "no", "so",
  "and", "the", "for", "with", "from", "into", "that", "this", "your", "our", "are", "was", "use", "used",
  "can", "all", "out", "non", "per", "via", "etc", "high", "low", "new", "more", "most", "plus", "only",
  "co", "ltd", "inc", "llc", "gmbh", "corp", "company", "group", "industrial", "industries", "plant", "factory",
  "trading", "international", "global", "general", "products", "product", "equipment", "services", "manufacturer",
  "公司", "有限", "集团", "国际", "贸易", "产品", "系列", "用于", "以及", "主要", "供应", "制造"
]);

const SHORT_INDUSTRY_TOKENS = new Set([
  "pv", "uv", "pu", "pe", "ce", "ss", "bbq", "esd", "qa", "qc", "led", "ral", "oem", "odm", "cnc", "pvc", "epc"
]);

function escapeRegexToken(token: string) {
  return token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function containsTermWithBoundary(haystackLower: string, termLower: string): boolean {
  if (!haystackLower || !termLower) return false;
  if (/^[a-z0-9][a-z0-9\-/+]*$/u.test(termLower)) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegexToken(termLower)}(?:[^a-z0-9]|$)`, "u");
    return pattern.test(haystackLower);
  }
  return haystackLower.includes(termLower);
}

function extractMatchTokens(text: string): string[] {
  const lower = String(text || "").toLocaleLowerCase("en-US");
  const enWords = lower.match(/[a-z0-9][a-z0-9\-/+]{1,31}/gu) || [];
  const zhChunks = lower.match(/[\u4e00-\u9fa5]{2,}/gu) || [];
  const zhBigrams: string[] = [];
  for (const chunk of zhChunks) {
    if (chunk.length <= 4) zhBigrams.push(chunk);
    for (let i = 0; i <= chunk.length - 2; i += 1) {
      zhBigrams.push(chunk.slice(i, i + 2));
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of [...enWords, ...zhBigrams]) {
    const clean = token.trim();
    if (!clean || clean.length < 2 || TOKEN_STOP_WORDS.has(clean)) continue;
    if (/^[a-z0-9\-/+]+$/u.test(clean) && clean.length < 3 && !SHORT_INDUSTRY_TOKENS.has(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * 从产品目录（store.products）按分类聚类派生产品线，供新手一键导入或未配产品线时兜底使用。
 */
export function deriveProductLinesFromCatalog(
  teamId: string,
  profileProductSummary = ""
): BusinessProductLine[] {
  const products = teamCatalogProducts(teamId);
  if (!products.length) {
    const summary = cleanText(profileProductSummary, 240);
    if (!summary) return [];
    const tokens = extractMatchTokens(summary).slice(0, 10);
    return [{
      id: "pl_default_summary",
      nameZh: summary,
      nameEn: /[a-zA-Z]{3,}/u.test(summary) ? summary : "",
      targetScenarios: "",
      keyStrengths: "",
      keywords: tokens,
      linkedCategories: [],
      enabled: true
    }];
  }

  const byCategory = new Map<string, Product[]>();
  for (const product of products) {
    const cat = cleanText(product.category, 80) || "核心产品";
    const list = byCategory.get(cat) || [];
    list.push(product);
    byCategory.set(cat, list);
  }

  const lines: BusinessProductLine[] = [];
  let idx = 0;
  for (const [category, items] of byCategory.entries()) {
    idx += 1;
    const enNames = cleanStringArray(items.map((p) => p.nameEn).filter(Boolean), 3, 70);
    const zhNames = cleanStringArray(items.map((p) => p.nameZh).filter(Boolean), 3, 50);
    const descParts = cleanStringArray(
      items.flatMap((p) => [p.descriptionEn, p.descriptionZh]).filter(Boolean),
      2,
      100
    );
    const tags = cleanStringArray(items.flatMap((p) => p.tags || []), 12, 40);
    const keywords = cleanStringArray(
      [
        category,
        ...tags,
        ...items.flatMap((p) => extractMatchTokens(`${p.nameEn} ${p.nameZh} ${p.model}`))
      ],
      14,
      40
    );
    const nameEn = enNames.length ? `${category}${enNames.length === 1 ? ` (${enNames[0]})` : ""}` : "";
    lines.push({
      id: `pl_cat_${idx}_${cleanText(category, 24).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/gu, "_")}`,
      nameZh: `${category}${zhNames.length ? `（${zhNames.slice(0, 2).join("、")}）` : ""}`.slice(0, 120),
      nameEn: enNames.slice(0, 2).join(" / ").slice(0, 160) || nameEn,
      targetScenarios: descParts.join("; ").slice(0, 300),
      keyStrengths: zhNames.slice(0, 3).join("、").slice(0, 220),
      keywords,
      linkedCategories: category === "核心产品" ? [] : [category],
      enabled: true
    });
    if (lines.length >= 16) break;
  }
  return lines;
}

export function rulePreprocessBusinessContext(
  profile: CompanyProfile,
  draft: TeamBusinessAiContext,
  products: Product[]
): TeamBusinessAiContext {
  const next = sanitizeTeamBusinessAiContext(draft, draft.updatedBy);
  if (!next.productLines.length) {
    next.productLines = deriveProductLinesFromCatalog(profile.teamId, profile.productSummary);
  }
  if (!next.elevatorPitch) {
    const name = profile.companyName || "Our company";
    const enLines = next.productLines
      .filter((l) => l.enabled)
      .map((l) => l.nameEn || l.nameZh)
      .filter(Boolean)
      .slice(0, 2);
    const summary = enLines.join(" & ") || cleanText(profile.productSummary, 120);
    next.elevatorPitch = summary ? `${name}: specializing in ${summary}.`.slice(0, 240) : name;
  }
  if (!next.coreAdvantages.length && next.companyIntro) {
    next.coreAdvantages = cleanStringArray(
      next.companyIntro.split(/[。\n.;；]+/u).slice(0, 4),
      4,
      80
    );
  }
  const activeLines = next.productLines.filter((l) => l.enabled);
  const digestZh = [
    profile.companyName ? `企业：${profile.companyName}` : "",
    activeLines.length
      ? `产品线(${activeLines.length})：${activeLines.slice(0, 4).map((l) => l.nameZh || l.nameEn).join("、")}`
      : profile.productSummary
        ? `主营：${cleanText(profile.productSummary, 100)}`
        : "",
    products.length ? `SKU 目录：${products.length} 个` : "",
    next.targetMarkets ? `目标市场：${cleanText(next.targetMarkets, 80)}` : ""
  ].filter(Boolean).join(" | ").slice(0, 480);

  const digestEn = [
    profile.companyName || "Exporter",
    activeLines.length
      ? `Lines: ${activeLines.slice(0, 4).map((l) => l.nameEn || l.nameZh).join("; ")}`
      : cleanText(profile.productSummary, 120),
    next.coreAdvantages.length ? `Strengths: ${next.coreAdvantages.slice(0, 3).join("; ")}` : ""
  ].filter(Boolean).join(" | ").slice(0, 480);

  next.preprocessedSummary = {
    digestZh,
    digestEn,
    processedAt: new Date().toISOString(),
    mode: "rule"
  };
  return next;
}

export async function preprocessBusinessContextWithAi(
  aiConfig: AiModelConfig | null | undefined,
  profile: CompanyProfile,
  draft: TeamBusinessAiContext,
  products: Product[]
): Promise<{ aiContext: TeamBusinessAiContext; mode: "ai" | "rule"; note: string }> {
  const ruleBase = rulePreprocessBusinessContext(profile, draft, products);
  if (!aiConfig?.enabled || !aiConfig.apiKey) {
    return {
      aiContext: ruleBase,
      mode: "rule",
      note: "当前未配置可用通用 AI 模型，已使用确定性规则完成结构化提炼。"
    };
  }

  const catalogSamples = products.slice(0, 35).map((item) => ({
    category: item.category || "",
    nameZh: item.nameZh,
    nameEn: item.nameEn,
    model: item.model,
    descriptionEn: cleanText(item.descriptionEn, 120),
    descriptionZh: cleanText(item.descriptionZh, 120),
    tags: (item.tags || []).slice(0, 6)
  }));

  const prompt = [
    "You are a B2B foreign-trade CRM strategist. Preprocess and distill the company profile, product intro, and SKU catalog into concise, structured product lines for downstream scene-based AI prompt routing (so downstream prompts never become bloated).",
    "Rules:",
    "- Group products into 2 to 8 distinct business product lines based on product type and target customer application.",
    "- Keep each field concise, factual, and strictly grounded in the input data (never fabricate certifications, capacity, or claims not present in input).",
    "- For any field not stated or inferable (especially excludedIndustries), return an empty string \"\" — NEVER output phrases like \"None specified in input data\" or \"Not specified\".",
    "- Provide clean English names (nameEn) and concise English elevatorPitch / coreAdvantages alongside Chinese fields so English outreach emails and WhatsApp messages stay natural.",
    "- Return ONLY ONE valid JSON object:",
    "{",
    '  "elevatorPitch": "One complete English positioning sentence <= 240 chars",',
    '  "coreAdvantages": ["3 to 5 complete concise strength/certification bullets"],',
    '  "targetMarkets": "Comma-separated target regions if stated or inferable, else empty string",',
    '  "idealCustomerProfile": "Target buyer persona / industry description, else empty string",',
    '  "excludedIndustries": "Industries to exclude if mentioned, else empty string",',
    '  "digestZh": "One compact Chinese summary <= 240 chars",',
    '  "digestEn": "One compact English summary <= 240 chars",',
    '  "productLines": [{',
    '    "nameZh": "中文产品线名",',
    '    "nameEn": "English product line name",',
    '    "targetScenarios": "Applicable buyer industries/applications (include key English terms)",',
    '    "keyStrengths": "Core selling points / specs / standards for this line",',
    '    "keywords": ["6-12 bilingual matching keywords"],',
    '    "linkedCategories": ["matching category name from catalog if any"]',
    "  }]",
    "}",
    JSON.stringify({
      companyProfile: {
        companyName: profile.companyName,
        website: profile.website,
        productSummary: profile.productSummary
      },
      draftContext: {
        companyIntro: draft.companyIntro,
        targetMarkets: draft.targetMarkets,
        idealCustomerProfile: draft.idealCustomerProfile,
        excludedIndustries: draft.excludedIndustries,
        existingLines: draft.productLines.slice(0, 12)
      },
      catalogCategories: [...new Set(products.map((p) => p.category).filter(Boolean))].slice(0, 20),
      catalogSamples
    })
  ].join("\n");

  try {
    const raw = await callAiModel(aiConfig, prompt, 14_000);
    const parsed = extractJsonObject(raw) as Record<string, unknown>;
    const parsedLines = Array.isArray(parsed.productLines)
      ? parsed.productLines
          .map((item, idx) => sanitizeProductLine(item, idx))
          .filter((item): item is BusinessProductLine => Boolean(item))
          .slice(0, 12)
      : [];
    const next = sanitizeTeamBusinessAiContext(
      {
        ...draft,
        elevatorPitch: cleanText(parsed.elevatorPitch, 320) || ruleBase.elevatorPitch,
        coreAdvantages: cleanStringArray(parsed.coreAdvantages, 6, 160).length
          ? cleanStringArray(parsed.coreAdvantages, 6, 160)
          : ruleBase.coreAdvantages,
        targetMarkets: draft.targetMarkets || cleanText(parsed.targetMarkets, 300),
        idealCustomerProfile: draft.idealCustomerProfile || cleanText(parsed.idealCustomerProfile, 450),
        excludedIndustries: draft.excludedIndustries || cleanText(parsed.excludedIndustries, 320),
        productLines: parsedLines.length ? parsedLines : ruleBase.productLines,
        preprocessedSummary: {
          digestZh: cleanText(parsed.digestZh, 450) || ruleBase.preprocessedSummary?.digestZh || "",
          digestEn: cleanText(parsed.digestEn, 450) || ruleBase.preprocessedSummary?.digestEn || "",
          processedAt: new Date().toISOString(),
          mode: "ai"
        }
      },
      draft.updatedBy
    );
    return {
      aiContext: next,
      mode: "ai",
      note: `已完成 AI 预加工，提炼出 ${next.productLines.length} 条产品线与核心卖点（审阅后点击保存生效）。`
    };
  } catch (error) {
    return {
      aiContext: ruleBase,
      mode: "rule",
      note: `AI 预加工失败（${error instanceof Error ? error.message : "调用异常"}），已回落为规则提炼。`
    };
  }
}

function lineRepresentativeSkus(line: BusinessProductLine, products: Product[], maxCount = 3) {
  const linked = new Set(line.linkedCategories.map((c) => c.toLocaleLowerCase("zh-CN")));
  const matching = products.filter((p) => {
    const cat = cleanText(p.category, 80).toLocaleLowerCase("zh-CN");
    if (linked.size && linked.has(cat)) return true;
    const hay = `${p.nameZh} ${p.nameEn} ${(p.tags || []).join(" ")}`.toLocaleLowerCase("en-US");
    return line.keywords.some((kw) => kw.length >= 2 && hay.includes(kw.toLocaleLowerCase("en-US")));
  });
  return matching.slice(0, maxCount).map((p) => ({
    nameEn: cleanText(p.nameEn || p.nameZh, 70),
    nameZh: cleanText(p.nameZh, 60),
    model: cleanText(p.model, 36),
    hsCode: cleanText(p.hsCode, 24)
  }));
}

/**
 * 确定性路由打分：零大模型调用耗时，毫秒级找出与当前目标企业最相关的产品线。
 */
export function matchProductLinesForTarget(
  lines: BusinessProductLine[],
  products: Product[],
  target?: BusinessContextTarget
): MatchedProductLine[] {
  const enabled = lines.filter((item) => item.enabled);
  const targetHay = [
    target?.company || "",
    target?.business || "",
    target?.remark || "",
    target?.researchSummary || "",
    target?.country || ""
  ].join(" ").toLocaleLowerCase("en-US").trim();
  const targetTokens = targetHay ? extractMatchTokens(targetHay) : [];

  const scored = enabled.map((line, index) => {
    const skus = lineRepresentativeSkus(line, products, 3);
    if (!targetHay) {
      return {
        line,
        score: Math.max(1, 100 - index),
        matchedTerms: [] as string[],
        sampleSkus: skus
      };
    }

    let score = 0;
    const matchedTerms: string[] = [];
    const pushMatch = (term: string, weight: number) => {
      score += weight;
      if (!matchedTerms.includes(term)) matchedTerms.push(term);
    };

    for (const kw of line.keywords) {
      const low = kw.toLocaleLowerCase("en-US").trim();
      if (low.length < 2 || TOKEN_STOP_WORDS.has(low)) continue;
      if (containsTermWithBoundary(targetHay, low)) pushMatch(kw, 12);
    }
    const lineMetaText = [
      line.nameEn,
      line.nameZh,
      line.targetScenarios,
      line.keyStrengths,
      ...line.linkedCategories,
      ...skus.map((s) => `${s.nameEn} ${s.nameZh}`)
    ].join(" ").toLocaleLowerCase("en-US");
    const lineScenariosLower = line.targetScenarios.toLocaleLowerCase("en-US");
    const lineNameLower = `${line.nameEn} ${line.nameZh}`.toLocaleLowerCase("en-US");

    for (const token of targetTokens) {
      if (containsTermWithBoundary(lineMetaText, token)) {
        const scenarioMatch = containsTermWithBoundary(lineScenariosLower, token);
        const nameMatch = containsTermWithBoundary(lineNameLower, token);
        pushMatch(token, scenarioMatch ? 8 : nameMatch ? 6 : 4);
      }
    }

    return {
      line,
      score,
      matchedTerms: matchedTerms.slice(0, 6),
      sampleSkus: skus
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

function clipToBudget(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatLineForScene(
  line: BusinessProductLine,
  index?: number,
  mode: "full" | "compact" = "full"
): string {
  const prefix = typeof index === "number" ? `${index + 1}. ` : "";
  const title = line.nameEn && line.nameZh && line.nameEn !== line.nameZh
    ? `${line.nameZh} (${line.nameEn})`
    : (line.nameEn || line.nameZh);
  if (mode === "compact") {
    const lineScenarios = line.targetScenarios ? ` | 适用:${clipToBudget(line.targetScenarios, 85)}` : "";
    return clipToBudget(`${prefix}${title}${lineScenarios}`, 140);
  }
  const parts = [
    `${prefix}${title}`,
    line.targetScenarios ? `适用:${clipToBudget(line.targetScenarios, 130)}` : "",
    line.keyStrengths ? `卖点:${clipToBudget(line.keyStrengths, 110)}` : ""
  ].filter(Boolean);
  return clipToBudget(parts.join(" | "), 280);
}

function lineEnglishLabel(line: BusinessProductLine): string {
  const en = cleanText(line.nameEn, 120);
  if (en && /[a-zA-Z]{2,}/u.test(en)) return en;
  const zh = cleanText(line.nameZh, 120);
  return zh;
}

/**
 * 统一入口：根据团队 ID 与使用场景（research / whatsapp / email / search / tender）
 * 以及可选的目标企业特征，返回预加工、按需路由且严格受控于字数上限的业务上下文。
 */
export async function buildTeamBusinessContext(
  teamId: string,
  options: {
    scene?: BusinessContextScene;
    target?: BusinessContextTarget;
    overrideProfile?: CompanyProfile;
    overrideAiContext?: TeamBusinessAiContext;
  } = {}
): Promise<RoutedTeamBusinessContext> {
  const scene: BusinessContextScene = options.scene || "research";
  const budgetChars = BUSINESS_CONTEXT_SCENE_BUDGETS[scene];
  const profile = options.overrideProfile || readEffectiveCompanyProfile(teamId);
  const aiContext = options.overrideAiContext
    ? sanitizeTeamBusinessAiContext(options.overrideAiContext, options.overrideAiContext.updatedBy)
    : await readTeamBusinessAiContext(teamId);
  const products = teamCatalogProducts(teamId);

  const explicitLines = aiContext.productLines.filter((line) => line.enabled);
  const derivedLines = explicitLines.length
    ? explicitLines
    : deriveProductLinesFromCatalog(teamId, profile.productSummary);

  const hasTargetText = Boolean(
    options.target && [options.target.company, options.target.business, options.target.remark, options.target.researchSummary].some((v) => Boolean(String(v || "").trim()))
  );
  const matchedLines = matchProductLinesForTarget(derivedLines, products, options.target);
  const positiveMatches = matchedLines.filter((m) => m.score > 0);
  const effectiveMatches = hasTargetText && positiveMatches.length ? positiveMatches : matchedLines;

  const topPositiveIds = new Set(positiveMatches.slice(0, 2).map((m) => m.line.id));
  const catalogIndexLines = derivedLines
    .slice(0, 10)
    .map((line, i) => formatLineForScene(
      line,
      i,
      derivedLines.length <= 3 || (topPositiveIds.size ? topPositiveIds.has(line.id) : i < 2) ? "full" : "compact"
    ));

  let rawPrompt = "";
  if (scene === "research") {
    const topMatchNames = hasTargetText && positiveMatches.length
      ? positiveMatches.slice(0, 2).map((m) => lineEnglishLabel(m.line)).join(" / ")
      : "";
    const parts = [
      profile.companyName ? `我方公司：${profile.companyName}${profile.website ? `（${profile.website}）` : ""}` : "",
      aiContext.elevatorPitch
        ? `我方定位：${clipToBudget(aiContext.elevatorPitch, 220)}`
        : aiContext.companyIntro
          ? `我方简介：${cleanText(aiContext.companyIntro, 200)}`
          : "",
      aiContext.coreAdvantages.length
        ? `核心卖点：${clipToBudget(aiContext.coreAdvantages.slice(0, 5).join("；"), 280)}`
        : "",
      catalogIndexLines.length
        ? `我方产品线目录（共${derivedLines.length}条）：\n${catalogIndexLines.join("\n")}`
        : profile.productSummary
          ? `我方主营产品：${cleanText(profile.productSummary, 240)}`
          : "",
      topMatchNames ? `初步匹配产品线建议：${topMatchNames}` : "",
      aiContext.idealCustomerProfile ? `目标客户画像(ICP)：${clipToBudget(aiContext.idealCustomerProfile, 200)}` : "",
      aiContext.excludedIndustries ? `排除行业：${clipToBudget(aiContext.excludedIndustries, 160)}` : ""
    ].filter(Boolean);
    rawPrompt = parts.join("\n");
  } else if (scene === "whatsapp") {
    const top = effectiveMatches[0];
    const topProduct = top ? lineEnglishLabel(top.line) : cleanText(profile.productSummary, 100);
    const topStrength = top?.line.keyStrengths || aiContext.coreAdvantages[0] || "";
    const parts = [
      profile.companyName ? `Company: ${profile.companyName}` : "",
      topProduct ? `Focus line: ${topProduct}` : "",
      topStrength ? `Key edge: ${cleanText(topStrength, 110)}` : "",
      aiContext.tonePreference ? `Tone: ${cleanText(aiContext.tonePreference, 70)}` : ""
    ].filter(Boolean);
    rawPrompt = parts.join(" | ");
  } else if (scene === "email") {
    const topTwo = effectiveMatches.slice(0, 2);
    const skuSnippets = topTwo
      .flatMap((m) => m.sampleSkus)
      .slice(0, 3)
      .map((sku) => [sku.nameEn, sku.model].filter(Boolean).join(" "))
      .filter(Boolean);
    const parts = [
      profile.companyName ? `Sender Company: ${profile.companyName}${profile.website ? ` (${profile.website})` : ""}` : "",
      aiContext.elevatorPitch ? `Positioning: ${clipToBudget(aiContext.elevatorPitch, 200)}` : "",
      aiContext.coreAdvantages.length ? `Advantages: ${clipToBudget(aiContext.coreAdvantages.slice(0, 4).join("; "), 200)}` : "",
      topTwo.length
        ? `Recommended Product Lines:\n${topTwo.map((m, idx) => formatLineForScene(m.line, idx, "full")).join("\n")}`
        : profile.productSummary
          ? `Products: ${cleanText(profile.productSummary, 180)}`
          : "",
      skuSnippets.length ? `Representative Products: ${skuSnippets.join(", ")}` : "",
      aiContext.tonePreference ? `Tone Preference: ${cleanText(aiContext.tonePreference, 80)}` : ""
    ].filter(Boolean);
    rawPrompt = parts.join("\n");
  } else if (scene === "search") {
    const picked = effectiveMatches.slice(0, 4);
    const parts = [
      profile.companyName ? `我方公司：${profile.companyName}` : "",
      picked.length
        ? `主推产品线及适用客群：\n${picked.map((m, i) => formatLineForScene(m.line, i, i < 2 ? "full" : "compact")).join("\n")}`
        : profile.productSummary
          ? `主营产品：${cleanText(profile.productSummary, 160)}`
          : "",
      aiContext.targetMarkets ? `默认目标市场：${clipToBudget(aiContext.targetMarkets, 140)}` : "",
      aiContext.idealCustomerProfile ? `理想客户画像：${clipToBudget(aiContext.idealCustomerProfile, 160)}` : "",
      aiContext.excludedIndustries ? `默认排除行业：${clipToBudget(aiContext.excludedIndustries, 140)}` : ""
    ].filter(Boolean);
    rawPrompt = parts.join("\n");
  } else {
    // tender
    const enTerms = cleanStringArray(
      [
        ...derivedLines.map((l) => l.nameEn || l.nameZh),
        ...products.slice(0, 8).map((p) => p.nameEn || p.nameZh),
        profile.productSummary
      ],
      8,
      60
    );
    const parts = [
      enTerms.length ? `Products: ${enTerms.join(", ")}` : "",
      aiContext.targetMarkets ? `Target Regions: ${aiContext.targetMarkets}` : ""
    ].filter(Boolean);
    rawPrompt = parts.join(" | ");
  }

  const promptBlock = clipToBudget(rawPrompt, budgetChars);
  const topMatched = effectiveMatches.slice(0, scene === "whatsapp" ? 1 : 2);
  const matchedLineSummary = topMatched
    .map((m) => {
      const label = lineEnglishLabel(m.line);
      return m.line.keyStrengths ? `${label} (${cleanText(m.line.keyStrengths, 80)})` : label;
    })
    .filter(Boolean)
    .join("; ");

  const matchedProductsEnglish = cleanStringArray(
    [
      ...topMatched.map((m) => m.line.nameEn || ""),
      ...topMatched.flatMap((m) => m.sampleSkus.map((s) => s.nameEn)),
      profile.productSummary
    ].filter((text) => /[a-zA-Z]{2,}/u.test(text)),
    4,
    100
  ).join("; ") || cleanText(profile.productSummary, 180) || matchedLineSummary;

  const hasExplicitCatalog = Boolean(
    derivedLines.length > 0 || cleanText(profile.productSummary, 200).length > 0
  );

  return {
    scene,
    budgetChars,
    usedChars: promptBlock.length,
    profile,
    aiContext,
    activeProductLines: derivedLines,
    matchedLines: effectiveMatches,
    allScoredLines: matchedLines,
    matchedLineSummary,
    matchedProductsEnglish,
    catalogIndexLines,
    promptBlock,
    hasExplicitCatalog
  };
}

export async function buildBusinessSetupChecklist(
  user: SessionUser,
  options: { onlineRunnerCount?: number } = {}
): Promise<BusinessSetupChecklist> {
  const profile = readEffectiveCompanyProfile(user.teamId);
  const aiContext = await readTeamBusinessAiContext(user.teamId);
  const products = teamCatalogProducts(user.teamId);
  const store = getStore();
  const currentAi = currentAiModelConfig(store, user.id, user.teamId);
  const hasModel = Boolean(currentAi?.enabled && currentAi.apiKey);
  const hasRunner = (options.onlineRunnerCount || 0) > 0;

  const companyReady = Boolean(
    profile.companyName.trim()
    && (profile.website.trim() || aiContext.companyIntro.trim())
    && (profile.productSummary.trim() || products.length > 0 || aiContext.productLines.some((l) => l.enabled))
  );
  const catalogReady = products.length > 0 || aiContext.productLines.some((l) => l.enabled);
  const aiPremiseReady = Boolean(
    aiContext.productLines.some((l) => l.enabled)
    || aiContext.idealCustomerProfile.trim()
    || aiContext.targetMarkets.trim()
    || aiContext.coreAdvantages.length > 0
  );
  const engineReady = hasModel || hasRunner;

  const completedCount = [companyReady, catalogReady, aiPremiseReady, engineReady].filter(Boolean).length;
  return {
    companyReady,
    catalogReady,
    aiPremiseReady,
    engineReady,
    completedCount,
    totalCount: 4,
    percent: Math.round((completedCount / 4) * 100),
    allReady: completedCount === 4,
    productCount: products.length,
    productLineCount: aiContext.productLines.filter((l) => l.enabled).length
  };
}
