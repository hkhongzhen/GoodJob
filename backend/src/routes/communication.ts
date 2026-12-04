/**
 * 企业微信指令、企业微信、WhatsApp路由。
 *
 * 由 server.ts 拆分而来：代码逐字迁移，注册顺序与拆分前一致。
 * 共享逻辑与全局中间件在 ../server-core.ts。
 */
import type { Express } from "express";
import express from "express";
import rateLimit from "express-rate-limit";
import { createHash, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { z } from "zod";
import { canSeeOwner, hasIamPermission, publicUser, requireAuth, signToken } from "../auth.js";
import { callAiModel, callDedicatedTranslationModel, extractJsonObject, isDedicatedTranslationModel } from "../ai-model-runtime.js";
import { followupPreviewPayloadSchema, followupSyncPayloadSchema, previewWhatsappFollowupSync, runWhatsappFollowupSync } from "../whatsapp-followup-sync.js";
import { createAgentPlan } from "../ai-agent.js";
import { type Customer, type Lead, type SessionUser, type WecomCommandEndpoint, type WecomMemberBinding } from "../types.js";
import { getExchangeRepository } from "../exchange/exchange-repository.js";
import { getIntegrationRepository } from "../integrations/integration-runtime.js";
import { decryptIntegrationValue, encryptIntegrationValue } from "../integrations/integration-credential-vault.js";
import { assertWeComSignature, buildWeComEncryptedReply, decryptWeComMessage, encryptWeComMessage, fastWeComCommand, looksLikeWriteCommand, parseWeComEncryptedXml, type WeComCallbackConfig } from "../wecom-command-gateway.js";
import { type CrmStore, getStore } from "../store.js";
import { isPublicCustomer } from "../customer-public-pool.js";
import { assertCrmOutreachEligible } from "../prospect-outreach-eligibility.js";
import { twilioManager, whatsappWebManager } from "../whatsapp-service.js";
import { normalizeInternationalPhone } from "../phone-normalization.js";
import { buildTeamBusinessContext } from "../business-context.js";
import { PROSPECT_LEAD_CONVERSION_CONTRACT, PROSPECT_LEAD_SOURCE_CHANNEL } from "../prospect-lead-conversion.js";
import { asyncRoute, companyProfileForTeam, createLeadFromSource, customerWithPipeline, developmentEmailResearchInput, getAiConfig, getTranslationAiConfig, latestBackgroundResearch, markLeadContactedByChannel, ownedCustomersFor, sendProspectQualificationError, twilioWebhookUrl } from "../server-core.js";

const weComCallbackLimiter = rateLimit({
  windowMs: 60_000,
  limit: ["test", "e2e"].includes(process.env.NODE_ENV || "") ? 10_000 : 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: "企业微信回调请求过于频繁"
});

function ensureWeComCollections(store: CrmStore) {
  store.wecomCommandEndpoints ||= [];
  store.wecomMemberBindings ||= [];
  store.wecomCommandReceipts ||= [];
  return {
    endpoints: store.wecomCommandEndpoints,
    bindings: store.wecomMemberBindings,
    receipts: store.wecomCommandReceipts
  };
}

function weComMasterKey() {
  const configured = String(process.env.INTEGRATION_CREDENTIAL_KEY || "").trim();
  if (configured.length >= 32) return configured;
  if (process.env.NODE_ENV !== "production") {
    const fallback = String(process.env.JWT_SECRET || "").trim();
    if (fallback.length >= 32) return fallback;
  }
  throw Object.assign(new Error("企业微信回调密钥未配置"), { code: "WECOM_CALLBACK_KEY_MISSING", status: 503 });
}

function weComEndpointContext(endpoint: WecomCommandEndpoint) {
  return {
    teamId: endpoint.teamId,
    ownerId: endpoint.ownerId,
    connectionId: endpoint.connectionId,
    artifactType: "wecom_command_callback"
  };
}

function decryptWeComEndpointConfig(endpoint: WecomCommandEndpoint): WeComCallbackConfig {
  const key = weComMasterKey();
  const context = weComEndpointContext(endpoint);
  return {
    corpId: endpoint.corpId,
    callbackToken: decryptIntegrationValue<string>(endpoint.callbackTokenEncrypted, key, context),
    encodingAesKey: decryptIntegrationValue<string>(endpoint.encodingAesKeyEncrypted, key, context)
  };
}

function publicWeComEndpoint(endpoint: WecomCommandEndpoint) {
  const base = String(process.env.PUBLIC_BASE_URL || process.env.INTEGRATION_OAUTH_CALLBACK_BASE_URL || "").trim().replace(/\/$/u, "");
  return {
    id: endpoint.id,
    connectionId: endpoint.connectionId,
    callbackPublicId: endpoint.callbackPublicId,
    teamId: endpoint.teamId,
    corpId: endpoint.corpId,
    status: endpoint.status,
    callbackPath: `/api/wecom/commands/${endpoint.callbackPublicId}`,
    callbackUrl: base ? `${base}/api/wecom/commands/${endpoint.callbackPublicId}` : "",
    createdAt: endpoint.createdAt,
    updatedAt: endpoint.updatedAt
  };
}

function weComTeamId(actor: SessionUser, requestedTeamId = "") {
  return actor.teamId;
}

function canManageWeComCommand(actor: SessionUser) {
  return hasIamPermission(actor, "integration.manage");
}

async function findWeComConnection(connectionId: string, teamId: string) {
  const repository = getIntegrationRepository();
  if (!repository) {
    throw Object.assign(new Error("集成平台尚未启用"), { code: "INTEGRATION_DISABLED", status: 503 });
  }
  const connection = await repository.getConnection(connectionId, { type: "team", teamId });
  if (!connection) throw Object.assign(new Error("企业微信连接不存在或不属于当前团队"), { code: "WECOM_CONNECTION_NOT_FOUND", status: 404 });
  const connector = await repository.getConnector(connection.connectorId, teamId, false);
  if (!connector || connector.code !== "wecom") {
    throw Object.assign(new Error("当前连接不是企业微信官方连接器"), { code: "WECOM_CONNECTOR_INVALID", status: 409 });
  }
  if (!["active", "degraded"].includes(connection.status)) {
    throw Object.assign(new Error("企业微信连接尚未进入可用状态"), { code: "WECOM_CONNECTION_NOT_READY", status: 409 });
  }
  return connection;
}

async function assertWeComEndpointReady(endpoint: WecomCommandEndpoint) {
  const repository = getIntegrationRepository();
  if (!repository) {
    if (process.env.NODE_ENV === "production") {
      throw Object.assign(new Error("集成平台尚未启用"), { code: "INTEGRATION_DISABLED", status: 503 });
    }
    return;
  }
  const connection = await repository.getConnection(endpoint.connectionId, { type: "team", teamId: endpoint.teamId });
  if (!connection || !["active", "degraded"].includes(connection.status)) {
    throw Object.assign(new Error("企业微信连接当前不可用"), { code: "WECOM_CONNECTION_NOT_READY", status: 503 });
  }
  const connector = await repository.getConnector(connection.connectorId, endpoint.teamId, false);
  if (!connector || connector.code !== "wecom") {
    throw Object.assign(new Error("企业微信连接器校验失败"), { code: "WECOM_CONNECTOR_INVALID", status: 503 });
  }
}

function weComActorForMessage(endpoint: WecomCommandEndpoint, wecomUserId: string) {
  const store = getStore();
  const binding = store.wecomMemberBindings?.find((item) => item.connectionId === endpoint.connectionId
    && item.teamId === endpoint.teamId
    && item.wecomUserId === wecomUserId
    && item.status === "active");
  if (!binding) return null;
  const user = store.users.find((item) => item.id === binding.crmUserId
    && item.teamId === endpoint.teamId
    && item.status === "active");
  return user ? publicUser(user) : null;
}

function weComCommandResponse(text: string, config: WeComCallbackConfig, timestamp: string, nonce: string) {
  const clipped = text.trim().slice(0, 2_000) || "已收到。";
  const envelope = encryptWeComMessage(clipped, config, timestamp, nonce);
  return buildWeComEncryptedReply(envelope);
}

function weComFastReadData(actor: SessionUser) {
  const store = getStore();
  return {
    todos: store.todos
      .filter((item) => item.ownerId === actor.id && item.teamId === actor.teamId && !item.done)
      .sort((left, right) => left.dueAt.localeCompare(right.dueAt))
      .map((item) => ({ title: item.title, dueAt: item.dueAt, priority: item.priority })),
    customers: store.customers
      .filter((item) => item.ownerId === actor.id && item.teamId === actor.teamId)
      .map((item) => ({ company: item.company, stage: item.stage, nextReminder: item.nextReminder })),
    deals: store.deals
      .filter((item) => item.ownerId === actor.id && item.teamId === actor.teamId && !["成交", "丢单"].includes(item.stage))
      .map((item) => ({ title: item.title, stage: item.stage, amount: item.amount, currency: item.currency, expectedCloseAt: item.expectedCloseAt }))
  };
}

function recordWeComReceipt(endpoint: WecomCommandEndpoint, messageKey: string, wecomUserId: string, responseText: string) {
  const store = getStore();
  const { receipts } = ensureWeComCollections(store);
  receipts.unshift({
    id: `wcr_${randomUUID()}`,
    endpointId: endpoint.id,
    connectionId: endpoint.connectionId,
    teamId: endpoint.teamId,
    messageKey,
    wecomUserId,
    responseHash: createHash("sha256").update(responseText, "utf8").digest("hex"),
    receivedAt: new Date().toISOString()
  });
  if (receipts.length > 5_000) receipts.splice(5_000);
}

function recordWeComAgentNotification(actor: SessionUser, subject: string, content: string, relatedId = "") {
  const store = getStore();
  store.internalMessages.unshift({
    id: `msg_${randomUUID()}`,
    threadId: `wecom_${actor.id}`.slice(0, 64),
    senderId: "system",
    recipientId: actor.id,
    teamId: actor.teamId,
    type: "system",
    subject,
    content: content.slice(0, 5_000),
    relatedType: "message",
    relatedId,
    readAt: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  void store.persist().catch((error) => console.error("企业微信 Agent 通知持久化失败:", error));
}

// ---------------------------------------------------------------------------
// WhatsApp (阶段0:手动录入对话 + 手动翻译)。仅官方合规路径,不接非官方库。
// ---------------------------------------------------------------------------
function findWhatsAppCustomer(user: SessionUser, customerId: string) {
  const store = getStore();
  const customer = store.customers.find((item) => item.id === customerId);
  if (!customer
    || isPublicCustomer(customer)
    || customer.ownerId !== user.id) return null;
  return customer;
}

function canManageWhatsAppBinding(user: SessionUser, customer: Customer) {
  return customer.ownerId === user.id;
}

type WhatsAppEntityType = "customer" | "lead";

function findWhatsAppLead(user: SessionUser, leadId: string): Lead | null {
  const store = getStore();
  const lead = store.leads.find((item) => item.id === leadId && !item.deletedAt);
  if (!lead || !canSeeOwner(user, lead.ownerId, lead.teamId)) return null;
  return lead;
}

function findWhatsAppEntity(user: SessionUser, entityType: WhatsAppEntityType, entityId: string): {
  entityType: WhatsAppEntityType;
  entityId: string;
  customer?: Customer;
  lead?: Lead;
  company: string;
  country: string;
  contact: string;
  phoneNumber: string;
  canManage: boolean;
} | null {
  if (entityType === "lead") {
    const lead = findWhatsAppLead(user, entityId);
    if (!lead) return null;
    return {
      entityType: "lead",
      entityId: lead.id,
      lead,
      company: lead.company,
      country: lead.country || "",
      contact: lead.contact || "",
      phoneNumber: normalizeInternationalPhone(lead.whatsapp || lead.phone, lead.country),
      canManage: lead.ownerId === user.id
    };
  }
  const customer = findWhatsAppCustomer(user, entityId);
  if (!customer) return null;
  return {
    entityType: "customer",
    entityId: customer.id,
    customer,
    company: customer.company,
    country: customer.country || "",
    contact: customer.contact || "",
    phoneNumber: normalizeInternationalPhone(customer.whatsapp || customer.phone, customer.country),
    canManage: canManageWhatsAppBinding(user, customer)
  };
}

function bindingMatchesEntity(
  binding: { customerId: string; entityType?: WhatsAppEntityType },
  entityType: WhatsAppEntityType,
  entityId: string
) {
  return (binding.entityType || "customer") === entityType && binding.customerId === entityId;
}

function publicWhatsAppBinding(binding: ReturnType<typeof getStore>["whatsappBindings"][number] | null) {
  if (!binding) return null;
  return {
    id: binding.id,
    customerId: binding.customerId,
    entityType: (binding.entityType || "customer") as WhatsAppEntityType,
    phoneNumber: binding.phoneNumber,
    waProfileName: binding.waProfileName,
    lastMessageAt: binding.lastMessageAt,
    unreadCount: binding.unreadCount,
    createdAt: binding.createdAt,
    bindingMode: binding.bindingMode,
    twilioPhoneNumber: binding.twilioPhoneNumber,
    connectionStatus: binding.connectionStatus,
    lastConnectedAt: binding.lastConnectedAt
  };
}

/** 简易中文检测:含 CJK 字符即视为中文，无需翻译。 */
function isChineseText(text: string) {
  return /[一-鿿]/.test(text);
}

/** 轻量级语种识别，用于专职翻译模型调用与 outbound auto 语种推断。 */
function detectLightweightLang(text: string): string {
  const sample = text.trim();
  if (!sample) return "other";
  if (/[\u0600-\u06FF]/u.test(sample)) return "ar";
  if (/[\u0400-\u04FF]/u.test(sample)) return "ru";
  if (/[\u3040-\u30FF]/u.test(sample)) return "ja";
  if (/[\uAC00-\uD7AF]/u.test(sample)) return "ko";
  if (isChineseText(sample)) return "zh-CN";
  if (/[¿¡ñáéíóúü]/iu.test(sample) || /\b(hola|precio|gracias|cotización|cotizacion|buenos días)\b/iu.test(sample)) return "es";
  if (/[àâçéèêëîïôùûüÿœ]/iu.test(sample) || /\b(bonjour|merci|prix|devis)\b/iu.test(sample)) return "fr";
  if (/[äöüß]/iu.test(sample) || /\b(hallo|danke|preis|angebot)\b/iu.test(sample)) return "de";
  if (/[ãõç]/iu.test(sample) || /\b(olá|obrigado|preço|cotação)\b/iu.test(sample)) return "pt";
  if (/[A-Za-z]/u.test(sample)) return "en";
  return "other";
}

async function translateToChinese(user: SessionUser, text: string): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed || isChineseText(trimmed)) return "";
  const config = getTranslationAiConfig(user);
  if (!config?.enabled || !config.apiKey) {
    // 无可用模型时返回空，前端会提示“未配置翻译模型”，不阻断录入。
    return "";
  }
  try {
    if (isDedicatedTranslationModel(config.model)) {
      return (await callDedicatedTranslationModel(config, trimmed, {
        sourceLang: "auto",
        targetLang: "Chinese"
      })).trim();
    }
    const prompt = `你是专业外贸翻译。请把下面这段客户消息翻译成简体中文，只返回译文本身，不要解释、不要引号：\n\n${trimmed}`;
    const result = await callAiModel(config, prompt, 4000);
    return result.trim().replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

const webScanEnabled = process.env.NODE_ENV !== "production" && process.env.WHATSAPP_ENABLE_WEB_SCAN === "true";

/**
 * WhatsApp 跟进同步 · CRM 侧大脑（2026-10-15，用户拍板「结论在 CRM 做」）。
 *
 * 插件只保留会话库与触发（定时 tick / 扩展按钮），把当天消息打包 POST 过来；
 * 匹配客户、生成结论（CRM 自己配置的 AI 模型，带 `getAiConfig` 的用例无关首选）、
 * 直写跟进/线索、站内信全部在这里完成 —— 插件时代的 CLI 档不搬（CRM 的 CLI 走
 * Runner 重通道，逐会话摘要用它既慢又绕），模型不可用时降级口径与插件一致。
 * 插件用自签 owner 身份 JWT 调用（与 GET /api/customers 同一套鉴权）。
 */
/**
 * WhatsApp 插件 ↔ CRM 这条链路也走「对接中心」留痕：自动登记一个内置对接方，
 * 每次收发都落报文日志（方向 / 来源 IP / 请求响应体）。
 *
 * 铁律协调：报文日志里的**消息正文会被占位符替换**（「原文不落 CRM 库」照旧成立），
 * 结构、条数、方向、时间戳全部保留；要看正文走客户详情的「查看对话」（按需拉取）。
 */
const WHATSAPP_EXCHANGE_ENDPOINT_NAME = "WhatsApp 插件（自动登记）";

function whatsappPluginBaseUrl() {
  return (process.env.WHATSAPP_PLUGIN_INTERNAL_URL || process.env.WHATSAPP_PLUGIN_BASE_URL || "http://127.0.0.1:3100").replace(/\/+$/u, "");
}

async function ensureWhatsappExchangeEndpoint(teamId: string, ownerId: string) {
  const repository = getExchangeRepository();
  if (!repository) return null;
  const existing = await repository.findEndpointByName(teamId, WHATSAPP_EXCHANGE_ENDPOINT_NAME);
  if (existing) return existing;
  return repository.createEndpoint({
    teamId,
    ownerId,
    name: WHATSAPP_EXCHANGE_ENDPOINT_NAME,
    direction: "both",
    baseUrl: whatsappPluginBaseUrl(),
    authType: "bearer",
    authName: "",
    authSecret: "",
    extraHeadersJson: "{}",
    description: "WhatsApp 浏览器扩展插件与 CRM 的同步链路（系统自动登记）：跟进同步、对话原文按需拉取。",
    onReceive: "log",
    enabled: true
  });
}

/** 报文里出现 messages 数组就把每条 body 换成占位（保留结构；原文不落库）。 */
function redactWhatsappBodies(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactWhatsappBodies);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const clone: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === "body" && typeof item === "string") {
      clone[key] = `【正文 ${item.length} 字 · 略】`;
    } else if (key === "authorization") {
      clone[key] = "Bearer ***";
    } else {
      clone[key] = redactWhatsappBodies(item);
    }
  }
  return clone;
}

function whatsappLogBody(value: unknown): string {
  try {
    return JSON.stringify(redactWhatsappBodies(value)).slice(0, 200_000);
  } catch {
    return String(value).slice(0, 200_000);
  }
}

/** 落报文日志：失败绝不影响主流程（打日志留痕即可）。 */
function logWhatsappExchange(input: Parameters<NonNullable<ReturnType<typeof getExchangeRepository>>["insertMessage"]>[0]) {
  const repository = getExchangeRepository();
  if (!repository) return;
  repository.insertMessage(input).catch((error) => console.error("exchange log failed:", error));
}

export function registerCommunicationRoutes(app: Express) {
  app.get("/api/wecom-command/endpoints", requireAuth, asyncRoute(async (req, res) => {
    if (!canManageWeComCommand(req.user!)) {
      res.status(403).json({ message: "只有团队管理员可以管理企业微信指令回调" });
      return;
    }
    const teamId = weComTeamId(req.user!, String(req.query.teamId || ""));
    const { endpoints } = ensureWeComCollections(getStore());
    res.json({ endpoints: endpoints.filter((item) => item.teamId === teamId).map(publicWeComEndpoint) });
  }));

  app.post("/api/wecom-command/endpoints", requireAuth, asyncRoute(async (req, res) => {
    if (!canManageWeComCommand(req.user!)) {
      res.status(403).json({ message: "只有团队管理员可以配置企业微信指令回调" });
      return;
    }
    const body = z.object({
      connectionId: z.string().trim().min(1).max(100),
      teamId: z.string().trim().max(64).optional().default(""),
      corpId: z.string().trim().regex(/^[A-Za-z0-9_-]{3,100}$/u),
      callbackToken: z.string().trim().min(1).max(128),
      encodingAesKey: z.string().trim().regex(/^[A-Za-z0-9]{43}$/u)
    }).strict().parse(req.body || {});
    const teamId = weComTeamId(req.user!, body.teamId);
    const connection = await findWeComConnection(body.connectionId, teamId);
    const store = getStore();
    const { endpoints } = ensureWeComCollections(store);
    const now = new Date().toISOString();
    const existing = endpoints.find((item) => item.connectionId === connection.id && item.teamId === teamId);
    const endpoint: WecomCommandEndpoint = existing || {
      id: `wce_${randomUUID()}`,
      connectionId: connection.id,
      callbackPublicId: `wcb_${randomUUID().replaceAll("-", "")}`,
      teamId,
      ownerId: connection.ownerId || req.user!.id,
      corpId: body.corpId,
      callbackTokenEncrypted: "",
      encodingAesKeyEncrypted: "",
      status: "active",
      createdAt: now,
      updatedAt: now
    };
    const key = weComMasterKey();
    const context = weComEndpointContext({ ...endpoint, corpId: body.corpId });
    endpoint.corpId = body.corpId;
    endpoint.callbackTokenEncrypted = encryptIntegrationValue(body.callbackToken, key, context);
    endpoint.encodingAesKeyEncrypted = encryptIntegrationValue(body.encodingAesKey, key, context);
    endpoint.status = "active";
    endpoint.updatedAt = now;
    if (!existing) endpoints.unshift(endpoint);
    await store.persist();
    res.status(existing ? 200 : 201).json({ endpoint: publicWeComEndpoint(endpoint) });
  }));

  app.post("/api/wecom-command/endpoints/:id/disable", requireAuth, asyncRoute(async (req, res) => {
    if (!canManageWeComCommand(req.user!)) {
      res.status(403).json({ message: "只有团队管理员可以停用企业微信指令回调" });
      return;
    }
    const store = getStore();
    const { endpoints } = ensureWeComCollections(store);
    const endpoint = endpoints.find((item) => item.id === req.params.id
      && item.teamId === req.user!.teamId);
    if (!endpoint) {
      res.status(404).json({ message: "企业微信指令回调不存在" });
      return;
    }
    endpoint.status = "disabled";
    endpoint.updatedAt = new Date().toISOString();
    await store.persist();
    res.json({ endpoint: publicWeComEndpoint(endpoint) });
  }));

  app.get("/api/wecom-command/bindings", requireAuth, asyncRoute(async (req, res) => {
    const store = getStore();
    const { bindings } = ensureWeComCollections(store);
    if (!canManageWeComCommand(req.user!)) {
      res.json({ bindings: bindings.filter((item) => item.teamId === req.user!.teamId && item.crmUserId === req.user!.id).map((item) => ({
        ...item,
        crmUserName: store.users.find((user) => user.id === item.crmUserId)?.name || ""
      })) });
      return;
    }
    const teamId = weComTeamId(req.user!, String(req.query.teamId || ""));
    res.json({ bindings: bindings.filter((item) => item.teamId === teamId).map((item) => ({
      ...item,
      crmUserName: store.users.find((user) => user.id === item.crmUserId)?.name || ""
    })) });
  }));

  app.post("/api/wecom-command/bindings", requireAuth, asyncRoute(async (req, res) => {
    if (!canManageWeComCommand(req.user!)) {
      res.status(403).json({ message: "只有团队管理员可以绑定企业微信成员" });
      return;
    }
    const body = z.object({
      connectionId: z.string().trim().min(1).max(100),
      teamId: z.string().trim().max(64).optional().default(""),
      wecomUserId: z.string().trim().min(1).max(128),
      crmUserId: z.string().trim().min(1).max(64)
    }).strict().parse(req.body || {});
    const teamId = weComTeamId(req.user!, body.teamId);
    await findWeComConnection(body.connectionId, teamId);
    const store = getStore();
    const { endpoints, bindings } = ensureWeComCollections(store);
    if (!endpoints.some((item) => item.connectionId === body.connectionId && item.teamId === teamId && item.status === "active")) {
      res.status(409).json({ message: "请先启用该企业微信连接的指令回调" });
      return;
    }
    const crmUser = store.users.find((item) => item.id === body.crmUserId && item.teamId === teamId && item.status === "active");
    if (!crmUser) {
      res.status(404).json({ message: "CRM 成员不存在或不属于当前团队" });
      return;
    }
    const conflict = bindings.find((item) => item.connectionId === body.connectionId && item.status === "active"
      && (item.wecomUserId === body.wecomUserId || item.crmUserId === body.crmUserId));
    if (conflict && (conflict.wecomUserId !== body.wecomUserId || conflict.crmUserId !== body.crmUserId)) {
      res.status(409).json({ message: "该企业微信成员或 CRM 成员已经绑定其他账号" });
      return;
    }
    const now = new Date().toISOString();
    const binding: WecomMemberBinding = conflict || bindings.find((item) => item.connectionId === body.connectionId
      && item.wecomUserId === body.wecomUserId) || {
      id: `wmb_${randomUUID()}`,
      connectionId: body.connectionId,
      teamId,
      wecomUserId: body.wecomUserId,
      crmUserId: body.crmUserId,
      status: "active",
      verifiedAt: now,
      createdAt: now,
      updatedAt: now
    };
    binding.teamId = teamId;
    binding.crmUserId = body.crmUserId;
    binding.status = "active";
    binding.verifiedAt = now;
    binding.updatedAt = now;
    if (!bindings.includes(binding)) bindings.unshift(binding);
    await store.persist();
    res.status(201).json({ binding: { ...binding, crmUserName: crmUser.name } });
  }));

  app.delete("/api/wecom-command/bindings/:id", requireAuth, asyncRoute(async (req, res) => {
    if (!canManageWeComCommand(req.user!)) {
      res.status(403).json({ message: "只有团队管理员可以撤销企业微信成员绑定" });
      return;
    }
    const store = getStore();
    const binding = store.wecomMemberBindings?.find((item) => item.id === req.params.id
      && item.teamId === req.user!.teamId);
    if (!binding) {
      res.status(404).json({ message: "企业微信成员绑定不存在" });
      return;
    }
    binding.status = "revoked";
    binding.updatedAt = new Date().toISOString();
    await store.persist();
    res.json({ ok: true, bindingId: binding.id });
  }));

  app.post("/api/wecom/commands/:callbackPublicId", weComCallbackLimiter, express.text({ type: ["text/xml", "application/xml"], limit: "256kb" }), async (req, res) => {
    const store = getStore();
    const { endpoints } = ensureWeComCollections(store);
    const endpoint = endpoints.find((item) => item.callbackPublicId === req.params.callbackPublicId && item.status === "active");
    if (!endpoint) {
      res.status(404).type("text/plain").send("not found");
      return;
    }
    try {
      await assertWeComEndpointReady(endpoint);
      const query = z.object({
        msg_signature: z.string().min(40).max(80),
        timestamp: z.string().regex(/^\d{1,20}$/u),
        nonce: z.string().min(1).max(128)
      }).parse(req.query);
      const config = decryptWeComEndpointConfig(endpoint);
      const rawXml = typeof req.body === "string" ? req.body : "";
      const message = parseWeComEncryptedXml(rawXml, config, query.msg_signature, query.timestamp, query.nonce);
      if (message.msgType !== "text") {
        const reply = "当前仅支持文本指令。";
        recordWeComReceipt(endpoint, message.msgId || `${message.fromUserName}:${message.createTime}`, message.fromUserName, reply);
        await store.persist();
        res.type("application/xml").send(weComCommandResponse(reply, config, query.timestamp, query.nonce));
        return;
      }
      const messageKey = message.msgId || createHash("sha256")
        .update(`${message.fromUserName}\n${message.createTime}\n${message.content}`, "utf8")
        .digest("hex");
      const duplicate = store.wecomCommandReceipts?.some((item) => item.endpointId === endpoint.id && item.messageKey === messageKey);
      if (duplicate) {
        const reply = "这条指令已经处理过了，请查看 CRM 中的结果。";
        res.type("application/xml").send(weComCommandResponse(reply, config, query.timestamp, query.nonce));
        return;
      }
      const actor = weComActorForMessage(endpoint, message.fromUserName);
      if (!actor) {
        const reply = "当前企业微信账号尚未绑定 CRM，请联系公司管理员完成绑定。";
        recordWeComReceipt(endpoint, messageKey, message.fromUserName, reply);
        await store.persist();
        res.type("application/xml").send(weComCommandResponse(reply, config, query.timestamp, query.nonce));
        return;
      }
      const readReply = fastWeComCommand(message.content, weComFastReadData(actor));
      const reply = readReply || (looksLikeWriteCommand(message.content)
        ? "已收到。系统已创建 CRM 待确认操作，不会直接修改数据或发送外部消息，请到 Agent 或审批中心确认。"
        : "已收到。当前支持：查我的待办、查我的客户、查我的商机；涉及写入、转交或外发的操作会先进入 CRM 待确认。" );
      recordWeComReceipt(endpoint, messageKey, message.fromUserName, reply);
      await store.persist();
      if (!readReply) {
        void createAgentPlan(store, actor, message.content, {
          conversationId: `wecom:${endpoint.connectionId}:${message.fromUserName}`,
          activeView: "wecom",
          automationPolicy: "approval"
        }).then((run) => {
          recordWeComAgentNotification(actor, "企业微信指令已转为 CRM 待确认操作", `${run.summary || "操作计划已生成"}\n请在 CRM Agent 页面确认后继续，运行编号：${run.id}`, run.id);
        }).catch((error) => {
          recordWeComAgentNotification(actor, "企业微信指令处理失败", "系统没有执行任何业务写入，请回到 CRM 重新发起。\n原因：" + (error instanceof Error ? error.message : "未知错误"));
        });
      }
      res.type("application/xml").send(weComCommandResponse(reply, config, query.timestamp, query.nonce));
    } catch (error) {
      const status = Number((error as { status?: number }).status || 400);
      res.status(status >= 500 ? 503 : 400).type("text/plain").send("企业微信回调校验失败");
    }
  });

  app.get("/api/wecom/commands/:callbackPublicId", weComCallbackLimiter, async (req, res) => {
    const store = getStore();
    const endpoint = store.wecomCommandEndpoints?.find((item) => item.callbackPublicId === req.params.callbackPublicId && item.status === "active");
    if (!endpoint) {
      res.status(404).type("text/plain").send("not found");
      return;
    }
    try {
      await assertWeComEndpointReady(endpoint);
      const query = z.object({
        msg_signature: z.string().min(40).max(80),
        timestamp: z.string().regex(/^\d{1,20}$/u),
        nonce: z.string().min(1).max(128),
        echostr: z.string().min(1).max(2_000)
      }).parse(req.query);
      const config = decryptWeComEndpointConfig(endpoint);
      assertWeComSignature({ token: config.callbackToken, timestamp: query.timestamp, nonce: query.nonce, encrypted: query.echostr, signature: query.msg_signature });
      res.type("text/plain").send(decryptWeComMessage(query.echostr, config.encodingAesKey, config.corpId));
    } catch (error) {
      const status = Number((error as { status?: number }).status || 400);
      res.status(status >= 500 ? 503 : 400).type("text/plain").send("企业微信回调校验失败");
    }
  });

  /**
   * 仅供内部 whatsapp-plugin 服务同步 CRM 当前已启用的 AI 模型配置（浏览器无法直接调用，绝不向前端暴露明文 API Key）。
   */
  app.get("/api/whatsapp/internal/ai-config", requireAuth, (req, res) => {
    if (req.internalService !== "whatsapp-plugin") {
      res.status(403).json({ message: "仅允许内部通信服务调用该接口" });
      return;
    }
    const config = getTranslationAiConfig(req.user!);
    if (!config || !config.enabled || !config.apiKey || !config.baseUrl || !config.model) {
      res.status(404).json({ message: "CRM 中尚未配置并启用可用的 AI 模型，请先在系统设置中配置" });
      return;
    }
    res.json({
      name: config.name || `${config.provider || "CRM"} · ${config.model}`,
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey
    });
  });

  const buildEntityMessagesResponse = (entity: NonNullable<ReturnType<typeof findWhatsAppEntity>>) => {
    const store = getStore();
    const binding = store.whatsappBindings.find((b) => bindingMatchesEntity(b, entity.entityType, entity.entityId)) || null;
    const messages = store.whatsappMessages
      .filter((m) => bindingMatchesEntity(m, entity.entityType, entity.entityId))
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    return {
      binding: publicWhatsAppBinding(binding),
      messages,
      canManage: entity.canManage,
      entityType: entity.entityType,
      customer: {
        id: entity.entityId,
        entityType: entity.entityType,
        company: entity.company,
        country: entity.country,
        contact: entity.contact,
        phoneNumber: entity.phoneNumber
      }
    };
  };

  const handleBindWhatsAppEntity = async (
    req: express.Request,
    res: express.Response,
    entityType: WhatsAppEntityType,
    entityId: string
  ) => {
    const entity = findWhatsAppEntity(req.user!, entityType, entityId);
    if (!entity) {
      res.status(404).json({ message: entityType === "lead" ? "线索不存在或无权访问" : "客户不存在或无权访问" });
      return;
    }
    if (!entity.canManage) {
      res.status(403).json({ message: entityType === "lead" ? "只有线索负责人可以修改 WhatsApp 绑定" : "只有客户负责人可以修改 WhatsApp 绑定" });
      return;
    }
    const rawBody = z.object({
      phoneNumber: z.string().trim().min(1, "请输入 WhatsApp 号码"),
      waProfileName: z.string().optional().default("")
    }).parse(req.body);
    const normalizedPhone = normalizeInternationalPhone(rawBody.phoneNumber, entity.country);
    if (!/^\+[1-9]\d{6,14}$/u.test(normalizedPhone)) {
      res.status(400).json({ message: "请输入包含国家码的 E.164 号码" });
      return;
    }
    const store = getStore();
    const now = new Date().toISOString();
    let binding = store.whatsappBindings.find((b) => bindingMatchesEntity(b, entityType, entityId));
    if (binding) {
      binding.phoneNumber = normalizedPhone;
      binding.waProfileName = rawBody.waProfileName || binding.waProfileName;
      binding.bindingMode = "manual";
      binding.connectionStatus = "disconnected";
    } else {
      binding = {
        id: `wab_${Date.now()}_${randomUUID().slice(0, 6)}`,
        customerId: entityId,
        entityType,
        phoneNumber: normalizedPhone,
        waProfileName: rawBody.waProfileName || "",
        lastMessageAt: "",
        unreadCount: 0,
        createdAt: now,
        bindingMode: "manual",
        connectionStatus: "disconnected"
      };
      store.whatsappBindings.push(binding);
    }
    if (entity.customer) entity.customer.whatsapp = normalizedPhone;
    if (entity.lead) {
      entity.lead.whatsapp = normalizedPhone;
      entity.lead.lastActivityAt = "刚刚";
    }
    await store.persist();
    res.json({ binding: publicWhatsAppBinding(binding) });
  };

  const handlePostWhatsAppEntityMessage = async (
    req: express.Request,
    res: express.Response,
    entityType: WhatsAppEntityType,
    entityId: string
  ) => {
    const entity = findWhatsAppEntity(req.user!, entityType, entityId);
    if (!entity) {
      res.status(404).json({ message: entityType === "lead" ? "线索不存在或无权访问" : "客户不存在或无权访问" });
      return;
    }
    if (!entity.canManage) {
      res.status(403).json({ message: entityType === "lead" ? "只有线索负责人可以记录 WhatsApp 消息" : "只有客户负责人可以发起 WhatsApp 绑定" });
      return;
    }
    const body = z.object({
      direction: z.enum(["inbound", "outbound"]),
      content: z.string().min(1).max(4000),
      mediaUrl: z.string().optional().default("")
    }).parse(req.body);
    const store = getStore();
    const now = new Date().toISOString();
    const binding = store.whatsappBindings.find((b) => bindingMatchesEntity(b, entityType, entityId));
    let status = body.direction === "outbound" ? "recorded" : "read";
    const deliveryMode: "manual" | "web-scan" | "twilio-api" = binding?.bindingMode || "manual";
    let delivered = deliveryMode === "manual";

    if (body.direction === "outbound" && deliveryMode !== "manual" && entity.customer) {
      try {
        await store.reloadProspectQualificationTeam?.(req.user!.teamId);
        assertCrmOutreachEligible(store, {
          target: { entityType: "customer", entity: entity.customer },
          actorId: req.user!.id,
          channel: "whatsapp",
          recipient: binding?.phoneNumber || entity.customer.whatsapp || ""
        });
      } catch (error) {
        if (sendProspectQualificationError(res, error)) return;
        throw error;
      }
    }

    if (body.direction === "outbound" && binding?.bindingMode === "twilio-api") {
      try {
        delivered = Boolean(binding.twilioPhoneNumber && binding.phoneNumber)
          && await twilioManager.sendMessage(binding.twilioPhoneNumber || "", binding.phoneNumber, body.content);
      } catch {
        delivered = false;
      }
      status = delivered ? "sent" : "failed";
    } else if (body.direction === "outbound" && binding?.bindingMode === "web-scan") {
      try {
        delivered = binding.connectionStatus === "connected" && Boolean(binding.sessionData && binding.phoneNumber)
          && await whatsappWebManager.sendMessage(binding.sessionData || "", binding.phoneNumber, body.content);
      } catch {
        delivered = false;
      }
      status = delivered ? "sent" : "failed";
    }

    const contentTranslated = await translateToChinese(req.user!, body.content);
    const message = {
      id: `wam_${Date.now()}_${randomUUID().slice(0, 6)}`,
      customerId: entityId,
      entityType,
      direction: body.direction,
      content: body.content,
      contentTranslated,
      mediaUrl: body.mediaUrl || "",
      status,
      waMessageId: "",
      createdAt: now
    };
    store.whatsappMessages.push(message);
    if (binding) binding.lastMessageAt = now;
    if (entity.lead) markLeadContactedByChannel(entity.lead);
    await store.persist();
    res.json({ message, delivery: { mode: deliveryMode, delivered } });
  };

  const handleMarkWhatsAppEntityRead = async (
    req: express.Request,
    res: express.Response,
    entityType: WhatsAppEntityType,
    entityId: string
  ) => {
    const entity = findWhatsAppEntity(req.user!, entityType, entityId);
    if (!entity) {
      res.status(404).json({ message: entityType === "lead" ? "线索不存在或无权访问" : "客户不存在或无权访问" });
      return;
    }
    const binding = getStore().whatsappBindings.find((item) => bindingMatchesEntity(item, entityType, entityId));
    if (binding?.unreadCount) {
      binding.unreadCount = 0;
      await getStore().persist();
    }
    res.json({ ok: true });
  };

  // 聊天中心:所有有绑定/消息的客户与线索会话概览
  app.get("/api/whatsapp/threads", requireAuth, (req, res) => {
    const store = getStore();
    const threads: Array<Record<string, unknown>> = [];

    for (const customer of store.customers) {
      if (isPublicCustomer(customer) || customer.ownerId !== req.user!.id) continue;
      const binding = store.whatsappBindings.find((b) => bindingMatchesEntity(b, "customer", customer.id));
      const messages = store.whatsappMessages.filter((m) => bindingMatchesEntity(m, "customer", customer.id));
      const last = messages[messages.length - 1];
      if (!binding && messages.length === 0) continue;
      threads.push({
        customerId: customer.id,
        entityType: "customer",
        entityId: customer.id,
        company: customer.company,
        country: customer.country,
        contact: customer.contact,
        phoneNumber: binding?.phoneNumber || normalizeInternationalPhone(customer.whatsapp || customer.phone, customer.country),
        waProfileName: binding?.waProfileName || "",
        unreadCount: binding?.unreadCount || 0,
        lastMessage: last ? (last.content || "") : "",
        lastMessageAt: last ? last.createdAt : (binding?.lastMessageAt || ""),
        messageCount: messages.length,
        bindingMode: binding?.bindingMode || "manual",
        connectionStatus: binding?.connectionStatus || "disconnected",
        canManage: canManageWhatsAppBinding(req.user!, customer)
      });
    }

    for (const lead of store.leads) {
      if (lead.deletedAt || lead.convertedCustomerId || lead.ownerId !== req.user!.id) continue;
      const binding = store.whatsappBindings.find((b) => bindingMatchesEntity(b, "lead", lead.id));
      const messages = store.whatsappMessages.filter((m) => bindingMatchesEntity(m, "lead", lead.id));
      const last = messages[messages.length - 1];
      if (!binding && messages.length === 0) continue;
      threads.push({
        customerId: lead.id,
        entityType: "lead",
        entityId: lead.id,
        company: lead.company,
        country: lead.country,
        contact: lead.contact,
        phoneNumber: binding?.phoneNumber || normalizeInternationalPhone(lead.whatsapp || lead.phone, lead.country),
        waProfileName: binding?.waProfileName || "",
        unreadCount: binding?.unreadCount || 0,
        lastMessage: last ? (last.content || "") : "",
        lastMessageAt: last ? last.createdAt : (binding?.lastMessageAt || ""),
        messageCount: messages.length,
        bindingMode: binding?.bindingMode || "manual",
        connectionStatus: binding?.connectionStatus || "disconnected",
        canManage: true
      });
    }

    threads.sort((a, b) => (String(b.lastMessageAt) < String(a.lastMessageAt) ? -1 : 1));
    res.json({ threads });
  });

  // 统一读取即刻沟通右侧栏所需的当前会话关联 CRM 上下文（客户或线索，绝不混入无关数据）
  app.get("/api/whatsapp/crm-context", requireAuth, asyncRoute(async (req, res) => {
    const store = getStore();
    const rawPhone = String(req.query.phone || "").trim();
    const rawName = String(req.query.name || "").trim();
    const crmContactId = String(req.query.crmContactId || "").trim();
    const digitsOnly = (value?: string) => String(value || "").replace(/\D/gu, "").replace(/^0+/u, "");
    const targetNormalized = normalizeInternationalPhone(rawPhone);
    const targetDigits = digitsOnly(targetNormalized || rawPhone);
    const phoneMatches = (candidatePhone?: string, candidateCountry?: string) => {
      if (!targetDigits || targetDigits.length < 7) return false;
      const normalizedCandidate = normalizeInternationalPhone(candidatePhone, candidateCountry);
      const candidateDigits = digitsOnly(normalizedCandidate || candidatePhone);
      if (!candidateDigits || candidateDigits.length < 7) return false;
      return candidateDigits === targetDigits;
    };
    const ownerNameOf = (userId?: string) => store.users.find((u) => u.id === userId)?.name || "";
    const summarizeResearch = (record: Awaited<ReturnType<typeof latestBackgroundResearch>>) => record
      ? {
          score: record.score,
          verdict: record.verdict,
          summary: record.summary,
          completedAt: record.createdAt
        }
      : null;
    const resolveLeadConversion = (lead: Lead) => {
      const sources = store.leadSourceEvents.filter((source) =>
        source.leadId === lead.id && source.teamId === lead.teamId
        && source.channel === PROSPECT_LEAD_SOURCE_CHANNEL
      );
      const prospect = store.tenantProspects.find((item) =>
        item.teamId === lead.teamId && item.leadId === lead.id
        && sources.some((source) => source.externalId === item.id)
      );
      if (prospect) return { mode: "prospect" as const, prospectId: prospect.id };
      if (lead.sourceChannel !== PROSPECT_LEAD_SOURCE_CHANNEL && !sources.length) {
        return { mode: "lead" as const };
      }
      const isDirectCandidate = sources.length > 0 && sources.every((source) => {
        try {
          const payload = JSON.parse(source.rawPayload) as { candidateId?: string; contract?: string } | null;
          return Boolean(source.externalId && payload?.candidateId === source.externalId
            && payload.contract !== PROSPECT_LEAD_CONVERSION_CONTRACT
            && store.websiteOpportunities.some((candidate) =>
              candidate.id === source.externalId && candidate.leadId === lead.id
              && candidate.teamId === lead.teamId && candidate.ownerId === source.ownerId
            ));
        } catch {
          return false;
        }
      });
      return isDirectCandidate ? { mode: "lead" as const } : { mode: "unresolved" as const };
    };

    const visibleCustomers = store.customers.filter((item) =>
      canSeeOwner(req.user!, item.ownerId, item.teamId) && !isPublicCustomer(item)
    );
    const visibleLeads = store.leads.filter((item) =>
      !item.deletedAt && canSeeOwner(req.user!, item.ownerId, item.teamId)
    );

    let matchedCustomer: Customer | undefined = crmContactId
      ? visibleCustomers.find((item) => item.id === crmContactId)
      : undefined;
    if (!matchedCustomer && targetDigits) {
      const customerBinding = store.whatsappBindings.find((b) =>
        b.entityType !== "lead" && phoneMatches(b.phoneNumber)
        && visibleCustomers.some((item) => item.id === b.customerId)
      );
      if (customerBinding) {
        matchedCustomer = visibleCustomers.find((item) => item.id === customerBinding.customerId);
      }
    }
    if (!matchedCustomer && targetDigits) {
      matchedCustomer = visibleCustomers.find((item) =>
        phoneMatches(item.whatsapp, item.country) || phoneMatches(item.phone, item.country)
      );
    }

    let matchedLead: Lead | undefined;
    if (!matchedCustomer) {
      matchedLead = crmContactId ? visibleLeads.find((item) => item.id === crmContactId) : undefined;
      if (!matchedLead && targetDigits) {
        const leadBinding = store.whatsappBindings.find((b) =>
          b.entityType === "lead" && phoneMatches(b.phoneNumber)
          && visibleLeads.some((item) => item.id === b.customerId)
        );
        if (leadBinding) {
          matchedLead = visibleLeads.find((item) => item.id === leadBinding.customerId);
        }
      }
      if (!matchedLead && targetDigits) {
        matchedLead = visibleLeads.find((item) =>
          phoneMatches(item.whatsapp, item.country) || phoneMatches(item.phone, item.country)
        );
      }
      if (matchedLead?.convertedCustomerId) {
        const converted = visibleCustomers.find((item) => item.id === matchedLead!.convertedCustomerId);
        if (converted) {
          matchedCustomer = converted;
          matchedLead = undefined;
        }
      }
    }

    if (matchedCustomer) {
      const customerView = customerWithPipeline(matchedCustomer, req.user!);
      const activities = store.customerActivities
        .filter((item) => item.customerId === matchedCustomer!.id)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, 8)
        .map((item) => ({
          id: item.id,
          type: item.type,
          content: item.content,
          nextReminder: item.nextReminder || "",
          operatorName: ownerNameOf(item.operatorId),
          createdAt: item.createdAt
        }));
      const todos = store.todos
        .filter((item) => !item.done && item.customerId === matchedCustomer!.id && canSeeOwner(req.user!, item.ownerId, item.teamId))
        .sort((left, right) => left.dueAt.localeCompare(right.dueAt))
        .slice(0, 5);
      const research = summarizeResearch(await latestBackgroundResearch(req.user!, "customer", matchedCustomer.id));
      res.json({
        entityType: "customer",
        customer: customerView,
        lead: null,
        research,
        activities,
        todos
      });
      return;
    }

    if (matchedLead) {
      const activities = store.leadActivities
        .filter((item) => item.leadId === matchedLead!.id)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, 8)
        .map((item) => ({
          id: item.id,
          type: item.type,
          content: item.content,
          nextReminder: item.nextFollowAt || "",
          operatorName: ownerNameOf(item.operatorId),
          createdAt: item.createdAt
        }));
      const todos = store.todos
        .filter((item) => !item.done && item.leadId === matchedLead!.id && canSeeOwner(req.user!, item.ownerId, item.teamId))
        .sort((left, right) => left.dueAt.localeCompare(right.dueAt))
        .slice(0, 5);
      const research = summarizeResearch(await latestBackgroundResearch(req.user!, "lead", matchedLead.id));
      res.json({
        entityType: "lead",
        customer: null,
        lead: {
          id: matchedLead.id,
          company: matchedLead.company,
          contact: matchedLead.contact,
          country: matchedLead.country,
          email: matchedLead.email,
          phone: matchedLead.phone,
          whatsapp: matchedLead.whatsapp || "",
          sourceUrl: matchedLead.sourceUrl || "",
          stage: matchedLead.stage,
          intent: matchedLead.intent,
          status: matchedLead.status,
          nextFollowAt: matchedLead.nextFollowAt || "",
          ownerName: ownerNameOf(matchedLead.ownerId),
          remark: matchedLead.remark || "",
          convertedCustomerId: matchedLead.convertedCustomerId || "",
          conversion: resolveLeadConversion(matchedLead)
        },
        research,
        activities,
        todos
      });
      return;
    }

    const q = rawName.toLowerCase();
    const candidates = q.length >= 2
      ? [
          ...visibleCustomers
            .filter((item) =>
              item.company.toLowerCase().includes(q)
              || (item.contact || "").toLowerCase().includes(q)
              || (item.phone || "").toLowerCase().includes(q)
              || (item.whatsapp || "").toLowerCase().includes(q)
            )
            .map((item) => ({
              entityType: "customer" as const,
              id: item.id,
              company: item.company,
              contact: item.contact || "",
              phone: item.phone || "",
              whatsapp: item.whatsapp || ""
            })),
          ...visibleLeads
            .filter((item) =>
              !item.convertedCustomerId
              && (
                item.company.toLowerCase().includes(q)
                || (item.contact || "").toLowerCase().includes(q)
                || (item.phone || "").toLowerCase().includes(q)
                || (item.whatsapp || "").toLowerCase().includes(q)
              )
            )
            .map((item) => ({
              entityType: "lead" as const,
              id: item.id,
              company: item.company,
              contact: item.contact || "",
              phone: item.phone || "",
              whatsapp: item.whatsapp || ""
            }))
        ].slice(0, 5)
      : [];

    res.json({
      entityType: null,
      customer: null,
      lead: null,
      research: null,
      activities: [],
      todos: [],
      candidates
    });
  }));

  // 某客户的对话记录 + 绑定信息
  app.get("/api/whatsapp/customers/:customerId/messages", requireAuth, (req, res) => {
    const entity = findWhatsAppEntity(req.user!, "customer", req.params.customerId);
    if (!entity) {
      res.status(404).json({ message: "客户不存在或无权访问" });
      return;
    }
    res.json(buildEntityMessagesResponse(entity));
  });

  // 绑定/更新 WhatsApp 手机号
  app.post("/api/whatsapp/customers/:customerId/binding", requireAuth, asyncRoute(async (req, res) => {
    await handleBindWhatsAppEntity(req, res, "customer", req.params.customerId);
  }));

  // 手动录入一条对话(收/发),非中文自动翻译
  app.post("/api/whatsapp/customers/:customerId/messages", requireAuth, asyncRoute(async (req, res) => {
    await handlePostWhatsAppEntityMessage(req, res, "customer", req.params.customerId);
  }));

  app.post("/api/whatsapp/customers/:customerId/read", requireAuth, asyncRoute(async (req, res) => {
    await handleMarkWhatsAppEntityRead(req, res, "customer", req.params.customerId);
  }));

  // 通用实体（customer / lead）WhatsApp 接口
  app.get("/api/whatsapp/entities/:entityType/:entityId/messages", requireAuth, (req, res) => {
    const entityType = z.enum(["customer", "lead"]).parse(req.params.entityType);
    const entity = findWhatsAppEntity(req.user!, entityType, req.params.entityId);
    if (!entity) {
      res.status(404).json({ message: entityType === "lead" ? "线索不存在或无权访问" : "客户不存在或无权访问" });
      return;
    }
    res.json(buildEntityMessagesResponse(entity));
  });

  app.post("/api/whatsapp/entities/:entityType/:entityId/binding", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["customer", "lead"]).parse(req.params.entityType);
    await handleBindWhatsAppEntity(req, res, entityType, req.params.entityId);
  }));

  app.post("/api/whatsapp/entities/:entityType/:entityId/messages", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["customer", "lead"]).parse(req.params.entityType);
    await handlePostWhatsAppEntityMessage(req, res, entityType, req.params.entityId);
  }));

  app.post("/api/whatsapp/entities/:entityType/:entityId/read", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["customer", "lead"]).parse(req.params.entityType);
    await handleMarkWhatsAppEntityRead(req, res, entityType, req.params.entityId);
  }));

  // 一键生成 WhatsApp 破冰话术（2~3 句简短口语化英文，突出本人+公司及匹配卖点）
  const cleanPersonalName = (raw?: string) =>
    String(raw || "").trim().replace(/_+/gu, " ").replace(/\s+/gu, " ").trim();
  const isSameAsCompany = (candidate: string, company: string) => {
    const a = candidate.toLowerCase().replace(/[\s_\-.]+/gu, "");
    const b = company.toLowerCase().replace(/[\s_\-.]+/gu, "");
    if (!a || !b) return false;
    return a === b || (b.length >= 4 && a.includes(b));
  };
  const isGenericName = (name: string) =>
    /^(?:admin|super\s*admin|goodjob\s*admin.*|sales\s*team|team|support|info|user|test)$/iu.test(name.trim());
  const resolveWhatsAppSenderName = (user: { name?: string; emailSenderName?: string }, companyName: string) => {
    const userName = cleanPersonalName(user.name);
    if (userName && !isSameAsCompany(userName, companyName) && !isGenericName(userName)) return userName;
    const senderAlias = cleanPersonalName(user.emailSenderName);
    if (senderAlias && !isSameAsCompany(senderAlias, companyName) && !isGenericName(senderAlias)) return senderAlias;
    if (userName && !isSameAsCompany(userName, companyName)) return userName;
    return "Sales Team";
  };
  const resolveWhatsAppGreeting = (contact?: string) => {
    const raw = String(contact || "").trim();
    if (!raw || /^(?:general|enquir|inquir|info|sales|support|office|contact|admin|reception|unknown|待维护|未维护|未知)/iu.test(raw)) {
      return "Hi there,";
    }
    const first = raw.split(/[\s·,/]+/u)[0]?.trim() || "";
    if (!first || /^(?:general|enquir|inquir|info|sales|support|office|contact|admin|reception|unknown|待维护|未维护|未知)$/iu.test(first)) {
      return "Hi there,";
    }
    if (!/^[A-Za-z][A-Za-z'’-]{1,24}$/u.test(first)) {
      return "Hi there,";
    }
    return `Hi ${first},`;
  };
  const compactProductSummary = (raw?: string) => {
    const cleaned = String(raw || "")
      .trim()
      .replace(/^(?:supplies|we supply|specialize in|we specialize in)\s+/iu, "")
      .trim();
    if (!cleaned) return "industrial products";
    const clause = cleaned.split(/[.;，。]|\bacross\b|\bwith\b|\bfor\b/iu)[0]?.trim() || cleaned;
    const stripTrailingPunctuation = (value: string) => value.replace(/[&,;:/\-–—(\s]+$/u, "").trim();
    if (clause.length <= 80) {
      return stripTrailingPunctuation(clause) || "industrial products";
    }
    const splitCandidates = clause
      .split(/\s*(?:\(|\band\b|&|,)\s*/iu)
      .map((part) => stripTrailingPunctuation(part))
      .filter(Boolean);
    if (splitCandidates[0] && splitCandidates[0].length >= 12 && splitCandidates[0].length <= 80) {
      return splitCandidates[0];
    }
    const sliced = clause.slice(0, 78).replace(/\s+\S*$/u, "").trim() || clause.slice(0, 78);
    return stripTrailingPunctuation(sliced) || "industrial products";
  };
  const isNonSourcingRole = (contact?: string) =>
    /\b(?:marketing|investor\s+relations?|hr|human\s+resources?|recruitment|recruiter|pr|public\s+relations?|finance|accountant|legal|it)\b/iu.test(String(contact || ""));
  const sanitizeResearchTextForIcebreaker = (text: string) =>
    String(text || "")
      .split(/(?<=[。！？.!?;；])\s*/u)
      .map((part) => part.trim())
      .filter((part) => part && !/CRM\s*未提供我方产品|未提供我方产品规格|CRM\s*did\s+not\s+provide\s+our\s+product/iu.test(part))
      .join(" ")
      .trim();
  const extractIcebreakerCandidate = (rawAiText: string): string => {
    const cleanCandidate = (text: string) => {
      let out = text.trim();
      if (out && !out.includes("(") && out.endsWith(")")) {
        out = out.slice(0, -1).trim();
      }
      return out;
    };
    const isAcceptable = (text: string) => Boolean(
      text
      && text.length >= 20
      && !/^\s*[{[]/u.test(text)
      && !/"message"\s*:/iu.test(text)
      && !/[一-鿿\u0600-\u06FF]/u.test(text)
    );
    try {
      const parsed = extractJsonObject(rawAiText) as { message?: unknown };
      if (typeof parsed?.message === "string") {
        const cleaned = cleanCandidate(parsed.message);
        if (isAcceptable(cleaned)) return cleaned.slice(0, 420);
      }
    } catch {
      // Fallback extraction below when strict JSON parse fails
    }
    const jsonFieldMatch = rawAiText.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/su);
    if (jsonFieldMatch?.[1]) {
      const unescaped = cleanCandidate(
        jsonFieldMatch[1]
          .replace(/\\"/gu, '"')
          .replace(/\\n/gu, " ")
          .replace(/\\\\/gu, "\\")
      );
      if (isAcceptable(unescaped)) return unescaped.slice(0, 420);
    }
    const plain = cleanCandidate(
      rawAiText
        .trim()
        .replace(/^```(?:json|text)?\s*/iu, "")
        .replace(/```$/iu, "")
        .replace(/^(?:here(?:'s| is)\s+(?:your|the|a)\s+(?:whatsapp\s+)?(?:icebreaker|message)\s*:\s*|sure[,!.]?\s*)/iu, "")
        .replace(/^["'`]+|["'`]+$/gu, "")
    );
    if (isAcceptable(plain)) return plain.slice(0, 420);
    return "";
  };
  const ICEBREAKER_STYLES = [
    {
      name: "workshop_hook",
      guidance: "Open with sender name + company, add a 3-6 word nod to what their business actually makes or sources, pair with our single matched product line + 1 strength, and end with a casual question."
    },
    {
      name: "direct_intro",
      guidance: "Use a crisp conversational opener introducing yourself and company, give 1 concrete sentence on how our single best-fit product line suits their business, and offer a quick spec sheet or sample."
    },
    {
      name: "quality_angle",
      guidance: "Introduce yourself briefly, highlight 1 practical quality/performance advantage from our matched product line that fits their operation, and ask who handles supplier evaluation or purchasing."
    },
    {
      name: "quick_check",
      guidance: "Keep it ultra-friendly and natural: introduce yourself + company, casually check if they handle supplier sourcing while tying in 1 specific fit from our matched product line."
    }
  ] as const;
  const inferEnglishIndustryNeed = (entity: { company?: string; remark?: string }, summary?: string) => {
    const context = `${entity.company || ""} ${entity.remark || ""} ${summary || ""}`.toLowerCase();
    if (/aluminum|aluminium|extrusion|profile|anodiz|铝型材|铝挤压/u.test(context)) {
      return "architectural aluminum profiles";
    }
    if (/scaffold|formwork|steel|rack|shelv|storage|warehouse|cabinet|模板|脚手架|仓储|货架|铁柜/u.test(context)) {
      return /scaffold|formwork|模板|脚手架/u.test(context) ? "steel formwork and scaffolding" : "metal racking and storage systems";
    }
    if (/coating|sheet metal|metal finishing|铁件|钣金|粉末喷涂|涂装/u.test(context)) {
      return "industrial manufacturing";
    }
    return "your production line";
  };

  app.post("/api/whatsapp/entities/:entityType/:entityId/icebreaker", requireAuth, asyncRoute(async (req, res) => {
    const entityType = z.enum(["customer", "lead"]).parse(req.params.entityType);
    const entity = findWhatsAppEntity(req.user!, entityType, req.params.entityId);
    if (!entity) {
      res.status(404).json({ message: entityType === "lead" ? "线索不存在或无权访问" : "客户不存在或无权访问" });
      return;
    }
    const rawPhone = entity.lead ? (entity.lead.whatsapp || entity.lead.phone) : (entity.customer?.whatsapp || entity.customer?.phone || "");
    const normalizedPhone = normalizeInternationalPhone(rawPhone, entity.country);
    const inferredFromCountry = Boolean(
      rawPhone
      && normalizedPhone
      && !String(rawPhone).trim().startsWith("+")
      && !String(rawPhone).replace(/\D/gu, "").startsWith("00")
    );
    const researchRecord = await latestBackgroundResearch(req.user!, entityType, entity.entityId);
    const research = developmentEmailResearchInput(researchRecord);
    const sanitizedResearch = research
      ? {
          summary: sanitizeResearchTextForIcebreaker(research.summary),
          facts: research.facts
            .map((f) => ({
              label: f.label,
              value: sanitizeResearchTextForIcebreaker(f.value)
            }))
            .filter((f) => Boolean(f.value))
            .slice(0, 4),
          opportunities: research.opportunities.map((o) => sanitizeResearchTextForIcebreaker(o)).filter(Boolean).slice(0, 3),
          talkTracks: research.talkTracks.map((t) => sanitizeResearchTextForIcebreaker(t)).filter(Boolean).slice(0, 2)
        }
      : null;
    const researchUsed = Boolean(
      sanitizedResearch
      && (sanitizedResearch.summary || sanitizedResearch.facts.length || sanitizedResearch.opportunities.length || sanitizedResearch.talkTracks.length)
    );
    const bizCtx = await buildTeamBusinessContext(req.user!.teamId, {
      scene: "whatsapp",
      target: {
        company: entity.company,
        country: entity.country,
        business: entity.lead?.remark || "",
        researchSummary: sanitizedResearch?.summary || ""
      }
    });
    const profile = bizCtx.profile;
    const companyName = profile.companyName || "our company";
    const senderName = resolveWhatsAppSenderName(req.user!, companyName);
    const topMatchedLine = bizCtx.matchedLines[0]?.line;
    const matchedLineName = topMatchedLine ? (topMatchedLine.nameEn || topMatchedLine.nameZh) : "";
    const matchedStrength = topMatchedLine?.keyStrengths || bizCtx.aiContext.coreAdvantages[0] || "";
    const productSummary = matchedLineName || bizCtx.matchedProductsEnglish || profile.productSummary || "industrial products";
    const shortProduct = compactProductSummary(productSummary);
    const greeting = resolveWhatsAppGreeting(entity.contact);

    const buildFallbackIcebreaker = () => {
      const industryNeed = inferEnglishIndustryNeed(
        { company: entity.company, remark: entity.lead?.remark },
        sanitizedResearch?.summary
      );
      const isDecisionMaker = !isNonSourcingRole(entity.contact)
        && /\b(?:ceo|owner|founder|president|director|chairman|gm|general manager|manager|purchasing|procurement|supply chain|buyer|head)\b/iu.test(entity.contact || "");
      const variants = [
        `${greeting} I'm ${senderName} from ${companyName}. We supply ${shortProduct} suited for ${industryNeed}. ${isDecisionMaker ? "Would you like a quick catalog or spec sheet?" : "Do you handle supplier sourcing?"}`,
        `${greeting} ${senderName} here from ${companyName}. We offer ${shortProduct} tailored for ${industryNeed}. Happy to send over a quick spec sheet or sample?`,
        `${greeting} I'm ${senderName} at ${companyName}. For ${industryNeed}, our ${shortProduct} delivers consistent quality and reliable lead time. Are you the right contact for sourcing?`
      ];
      const seedText = `${entity.entityId}:${Date.now()}`;
      let hash = 0;
      for (let i = 0; i < seedText.length; i += 1) {
        hash = (hash * 31 + seedText.charCodeAt(i)) >>> 0;
      }
      return variants[hash % variants.length]!.replace(/\s+/gu, " ").trim();
    };

    let message = "";
    let engine = researchUsed ? "通用破冰模板（含背调摘要）" : "通用破冰模板";
    let usedFallback = true;
    let aiError = "";
    const config = getAiConfig(req.user!, "emailDraft") || getAiConfig(req.user!);
    if (config?.enabled && config.apiKey) {
      const style = ICEBREAKER_STYLES[Math.floor(Math.random() * ICEBREAKER_STYLES.length)]!;
      const nonSourcing = isNonSourcingRole(entity.contact);
      const prompt = [
        "Write one short, natural B2B WhatsApp icebreaker message in English (2 to 3 very short conversational sentences, strictly 25 to 42 words total).",
        `Return ONLY a valid JSON object: {"message": "<your English WhatsApp message>"}.`,
        "Rules:",
        `- Style angle (${style.name}): ${style.guidance}`,
        `- Sentence 1 MUST introduce the sender by personal name (${senderName}) and company (${companyName}) naturally starting with "${greeting}" (e.g. "${greeting} I'm ${senderName} from ${companyName}." or "${greeting} ${senderName} here from ${companyName}."). NEVER use the company name as the sender's personal name, and NEVER say "reaching out from".`,
        "- Use `recipient` and `research` ONLY to understand what the RECIPIENT makes or buys (even if written in Chinese or Arabic), then write 100% in natural conversational English (ZERO Chinese or Arabic characters). IGNORE any speculation in `research` about what OUR company supplies — our actual offering is strictly defined by `sender.matchedProductLine` and `sender.compactContext`.",
        "- Mention ONLY sender.matchedProductLine and at most ONE supporting advantage from sender.keyEdge tailored to this recipient's actual work. Strictly FORBID listing unrelated product lines or applications.",
        "- Avoid stiff brochure ad-copy. Keep tone natural like a real export manager messaging on WhatsApp.",
        nonSourcing
          ? "- The recipient's role is NOT purchasing (e.g. marketing/investor relations/HR), so close by politely asking who handles procurement or technical supplier evaluation."
          : "- Close with one natural, idiomatic, low-friction question matched to recipient.contact (if purchasing/owner/GM/decision-maker, lightly offer a spec sheet, catalog, or sample; otherwise ask if they handle supplier sourcing).",
        "- NO email subject line, NO 'Dear', NO 'Best regards' sign-off, NO placeholders like [Company].",
        JSON.stringify({
          style: style.name,
          greeting,
          sender: {
            name: senderName,
            company: companyName,
            matchedProductLine: productSummary,
            keyEdge: matchedStrength,
            compactContext: bizCtx.promptBlock
          },
          recipient: {
            company: entity.company,
            contact: entity.contact,
            country: entity.country,
            remark: entity.lead?.remark || ""
          },
          research: sanitizedResearch
        })
      ].join("\n");
      try {
        const aiConfig = { ...config, temperature: Math.max(config.temperature ?? 0.1, 0.75) };
        const rawAiText = await callAiModel(aiConfig, prompt, 6000);
        const candidate = extractIcebreakerCandidate(rawAiText);
        if (candidate) {
          message = candidate;
          engine = researchUsed ? `${config.name || config.model}（含背调）` : (config.name || config.model || "AI");
          usedFallback = false;
        } else {
          aiError = `invalid_ai_output:${rawAiText.trim().slice(0, 140)}`;
          console.warn("[whatsapp-icebreaker] AI output rejected, using fallback:", aiError);
        }
      } catch (err) {
        aiError = err instanceof Error ? err.message : String(err);
        console.warn("[whatsapp-icebreaker] AI call failed, using fallback:", aiError);
      }
    }
    if (!message) message = buildFallbackIcebreaker();

    const store = getStore();
    store.logs.unshift({
      id: `log_wa_ice_${Date.now()}_${randomUUID().slice(0, 6)}`,
      level: usedFallback && aiError ? "warning" : "info",
      category: "system",
      action: "whatsapp_icebreaker",
      message: `生成 WhatsApp 破冰话术：${entity.company}（${engine}）`,
      actorId: req.user!.id,
      actorName: req.user!.name || req.user!.email || req.user!.id,
      meta: {
        entityType,
        entityId: entity.entityId,
        company: entity.company,
        contact: entity.contact,
        engine,
        usedFallback,
        matchedLine: matchedLineName || productSummary,
        researchUsed,
        ...(aiError ? { aiError } : {}),
        generatedMessage: message
      },
      createdAt: new Date().toISOString(),
      ownerId: req.user!.id,
      teamId: req.user!.teamId
    });
    if (store.logs.length > 5000) store.logs.length = 5000;
    console.info(
      "[whatsapp-icebreaker]",
      JSON.stringify({
        entityType,
        entityId: entity.entityId,
        company: entity.company,
        engine,
        usedFallback,
        matchedLine: matchedLineName || productSummary,
        aiError: aiError || undefined
      })
    );
    void store.persist().catch((err) => console.error("whatsapp icebreaker log persist failed:", err));

    res.json({
      message,
      phone: normalizedPhone,
      inferredFromCountry,
      researchUsed,
      engine,
      usedFallback,
      matchedLine: matchedLineName || productSummary
    });
  }));

  // 对已有消息重新翻译(用户点击“翻译”按钮)
  app.post("/api/whatsapp/messages/:id/translate", requireAuth, asyncRoute(async (req, res) => {
    const store = getStore();
    const message = store.whatsappMessages.find((m) => m.id === req.params.id);
    if (!message) {
      res.status(404).json({ message: "消息不存在" });
      return;
    }
    const entity = findWhatsAppEntity(req.user!, message.entityType || "customer", message.customerId);
    if (!entity) {
      res.status(403).json({ message: "无权访问该消息" });
      return;
    }
    if (isChineseText(message.content)) {
      res.json({ message, skipped: true, reason: "中文无需翻译" });
      return;
    }
    const translated = await translateToChinese(req.user!, message.content);
    if (!translated) {
      res.status(400).json({ message: "翻译失败，请检查是否已配置并启用 AI 模型" });
      return;
    }
    message.contentTranslated = translated;
    await store.persist();
    res.json({ message });
  }));

  // 官方 WhatsApp 网页版双向 AI 翻译（支持客户来信译中文 & 发信中译外）
  app.post("/api/whatsapp/translate-text", requireAuth, asyncRoute(async (req, res) => {
    const body = z.object({
      text: z.string().trim().min(1).max(4000),
      direction: z.enum(["inbound", "outbound"]).optional().default("inbound"),
      targetLang: z.string().trim().max(32).optional().default("zh-CN"),
      contextHint: z.string().trim().max(500).optional().default("")
    }).parse(req.body || {});

    const config = getTranslationAiConfig(req.user!);
    if (!config?.enabled || !config.apiKey) {
      res.status(400).json({ message: "请先在 GoodJob「AI 模型配置」中启用一个可用模型（支持专职翻译模型 qwen-mt-lite 或通用模型）" });
      return;
    }

    const dedicated = isDedicatedTranslationModel(config.model);

    if (body.direction === "inbound") {
      const latinCount = (body.text.match(/[A-Za-z]/g) || []).length;
      const nonSpaceLen = body.text.replace(/\s+/g, "").length || 1;
      if (isChineseText(body.text) && latinCount / nonSpaceLen < 0.25) {
        res.json({ translated: "", skipped: true, sourceLang: "zh-CN", model: config.model });
        return;
      }
      if (dedicated) {
        const translated = await callDedicatedTranslationModel(config, body.text, {
          sourceLang: "auto",
          targetLang: "Chinese"
        });
        res.json({
          translated,
          skipped: false,
          sourceLang: detectLightweightLang(body.text),
          model: config.model
        });
        return;
      }
      const prompt = [
        "你是专业外贸商务翻译。请将下面的 WhatsApp 客户消息准确、自然地翻译为简体中文。",
        "严格输出一行 JSON，格式：{\"translated\":\"简体中文译文\",\"sourceLang\":\"en|es|ar|fr|de|pt|ru|ja|ko|other\"}。",
        "不要解释，不要 markdown 代码块。",
        "",
        `原文：${body.text}`
      ].join("\n");
      const raw = await callAiModel(config, prompt, 8000);
      const parsed = extractJsonObject(raw) as { translated?: string; sourceLang?: string } | null;
      const translated = String(parsed?.translated || raw || "")
        .trim()
        .replace(/^["'“]|["'”]$/g, "");
      if (!translated) {
        res.status(502).json({ message: "AI 未返回有效译文，请稍后重试" });
        return;
      }
      res.json({
        translated,
        skipped: false,
        sourceLang: String(parsed?.sourceLang || "other").trim() || "other",
        model: config.model
      });
      return;
    }

    const langLabels: Record<string, string> = {
      en: "English",
      es: "Spanish",
      ar: "Arabic",
      fr: "French",
      de: "German",
      pt: "Portuguese",
      ru: "Russian",
      ja: "Japanese",
      ko: "Korean"
    };
    const requestedLang = body.targetLang.trim().toLowerCase();
    if (dedicated) {
      const detectedContextLang = body.contextHint ? detectLightweightLang(body.contextHint) : "";
      const resolvedTarget = requestedLang === "auto"
        ? (detectedContextLang && detectedContextLang !== "zh-CN" && detectedContextLang !== "other" ? detectedContextLang : "en")
        : (requestedLang || "en");
      const translated = await callDedicatedTranslationModel(config, body.text, {
        sourceLang: "auto",
        targetLang: resolvedTarget
      });
      res.json({
        translated,
        targetLang: resolvedTarget,
        model: config.model
      });
      return;
    }
    const targetDescription = requestedLang === "auto"
      ? (body.contextHint
          ? `the same language as this customer's recent message (default to English if unsure): "${body.contextHint.slice(0, 240)}"`
          : "natural B2B English")
      : (langLabels[requestedLang] || body.targetLang.trim() || "English");

    const prompt = [
      `You are an experienced export sales specialist writing on WhatsApp.`,
      `Translate and polish the message below into ${targetDescription}.`,
      `Keep it polite, concise, clear, and natural for WhatsApp chat. Return ONLY the translated text without quotes or explanation.`,
      "",
      body.text
    ].join("\n");
    const raw = await callAiModel(config, prompt, 8000);
    const translated = raw.trim().replace(/^```[\w]*\n?|\n?```$/g, "").replace(/^["'“]|["'”]$/g, "").trim();
    if (!translated) {
      res.status(502).json({ message: "AI 未返回有效译文，请稍后重试" });
      return;
    }
    res.json({
      translated,
      targetLang: requestedLang || "en",
      model: config.model
    });
  }));

  // 删除一条对话记录
  app.delete("/api/whatsapp/messages/:id", requireAuth, asyncRoute(async (req, res) => {
    const store = getStore();
    const message = store.whatsappMessages.find((m) => m.id === req.params.id);
    if (!message) {
      res.status(404).json({ message: "消息不存在" });
      return;
    }
    const entity = findWhatsAppEntity(req.user!, message.entityType || "customer", message.customerId);
    if (!entity) {
      res.status(403).json({ message: "无权访问该消息" });
      return;
    }
    store.whatsappMessages = store.whatsappMessages.filter((m) => m.id !== message.id);
    await store.persist();
    res.json({ ok: true, id: message.id });
  }));

  // 获取可用的绑定模式
  app.get("/api/whatsapp/binding-modes", requireAuth, (req, res) => {
    const modes = {
      webScan: { available: webScanEnabled, name: "测试扫码", risk: "仅限非生产测试" },
      twilioApi: { available: twilioManager.isInitialized(), name: "WhatsApp Business API", risk: "官方通道" },
      manual: { available: true, name: "人工同步", risk: "不调用外部接口" }
    };
    res.json({ modes });
  });

  // 开始 Web 扫码绑定流程
  app.post("/api/whatsapp/binding/web-scan/start", requireAuth, asyncRoute(async (req, res) => {
    if (!webScanEnabled) {
      res.status(403).json({ message: "测试扫码通道未启用" });
      return;
    }
    const schema = z.object({
      customerId: z.string()
    });
    const body = schema.parse(req.body);
    const customer = findWhatsAppCustomer(req.user!, body.customerId);
    if (!customer) {
      res.status(404).json({ message: "客户不存在或无权访问" });
      return;
    }
    if (!canManageWhatsAppBinding(req.user!, customer)) {
      res.status(403).json({ message: "只有客户负责人可以修改 WhatsApp 绑定" });
      return;
    }

    try {
      // 创建新的 WhatsApp Web 客户端
      const clientId = await whatsappWebManager.createClient(req.user!.id);

      // 存储绑定信息（状态为 qr-pending）
      const store = getStore();
      let binding = store.whatsappBindings.find((b) => b.customerId === customer.id);

      if (!binding) {
        binding = {
          id: `wab_${Date.now()}`,
          customerId: customer.id,
          phoneNumber: "",
          waProfileName: "",
          lastMessageAt: "",
          unreadCount: 0,
          createdAt: new Date().toISOString(),
          bindingMode: "web-scan",
          userId: req.user!.id,
          sessionData: clientId,
          connectionStatus: "qr-pending",
          lastConnectedAt: ""
        };
        store.whatsappBindings.push(binding);
      } else {
        binding.bindingMode = "web-scan";
        binding.userId = req.user!.id;
        binding.sessionData = clientId;
        binding.connectionStatus = "qr-pending";
      }

      await store.persist();

      whatsappWebManager.onMessage(clientId, async (message) => {
        const currentStore = getStore();
        if (currentStore.whatsappMessages.some((item) => item.waMessageId === message.waMessageId)) return;
        const currentBinding = currentStore.whatsappBindings.find((item) =>
          item.customerId === customer.id && item.sessionData === clientId
        );
        if (!currentBinding) return;
        message.customerId = customer.id;
        message.contentTranslated = await translateToChinese(req.user!, message.content);
        currentStore.whatsappMessages.push(message);
        currentBinding.lastMessageAt = message.createdAt;
        currentBinding.unreadCount = (currentBinding.unreadCount || 0) + 1;
        await currentStore.persist();
      });

      res.json({ clientId, bindingId: binding.id, status: "qr-pending" });
    } catch (error: any) {
      res.status(500).json({ message: "启动扫码失败: " + error.message });
    }
  }));

  // 获取二维码（通过 SSE 推送）
  app.get("/api/whatsapp/binding/web-scan/qr/:clientId", requireAuth, (req, res) => {
    const { clientId } = req.params;
    const binding = getStore().whatsappBindings.find((item) =>
      item.sessionData === clientId && item.userId === req.user!.id
    );
    if (!binding) {
      res.status(404).json({ message: "扫码会话不存在或无权访问" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const unsubscribe = whatsappWebManager.onQR(clientId, async (qr) => {
      const qrDataUrl = await QRCode.toDataURL(qr, { width: 220, margin: 1 });
      res.write(`data: ${JSON.stringify({ qrDataUrl })}\n\n`);
    });

    // 30秒超时
    const timer = setTimeout(() => {
      res.write(`data: ${JSON.stringify({ timeout: true })}\n\n`);
      res.end();
    }, 30000);

    req.on("close", () => {
      clearTimeout(timer);
      unsubscribe();
      res.end();
    });
  });

  // 检查 Web 扫码状态
  app.get("/api/whatsapp/binding/web-scan/status/:clientId", requireAuth, (req, res) => {
    const { clientId } = req.params;
    const binding = getStore().whatsappBindings.find((item) =>
      item.sessionData === clientId && item.userId === req.user!.id
    );
    if (!binding) {
      res.status(404).json({ message: "扫码会话不存在或无权访问" });
      return;
    }
    const status = whatsappWebManager.getClientStatus(clientId);
    if (binding.connectionStatus !== status) {
      binding.connectionStatus = status;
      if (status === "connected") binding.lastConnectedAt = new Date().toISOString();
      void getStore().persist();
    }
    res.json({ status });
  });

  // 断开 Web 扫码连接
  app.post("/api/whatsapp/binding/web-scan/disconnect", requireAuth, asyncRoute(async (req, res) => {
    const schema = z.object({
      customerId: z.string()
    });
    const body = schema.parse(req.body);
    const customer = findWhatsAppCustomer(req.user!, body.customerId);
    if (!customer) {
      res.status(404).json({ message: "客户不存在或无权访问" });
      return;
    }
    if (!canManageWhatsAppBinding(req.user!, customer)) {
      res.status(403).json({ message: "只有客户负责人可以断开 WhatsApp 绑定" });
      return;
    }

    const store = getStore();
    const binding = store.whatsappBindings.find((b) => b.customerId === customer.id);

    if (binding && binding.sessionData) {
      await whatsappWebManager.disconnectClient(binding.sessionData);
      binding.connectionStatus = "disconnected";
      await store.persist();
    }

    res.json({ ok: true });
  }));

  // 开始 Twilio API 绑定
  app.post("/api/whatsapp/binding/twilio/start", requireAuth, asyncRoute(async (req, res) => {
    if (!twilioManager.isInitialized()) {
      res.status(400).json({ message: "Twilio 未配置，请联系管理员" });
      return;
    }

    const schema = z.object({
      customerId: z.string(),
      phoneNumber: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "请输入包含国家码的客户号码"),
      twilioPhoneNumber: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "请输入包含国家码的企业发信号码")
    });
    const body = schema.parse(req.body);
    const customer = findWhatsAppCustomer(req.user!, body.customerId);
    if (!customer) {
      res.status(404).json({ message: "客户不存在或无权访问" });
      return;
    }
    if (!canManageWhatsAppBinding(req.user!, customer)) {
      res.status(403).json({ message: "只有客户负责人可以修改 WhatsApp 绑定" });
      return;
    }

    const store = getStore();
    let binding = store.whatsappBindings.find((b) => b.customerId === customer.id);

    if (!binding) {
      binding = {
        id: `wab_${Date.now()}`,
        customerId: customer.id,
        phoneNumber: body.phoneNumber,
        waProfileName: "",
        lastMessageAt: "",
        unreadCount: 0,
        createdAt: new Date().toISOString(),
        bindingMode: "twilio-api",
        twilioPhoneNumber: body.twilioPhoneNumber,
        userId: req.user!.id,
        connectionStatus: "connected",
        lastConnectedAt: new Date().toISOString()
      };
      store.whatsappBindings.push(binding);
    } else {
      binding.bindingMode = "twilio-api";
      binding.phoneNumber = body.phoneNumber;
      binding.twilioPhoneNumber = body.twilioPhoneNumber;
      binding.userId = req.user!.id;
      binding.connectionStatus = "connected";
      binding.lastConnectedAt = new Date().toISOString();
    }

    await store.persist();
    res.json({ binding: publicWhatsAppBinding(binding) });
  }));

  /**
   * 预演：这批会话同步后会「写成客户跟进」还是「新建线索」。
   *
   * 插件侧边栏的勾选列表靠它给每行打标签 —— 只读：不写库、不发站内信、不调模型、不留对接日志。
   * 判据与下面的 run 共用同一份号码索引，避免「预演说客户、实际写线索」。
   */
  const followupSyncLeadsOf = (user: SessionUser) => {
    const store = getStore();
    return store.leads
      .filter((lead) => !lead.deletedAt && !lead.convertedCustomerId && lead.ownerId === user.id)
      .map((lead) => ({
        id: lead.id,
        company: lead.company,
        phone: lead.phone || "",
        whatsapp: lead.whatsapp
          || store.whatsappBindings.find((binding) => bindingMatchesEntity(binding, "lead", lead.id))?.phoneNumber
          || "",
        country: lead.country || "",
        stage: lead.stage,
        status: lead.status
      }));
  };

  app.post("/api/whatsapp/followup-sync/preview", requireAuth, asyncRoute(async (req, res) => {
    const payload = followupPreviewPayloadSchema.parse(req.body);
    const store = getStore();
    const items = previewWhatsappFollowupSync(req.user!, payload, {
      customersOf: (user) => ownedCustomersFor(user, "mine").map((customer) => ({
        id: customer.id,
        company: customer.company,
        whatsapp: customer.whatsapp || "",
        whatsappPhone: customer.whatsapp || store.whatsappBindings.find((binding) => bindingMatchesEntity(binding, "customer", customer.id))?.phoneNumber || ""
      })),
      leadsOf: followupSyncLeadsOf
    });
    res.json({ runDate: payload.runDate, items });
  }));

  app.post("/api/whatsapp/followup-sync", requireAuth, asyncRoute(async (req, res) => {
    const started = Date.now();
    let payload: import("../whatsapp-followup-sync.js").FollowupSyncPayload;
    try {
      payload = followupSyncPayloadSchema.parse(req.body);
    } catch (error) {
      void ensureWhatsappExchangeEndpoint(req.user!.teamId, req.user!.id).then((endpoint) => {
        if (!endpoint) return;
        logWhatsappExchange({
          teamId: req.user!.teamId,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          direction: "inbound",
          topic: "whatsapp.followup-sync",
          method: req.method,
          url: req.originalUrl.split("?")[0] || "/api/whatsapp/followup-sync",
          requestHeadersJson: JSON.stringify(redactWhatsappBodies(req.headers as Record<string, unknown>)).slice(0, 200_000),
          requestBody: whatsappLogBody(req.body),
          status: "failed",
          httpStatus: 400,
          responseHeadersJson: "{}",
          responseBody: JSON.stringify({ message: error instanceof Error ? error.message : "报文校验失败" }),
          durationMs: Date.now() - started,
          errorMessage: error instanceof Error ? error.message.slice(0, 1000) : "报文校验失败",
          leadId: "",
          sourceIp: req.ip || req.socket?.remoteAddress || ""
        });
      }).catch(() => {});
      throw error;
    }
    const store = getStore();
    const result = await runWhatsappFollowupSync(req.user!, payload, {
      customersOf: (user) => ownedCustomersFor(user, "mine").map((customer) => ({
        id: customer.id,
        whatsapp: customer.whatsapp || "",
        whatsappPhone: customer.whatsapp || store.whatsappBindings.find((binding) => bindingMatchesEntity(binding, "customer", customer.id))?.phoneNumber || ""
      })),
      leadsOf: followupSyncLeadsOf,
      aiConfig: (user) => getAiConfig(user),
      createLead: (user, input) => createLeadFromSource(user, input as Parameters<typeof createLeadFromSource>[1])
    });
    res.json(result);
    // 同步完成后落对接中心日志（fire-and-forget）：方向=接收、来源 IP=插件所在机器。
    void ensureWhatsappExchangeEndpoint(req.user!.teamId, req.user!.id).then((endpoint) => {
      if (!endpoint) return;
      const failed = result.failures.length > 0;
      logWhatsappExchange({
        teamId: req.user!.teamId,
        endpointId: endpoint.id,
        endpointName: endpoint.name,
        direction: "inbound",
        topic: "whatsapp.followup-sync",
        method: req.method,
        url: req.originalUrl.split("?")[0] || "/api/whatsapp/followup-sync",
        requestHeadersJson: JSON.stringify(redactWhatsappBodies(req.headers as Record<string, unknown>)).slice(0, 200_000),
        requestBody: whatsappLogBody(payload),
        // partial（部分会话失败）不算整条失败——仍是「已接收」，失败原因进 errorMessage。
        status: "received",
        httpStatus: 200,
        responseHeadersJson: "{}",
        responseBody: whatsappLogBody(result),
        durationMs: Date.now() - started,
        errorMessage: failed ? result.failures.slice(0, 5).join("；").slice(0, 1000) : "",
        leadId: "",
        sourceIp: req.ip || req.socket?.remoteAddress || ""
      });
    }).catch(() => {});
  }));

  /**
   * 「跟进/旅程上点图标看对话原文」的供给端。原文不落 CRM 库（老铁律）——
   * 它一直在插件的会话库里，这里只是带着 owner 身份去插件按 activityId 取当天那份。
   * 插件挂了/没配置时回 502，前端图标点了会看到明确的错误提示而不是静默。
   */
  app.get("/api/whatsapp/followup-transcript/:activityId", requireAuth, asyncRoute(async (req, res) => {
    const pluginBase = whatsappPluginBaseUrl();
    const activityId = encodeURIComponent(String(req.params.activityId || ""));
    const started = Date.now();
    const sourceIp = req.ip || req.socket?.remoteAddress || "";
    const upstreamUrl = `${pluginBase}/api/v1/automation/followup-sync/transcript/activity/${activityId}`;
    try {
      const upstream = await fetch(upstreamUrl, {
        headers: { authorization: `Bearer ${signToken(req.user!)}` },
        signal: AbortSignal.timeout(8_000)
      });
      const body = await upstream.json().catch(() => ({}));
      // 前端 api() 的错误展示只认 `message` 字段，这里统一带上。
      if (!upstream.ok) {
        res.status(upstream.status).json({ ...body, message: body.message || body.error || "对话记录读取失败" });
        // 出站失败同样留痕（响应体是错误信息，不含原文）。
        void ensureWhatsappExchangeEndpoint(req.user!.teamId, req.user!.id).then((endpoint) => {
          if (!endpoint) return;
          logWhatsappExchange({
            teamId: req.user!.teamId,
            endpointId: endpoint.id,
            endpointName: endpoint.name,
            direction: "outbound",
            topic: "whatsapp.transcript",
            method: "GET",
            url: upstreamUrl,
            requestHeadersJson: JSON.stringify({ authorization: "Bearer ***", "x-trigger-source-ip": sourceIp }),
            requestBody: "",
            status: "failed",
            httpStatus: upstream.status,
            responseHeadersJson: "{}",
            responseBody: whatsappLogBody(body),
            durationMs: Date.now() - started,
            errorMessage: String(body.error || body.message || "对话记录读取失败").slice(0, 1000),
            leadId: "",
            sourceIp
          });
        }).catch(() => {});
        return;
      }
      res.json(body);
      // 出站成功留痕：响应正文里的消息原文同样替换成占位（原文不落库，要看走「查看对话」）。
      void ensureWhatsappExchangeEndpoint(req.user!.teamId, req.user!.id).then((endpoint) => {
        if (!endpoint) return;
        logWhatsappExchange({
          teamId: req.user!.teamId,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          direction: "outbound",
          topic: "whatsapp.transcript",
          method: "GET",
          url: upstreamUrl,
          requestHeadersJson: JSON.stringify({ authorization: "Bearer ***", "x-trigger-source-ip": sourceIp }),
          requestBody: "",
          status: "ok",
          httpStatus: upstream.status,
          responseHeadersJson: "{}",
          responseBody: whatsappLogBody(body),
          durationMs: Date.now() - started,
          errorMessage: "",
          leadId: "",
          sourceIp
        });
      }).catch(() => {});
    } catch (error) {
      const message = `WhatsApp 插件服务不可达（${error instanceof Error ? error.message : "未知错误"}）`;
      void ensureWhatsappExchangeEndpoint(req.user!.teamId, req.user!.id).then((endpoint) => {
        if (!endpoint) return;
        logWhatsappExchange({
          teamId: req.user!.teamId,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          direction: "outbound",
          topic: "whatsapp.transcript",
          method: "GET",
          url: upstreamUrl,
          requestHeadersJson: JSON.stringify({ authorization: "Bearer ***", "x-trigger-source-ip": sourceIp }),
          requestBody: "",
          status: "failed",
          httpStatus: null,
          responseHeadersJson: "{}",
          responseBody: "",
          durationMs: Date.now() - started,
          errorMessage: message.slice(0, 1000),
          leadId: "",
          sourceIp
        });
      }).catch(() => {});
      res.status(502).json({ error: message, code: "PLUGIN_UNREACHABLE" });
    }
  }));

  // Twilio Webhook 接收消息
  app.post("/api/whatsapp/webhook/twilio", asyncRoute(async (req, res) => {
    const signature = String(req.headers["x-twilio-signature"] || "");
    const url = twilioWebhookUrl || `${req.protocol}://${req.get("host")}${req.originalUrl}`;

    if (!signature || !twilioManager.validateWebhook(signature, url, req.body)) {
      res.status(403).json({ message: "Invalid signature" });
      return;
    }

    const { From, To, Body, MessageSid } = z.object({
      From: z.string().min(5).max(40),
      To: z.string().min(5).max(40),
      Body: z.string().max(4000).default(""),
      MessageSid: z.string().min(8).max(80)
    }).parse(req.body);

    // 去掉 whatsapp: 前缀
    const fromNumber = From.replace("whatsapp:", "");
    const toNumber = To.replace("whatsapp:", "");

    const store = getStore();
    if (store.whatsappMessages.some((message) => message.waMessageId === MessageSid)) {
      res.type("text/xml");
      res.send("<Response></Response>");
      return;
    }

    // 目标通道和客户号码必须同时匹配，避免共享通道时串客户。
    const binding = store.whatsappBindings.find((b) =>
      b.bindingMode === "twilio-api"
      && b.twilioPhoneNumber === toNumber
      && b.phoneNumber === fromNumber
    );

    if (binding) {
      const message = {
        id: `wam_${Date.now()}`,
        customerId: binding.customerId,
        direction: "inbound" as const,
        content: Body,
        contentTranslated: "",
        mediaUrl: "",
        status: "received",
        waMessageId: MessageSid,
        createdAt: new Date().toISOString()
      };

      store.whatsappMessages.push(message);
      binding.lastMessageAt = message.createdAt;
      binding.unreadCount = (binding.unreadCount || 0) + 1;

      await store.persist();
    }

    // Twilio 需要 TwiML 响应
    res.type("text/xml");
    res.send("<Response></Response>");
  }));

  app.get("/api/wecom/messages", requireAuth, (req, res) => {
    const { wecomMessages } = getStore();
    const scoped = wecomMessages.filter((message) => canSeeOwner(req.user!, message.ownerId, message.teamId));
    res.json({ messages: scoped });
  });

  app.post("/api/wecom/messages/:id/archive", requireAuth, asyncRoute(async (req, res) => {
    const store = getStore();
    const message = store.wecomMessages.find((item) => item.id === req.params.id);
    if (!message || !canSeeOwner(req.user!, message.ownerId, message.teamId)) {
      res.status(404).json({ message: "企微摘要不存在" });
      return;
    }
    message.status = "archived";
    await store.persist();
    res.json({ message });
  }));
}
