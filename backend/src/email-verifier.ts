import { randomUUID } from "node:crypto";
import { resolve4, resolve6, resolveMx } from "node:dns/promises";
import type { Pool } from "mysql2/promise";
import { setAppSetting } from "./app-settings.js";
import { decryptMailCredential, encryptMailCredential } from "./credential-security.js";

// ---------------------------------------------------------------------------
// 发信前邮箱验证（移植自 Arlo 的 Verify emails）
// 两级：免费预筛（语法 / MX / 一次性域名 / 角色前缀）+ 可选第三方 API（Truelist / ZeroBounce / NeverBounce / Reoon / Clearout / Hunter）。
// 支持每个第三方服务配置多个 API Key，按添加顺序使用，配额耗尽或触发限流时自动切换下一个 Key。
// 结果按「团队 + 邮箱」存放，候选 / 线索 / 客户共用；独立小表 + 模块级仓库，不进 persistAll。
// ---------------------------------------------------------------------------

export type EmailVerificationStatus =
  | "DELIVERABLE"
  | "DOMAIN_VALID"
  | "INVALID"
  | "CATCH_ALL"
  | "DISPOSABLE"
  | "ROLE"
  | "UNKNOWN";

export const EMAIL_VERIFICATION_STATUSES: EmailVerificationStatus[] = [
  "DELIVERABLE", "DOMAIN_VALID", "INVALID", "CATCH_ALL", "DISPOSABLE", "ROLE", "UNKNOWN"
];

export type EmailVerificationProvider =
  | "none"
  | "truelist"
  | "zerobounce"
  | "neverbounce"
  | "reoon"
  | "clearout"
  | "hunter";

export type ActiveEmailVerificationProvider = Exclude<EmailVerificationProvider, "none">;

export const ACTIVE_EMAIL_VERIFICATION_PROVIDERS: ActiveEmailVerificationProvider[] = [
  "truelist", "clearout", "hunter", "zerobounce", "neverbounce", "reoon"
];

export const EMAIL_VERIFICATION_PROVIDERS: EmailVerificationProvider[] = [
  "none", ...ACTIVE_EMAIL_VERIFICATION_PROVIDERS
];

export type EmailVerifierKeyStatus = "idle" | "ok" | "quota_exceeded" | "rate_limited" | "error";

export interface EmailVerifierKeyEntry {
  id: string;
  provider: ActiveEmailVerificationProvider;
  apiKey: string;
  suffix: string;
  addedAt: string;
  usedCount: number;
  lastUsedAt?: string;
  lastStatus: EmailVerifierKeyStatus;
  lastError?: string;
  cooldownUntil?: string;
}

export interface EmailVerifierKeyView {
  id: string;
  provider: ActiveEmailVerificationProvider;
  suffix: string;
  addedAt: string;
  usedCount: number;
  lastUsedAt?: string;
  lastStatus: EmailVerifierKeyStatus;
  lastError?: string;
  cooldownUntil?: string;
  inCooldown: boolean;
}

export interface EmailVerificationRecord {
  id: string;
  teamId: string;
  email: string;
  status: EmailVerificationStatus;
  provider: string;
  isRole: boolean;
  isCatchAll: boolean;
  isDisposable: boolean;
  reason: string;
  checkedAt: string;
  staleAfter: string;
}

export const EMAIL_VERIFICATION_POLICY_KEY = "email_verification_policy";
const MAX_KEYS_PER_PROVIDER = 10;
const QUOTA_COOLDOWN_MS = 6 * 3_600_000;
const RATE_LIMIT_COOLDOWN_MS = 10 * 60_000;
const AUTH_ERROR_COOLDOWN_MS = 3_600_000;

export interface EmailVerificationPolicy {
  enabled: boolean;
  provider: EmailVerificationProvider;
  apiKey: string;
  keyPool: EmailVerifierKeyEntry[];
  staleDays: number;
  blockStatuses: EmailVerificationStatus[];
  requireVerified: boolean;
}

export const DEFAULT_EMAIL_VERIFICATION_POLICY: EmailVerificationPolicy = {
  enabled: true,
  provider: "none",
  apiKey: "",
  keyPool: [],
  staleDays: 30,
  blockStatuses: ["INVALID", "DISPOSABLE"],
  requireVerified: false
};

const SECRET_CONTEXT = { id: "email-verification", teamId: "global", kind: "verifier" } as const;
const ROLE_RE = /^(info|sales|support|contact|admin|office|hello|help|team|billing|accounts|noreply|no-reply)$/i;
const EMAIL_RE = /^[A-Z0-9._%+-]+@[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)*\.[A-Z]{2,}$/i;
const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "10minutemail.com", "10minutemail.net",
  "tempmail.com", "temp-mail.org", "temp-mail.io", "throwawaymail.com", "yopmail.com", "yopmail.net",
  "trashmail.com", "getnada.com", "sharklasers.com", "maildrop.cc", "dispostable.com", "fakeinbox.com",
  "mailnesia.com", "mintemail.com", "moakt.com", "emailondeck.com", "tempinbox.com", "burnermail.io"
]);
const API_TIMEOUT_MS = 25_000;
const REOON_TIMEOUT_MS = 90_000;
const TRUELIST_TIMEOUT_MS = 90_000;

// ── 策略（app_settings 存 JSON，apiKey 与 keyPool 内密钥全部加密落库） ──────
let policyRuntime: Partial<EmailVerificationPolicy> | null = null;

function isActiveProvider(value: unknown): value is ActiveEmailVerificationProvider {
  return ACTIVE_EMAIL_VERIFICATION_PROVIDERS.includes(String(value) as ActiveEmailVerificationProvider);
}

function keySuffix(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed.length >= 8 ? trimmed.slice(-4) : "";
}

function normalizeKeyStatus(value: unknown): EmailVerifierKeyStatus {
  return value === "ok" || value === "quota_exceeded" || value === "rate_limited" || value === "error"
    ? value
    : "idle";
}

function normalizeKeyEntry(raw: Partial<EmailVerifierKeyEntry> | null | undefined): EmailVerifierKeyEntry | null {
  if (!raw || !isActiveProvider(raw.provider)) return null;
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (!apiKey) return null;
  const usedCount = Math.max(0, Math.floor(Number(raw.usedCount) || 0));
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : randomUUID(),
    provider: raw.provider,
    apiKey,
    suffix: typeof raw.suffix === "string" && raw.suffix.trim() ? raw.suffix.trim().slice(-6) : keySuffix(apiKey),
    addedAt: typeof raw.addedAt === "string" && raw.addedAt.trim() ? raw.addedAt : new Date().toISOString(),
    usedCount,
    lastUsedAt: typeof raw.lastUsedAt === "string" && raw.lastUsedAt.trim() ? raw.lastUsedAt : undefined,
    lastStatus: normalizeKeyStatus(raw.lastStatus),
    lastError: typeof raw.lastError === "string" && raw.lastError.trim() ? raw.lastError.slice(0, 300) : undefined,
    cooldownUntil: typeof raw.cooldownUntil === "string" && raw.cooldownUntil.trim() ? raw.cooldownUntil : undefined
  };
}

function normalizePolicy(raw: Partial<EmailVerificationPolicy> | null): EmailVerificationPolicy {
  const base = DEFAULT_EMAIL_VERIFICATION_POLICY;
  if (!raw) return { ...base, keyPool: [], blockStatuses: [...base.blockStatuses] };
  const staleDays = Math.floor(Number(raw.staleDays));
  const provider = EMAIL_VERIFICATION_PROVIDERS.includes(String(raw.provider) as EmailVerificationProvider)
    ? raw.provider as EmailVerificationProvider
    : base.provider;
  const blockStatuses = Array.isArray(raw.blockStatuses)
    ? raw.blockStatuses.filter((item): item is EmailVerificationStatus => EMAIL_VERIFICATION_STATUSES.includes(item))
    : base.blockStatuses;
  const keyPool: EmailVerifierKeyEntry[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.keyPool)) {
    for (const item of raw.keyPool) {
      const normalized = normalizeKeyEntry(item);
      if (!normalized) continue;
      const dedupeKey = `${normalized.provider}|${normalized.apiKey}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      keyPool.push(normalized);
    }
  }
  // 兼容旧版单 Key 配置：若历史上保存了 apiKey 且尚未进入 keyPool，自动迁移保留
  const legacyKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (legacyKey && provider !== "none" && !seen.has(`${provider}|${legacyKey}`)) {
    seen.add(`${provider}|${legacyKey}`);
    keyPool.unshift({
      id: `legacy-${provider}`,
      provider,
      apiKey: legacyKey,
      suffix: keySuffix(legacyKey),
      addedAt: new Date().toISOString(),
      usedCount: 0,
      lastStatus: "idle"
    });
  }
  const activeKey = provider === "none"
    ? ""
    : keyPool.find((entry) => entry.provider === provider)?.apiKey || "";
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : base.enabled,
    provider,
    apiKey: activeKey,
    keyPool,
    staleDays: Number.isFinite(staleDays) && staleDays > 0 ? Math.min(staleDays, 365) : base.staleDays,
    blockStatuses,
    requireVerified: typeof raw.requireVerified === "boolean" ? raw.requireVerified : base.requireVerified
  };
}

/** 启动时 / 保存后调用：传 app_settings 里的 JSON（apiKey 为密文）；空串或坏数据回落默认值 */
export function setEmailVerificationPolicyRuntime(raw: string) {
  if (!raw.trim()) { policyRuntime = null; return; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") { policyRuntime = null; return; }
    let apiKey = "";
    try { apiKey = decryptMailCredential(SECRET_CONTEXT, String(parsed.apiKey || "")); } catch { apiKey = ""; }
    const keyPool: EmailVerifierKeyEntry[] = [];
    if (Array.isArray(parsed.keyPool)) {
      for (const item of parsed.keyPool) {
        if (!item || typeof item !== "object") continue;
        let decrypted = "";
        try { decrypted = decryptMailCredential(SECRET_CONTEXT, String(item.apiKey || "")); } catch { decrypted = ""; }
        const normalized = normalizeKeyEntry({ ...item, apiKey: decrypted });
        if (normalized) keyPool.push(normalized);
      }
    }
    policyRuntime = { ...parsed, apiKey, keyPool };
  } catch {
    policyRuntime = null;
  }
}

export function emailVerificationPolicy(): EmailVerificationPolicy {
  return normalizePolicy(policyRuntime);
}

function serializeNormalizedPolicy(policy: EmailVerificationPolicy): string {
  const firstActive = policy.provider === "none"
    ? ""
    : policy.keyPool.find((entry) => entry.provider === policy.provider)?.apiKey || "";
  return JSON.stringify({
    enabled: policy.enabled,
    provider: policy.provider,
    apiKey: encryptMailCredential(SECRET_CONTEXT, firstActive),
    keyPool: policy.keyPool.map((entry) => ({
      ...entry,
      apiKey: encryptMailCredential(SECRET_CONTEXT, entry.apiKey)
    })),
    staleDays: policy.staleDays,
    blockStatuses: policy.blockStatuses,
    requireVerified: policy.requireVerified
  });
}

function persistRuntimePolicySilently(policy: EmailVerificationPolicy) {
  policyRuntime = policy;
  const serialized = serializeNormalizedPolicy(policy);
  void setAppSetting(EMAIL_VERIFICATION_POLICY_KEY, serialized).catch(() => undefined);
}

/** 序列化为可落库的 JSON（所有 Key 加密）；apiKey 传入非空串时自动追加到对应服务的 Key 池 */
export function serializeEmailVerificationPolicy(
  input: Omit<EmailVerificationPolicy, "apiKey" | "keyPool"> & { apiKey?: string; keyPool?: EmailVerifierKeyEntry[] }
) {
  const current = emailVerificationPolicy();
  const nextPool = input.keyPool
    ? input.keyPool.map((item) => ({ ...item }))
    : current.keyPool.map((item) => ({ ...item }));
  const incomingKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (incomingKey && input.provider !== "none") {
    const exists = nextPool.some((entry) => entry.provider === input.provider && entry.apiKey === incomingKey);
    if (!exists) {
      const providerCount = nextPool.filter((entry) => entry.provider === input.provider).length;
      if (providerCount >= MAX_KEYS_PER_PROVIDER) {
        throw new Error(`每个验证服务最多配置 ${MAX_KEYS_PER_PROVIDER} 个 API Key`);
      }
      nextPool.push({
        id: randomUUID(),
        provider: input.provider,
        apiKey: incomingKey,
        suffix: keySuffix(incomingKey),
        addedAt: new Date().toISOString(),
        usedCount: 0,
        lastStatus: "idle"
      });
    }
  }
  const normalized = normalizePolicy({
    ...input,
    apiKey: "",
    keyPool: nextPool
  });
  return serializeNormalizedPolicy(normalized);
}

/** 向指定第三方验证服务追加一个 API Key，返回可落库的加密 JSON */
export function addEmailVerifierKey(provider: ActiveEmailVerificationProvider, rawApiKey: string): string {
  const trimmed = rawApiKey.trim();
  if (!trimmed) throw new Error("请填写 API Key");
  if (trimmed.length > 300) throw new Error("API Key 长度不能超过 300 个字符");
  const current = emailVerificationPolicy();
  const providerKeys = current.keyPool.filter((entry) => entry.provider === provider);
  if (providerKeys.some((entry) => entry.apiKey === trimmed)) {
    throw new Error("该 API Key 已添加，无需重复添加");
  }
  if (providerKeys.length >= MAX_KEYS_PER_PROVIDER) {
    throw new Error(`每个验证服务最多配置 ${MAX_KEYS_PER_PROVIDER} 个 API Key`);
  }
  const nextPool: EmailVerifierKeyEntry[] = [
    ...current.keyPool.map((entry) => ({ ...entry })),
    {
      id: randomUUID(),
      provider,
      apiKey: trimmed,
      suffix: keySuffix(trimmed),
      addedAt: new Date().toISOString(),
      usedCount: 0,
      lastStatus: "idle"
    }
  ];
  const nextProvider = current.provider === "none" ? provider : current.provider;
  return serializeNormalizedPolicy(normalizePolicy({
    ...current,
    provider: nextProvider,
    apiKey: "",
    keyPool: nextPool
  }));
}

/** 按 ID 移除一个 API Key，返回可落库的加密 JSON */
export function removeEmailVerifierKey(keyId: string): string {
  const current = emailVerificationPolicy();
  const nextPool = current.keyPool.filter((entry) => entry.id !== keyId);
  if (nextPool.length === current.keyPool.length) {
    throw new Error("未找到要移除的 API Key");
  }
  return serializeNormalizedPolicy(normalizePolicy({
    ...current,
    apiKey: "",
    keyPool: nextPool
  }));
}

/** 清除某个 API Key 的冷却/异常状态，使其恢复参与轮询，返回可落库的加密 JSON */
export function resetEmailVerifierKey(keyId: string): string {
  const current = emailVerificationPolicy();
  let found = false;
  const nextPool = current.keyPool.map((entry) => {
    if (entry.id !== keyId) return { ...entry };
    found = true;
    return {
      ...entry,
      lastStatus: "idle" as EmailVerifierKeyStatus,
      lastError: undefined,
      cooldownUntil: undefined
    };
  });
  if (!found) throw new Error("未找到要重置的 API Key");
  return serializeNormalizedPolicy(normalizePolicy({
    ...current,
    apiKey: "",
    keyPool: nextPool
  }));
}

/** 返回给前端的视图：永不包含明文 Key */
export function emailVerificationPolicyView() {
  const policy = emailVerificationPolicy();
  const now = Date.now();
  const toView = (entry: EmailVerifierKeyEntry): EmailVerifierKeyView => ({
    id: entry.id,
    provider: entry.provider,
    suffix: entry.suffix,
    addedAt: entry.addedAt,
    usedCount: entry.usedCount,
    lastUsedAt: entry.lastUsedAt,
    lastStatus: entry.lastStatus,
    lastError: entry.lastError,
    cooldownUntil: entry.cooldownUntil,
    inCooldown: Boolean(entry.cooldownUntil && Date.parse(entry.cooldownUntil) > now)
  });
  const keysByProvider: Record<ActiveEmailVerificationProvider, EmailVerifierKeyView[]> = {
    truelist: [],
    clearout: [],
    hunter: [],
    zerobounce: [],
    neverbounce: [],
    reoon: []
  };
  for (const entry of policy.keyPool) {
    keysByProvider[entry.provider]?.push(toView(entry));
  }
  const activeKeys = policy.provider === "none" ? [] : keysByProvider[policy.provider] || [];
  return {
    enabled: policy.enabled,
    provider: policy.provider,
    staleDays: policy.staleDays,
    blockStatuses: policy.blockStatuses,
    requireVerified: policy.requireVerified,
    apiKeyConfigured: activeKeys.length > 0,
    keys: activeKeys,
    keysByProvider
  };
}

// ── 结果仓库：内存缓存（同步读）+ 可选 MySQL 写穿 ─────────────────────────
const cache = new Map<string, EmailVerificationRecord>();
let poolRef: Pool | null = null;

const cacheKey = (teamId: string, email: string) => `${teamId}|${email.trim().toLowerCase()}`;

export function ensureEmailVerificationSchema(pool: Pool) {
  return pool.query(`CREATE TABLE IF NOT EXISTS email_verifications (
    id VARCHAR(64) PRIMARY KEY,
    team_id VARCHAR(64) NOT NULL,
    email VARCHAR(255) NOT NULL,
    status VARCHAR(20) NOT NULL,
    provider VARCHAR(30) NOT NULL,
    is_role TINYINT(1) NOT NULL DEFAULT 0,
    is_catch_all TINYINT(1) NOT NULL DEFAULT 0,
    is_disposable TINYINT(1) NOT NULL DEFAULT 0,
    reason VARCHAR(500) DEFAULT '',
    checked_at DATETIME(3) NOT NULL,
    stale_after DATETIME(3) NOT NULL,
    UNIQUE KEY uniq_email_verification(team_id,email)
  )`);
}

export async function setEmailVerificationPool(pool: Pool | null) {
  poolRef = pool;
  cache.clear();
  if (!pool) return;
  const [rows] = await pool.query("SELECT * FROM email_verifications");
  const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
  for (const row of rows as Record<string, any>[]) {
    cache.set(cacheKey(row.team_id, row.email), {
      id: row.id,
      teamId: row.team_id,
      email: row.email,
      status: row.status,
      provider: row.provider,
      isRole: Boolean(row.is_role),
      isCatchAll: Boolean(row.is_catch_all),
      isDisposable: Boolean(row.is_disposable),
      reason: row.reason || "",
      checkedAt: iso(row.checked_at),
      staleAfter: iso(row.stale_after)
    });
  }
}

async function saveRecord(record: EmailVerificationRecord) {
  cache.set(cacheKey(record.teamId, record.email), record);
  if (!poolRef) return;
  await poolRef.query(
    `INSERT INTO email_verifications (id,team_id,email,status,provider,is_role,is_catch_all,is_disposable,reason,checked_at,stale_after)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE status=VALUES(status),provider=VALUES(provider),is_role=VALUES(is_role),
       is_catch_all=VALUES(is_catch_all),is_disposable=VALUES(is_disposable),reason=VALUES(reason),
       checked_at=VALUES(checked_at),stale_after=VALUES(stale_after)`,
    [
      record.id, record.teamId, record.email, record.status, record.provider,
      record.isRole ? 1 : 0, record.isCatchAll ? 1 : 0, record.isDisposable ? 1 : 0, record.reason,
      new Date(record.checkedAt), new Date(record.staleAfter)
    ]
  );
}

/** 同步读取缓存：用于资格灯等不能 await 的场景；过期记录视为不存在 */
export function getEmailVerification(teamId: string, email: string, now = Date.now()) {
  const record = cache.get(cacheKey(teamId, email));
  return record && new Date(record.staleAfter).getTime() > now ? record : undefined;
}

export function resetEmailVerificationForTest() {
  cache.clear();
  policyRuntime = null;
  poolRef = null;
  fetchImpl = fetch;
  dnsImpl = defaultDns;
}

// ── 预筛（免费） ──────────────────────────────────────────────────────────
export interface DnsLookup {
  mx(domain: string): Promise<Array<{ exchange: string }>>;
  hasAddress(domain: string): Promise<boolean>;
}

const defaultDns: DnsLookup = {
  mx: (domain) => resolveMx(domain),
  async hasAddress(domain) {
    const results = await Promise.allSettled([resolve4(domain), resolve6(domain)]);
    return results.some((item) => item.status === "fulfilled" && item.value.length > 0);
  }
};
let dnsImpl: DnsLookup = defaultDns;
let fetchImpl: typeof fetch = fetch;

export function setEmailVerifierDepsForTest(deps: { dns?: DnsLookup; fetch?: typeof fetch }) {
  if (deps.dns) dnsImpl = deps.dns;
  if (deps.fetch) fetchImpl = deps.fetch;
}

const NO_RECORD_CODES = new Set(["ENOTFOUND", "ENODATA", "ENOENT"]);
const errorCode = (error: unknown) => String((error as { code?: unknown })?.code || "");

export interface PrecheckResult {
  status: EmailVerificationStatus;
  isRole: boolean;
  isDisposable: boolean;
  reason: string;
}

export async function precheckEmail(rawEmail: string): Promise<PrecheckResult> {
  const email = rawEmail.trim().toLowerCase();
  const [local = "", domain = ""] = email.split("@");
  const isRole = ROLE_RE.test(local);
  if (!EMAIL_RE.test(email) || email.length > 254 || local.length > 64) {
    return { status: "INVALID", isRole, isDisposable: false, reason: "邮箱格式不正确" };
  }
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return { status: "DISPOSABLE", isRole, isDisposable: true, reason: "一次性邮箱域名" };
  }
  try {
    const records = await dnsImpl.mx(domain);
    const usable = records.filter((item) => item.exchange && item.exchange !== ".");
    if (usable.length) return { status: "DOMAIN_VALID", isRole, isDisposable: false, reason: "域名可收信（MX 存在），邮箱本身未确认" };
    if (records.length) return { status: "INVALID", isRole, isDisposable: false, reason: "域名声明不接收邮件（Null MX）" };
  } catch (error) {
    if (!NO_RECORD_CODES.has(errorCode(error))) {
      return { status: "UNKNOWN", isRole, isDisposable: false, reason: `DNS 查询失败（${errorCode(error) || "未知错误"}），请稍后重试` };
    }
  }
  try {
    if (await dnsImpl.hasAddress(domain)) {
      return { status: "DOMAIN_VALID", isRole, isDisposable: false, reason: "域名无 MX 记录，但有 A/AAAA 记录，可能可收信" };
    }
  } catch {
    return { status: "UNKNOWN", isRole, isDisposable: false, reason: "DNS 查询失败，请稍后重试" };
  }
  return { status: "INVALID", isRole, isDisposable: false, reason: "域名没有 MX 或 A 记录，无法收信" };
}

// ── 第三方 API ────────────────────────────────────────────────────────────
interface ApiOutcome {
  status: EmailVerificationStatus;
  isRole: boolean;
  isCatchAll: boolean;
  isDisposable: boolean;
  reason: string;
}

type VerifierFailureKind = "quota_exceeded" | "rate_limited" | "auth_error" | "timeout" | "other";

class VerifierApiError extends Error {
  statusCode: number;
  failureKind: VerifierFailureKind;

  constructor(message: string, statusCode = 0, failureKind?: VerifierFailureKind) {
    super(message);
    this.name = "VerifierApiError";
    this.statusCode = statusCode;
    this.failureKind = failureKind || classifyVerifierError(statusCode, message);
  }
}

export function classifyVerifierError(statusCode: number, message: string): VerifierFailureKind {
  const text = String(message || "");
  if (
    statusCode === 402
    || /quota|credit|balance|insufficient|exhaust|depleted|out of credit|limit reached|monthly limit|daily limit|plan limit|no credits/i.test(text)
  ) {
    return "quota_exceeded";
  }
  if (
    statusCode === 429
    || /rate.?limit|too many request|throttl|frequency|per second|per minute|slow down/i.test(text)
  ) {
    return "rate_limited";
  }
  if (
    statusCode === 401
    || statusCode === 403
    || /unauthorized|invalid.*api.?key|invalid.*key|bad key|forbidden|authentication|access denied/i.test(text)
  ) {
    return "auth_error";
  }
  return "other";
}

async function getJson(url: string, timeoutMs = API_TIMEOUT_MS, headers?: Record<string, string>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, ...(headers ? { headers } : {}) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应按错误处理 */ }
    return { res, json, text };
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new VerifierApiError(`验证请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），目标邮局响应过慢，请稍后重试`, 408, "timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 把各家词汇映射为统一状态（沿用 Arlo 的 mapStatus） */
export function mapProviderStatus(raw: string, catchAll: boolean): EmailVerificationStatus {
  const v = (raw || "").toLowerCase();
  if (catchAll || v.includes("catch")) return "CATCH_ALL";
  if (["undeliverable", "invalid", "bad", "rejected", "do_not_mail", "spamtrap", "abuse"].some((x) => v.includes(x))) return "INVALID";
  if (["deliverable", "valid", "ok", "safe"].some((x) => v.includes(x))) return "DELIVERABLE";
  if (v.includes("disposable")) return "DISPOSABLE";
  if (v.includes("role")) return "ROLE";
  return "UNKNOWN";
}

async function callZeroBounce(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json } = await getJson(
    `https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(apiKey)}&email=${encodeURIComponent(email)}`
  );
  if (!res.ok || !json || json.error) {
    throw new VerifierApiError(`ZeroBounce 调用失败：${json?.error || res.status}`, res.status);
  }
  const catchAll = json.status === "catch-all" || json.sub_status === "catch_all";
  const disposable = json.sub_status === "disposable";
  return {
    status: disposable ? "DISPOSABLE" : mapProviderStatus(String(json.status || ""), catchAll),
    isRole: json.sub_status === "role_based" || isRoleLocal,
    isCatchAll: catchAll,
    isDisposable: disposable,
    reason: `ZeroBounce: ${json.status}${json.sub_status ? `/${json.sub_status}` : ""}`
  };
}

async function callNeverBounce(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json } = await getJson(
    `https://api.neverbounce.com/v4/single/check?key=${encodeURIComponent(apiKey)}&email=${encodeURIComponent(email)}`
  );
  if (!res.ok || json?.status !== "success") {
    throw new VerifierApiError(`NeverBounce 调用失败：${json?.message || res.status}`, res.status);
  }
  const result = String(json.result || "");
  return {
    status: mapProviderStatus(result, result === "catchall"),
    isRole: isRoleLocal,
    isCatchAll: result === "catchall",
    isDisposable: result === "disposable",
    reason: `NeverBounce: ${result}`
  };
}

/** Reoon power 模式状态映射：能逐个检查收件箱是否存在（慢，可达 1 分钟） */
export function mapReoonStatus(raw: string): EmailVerificationStatus {
  switch ((raw || "").toLowerCase()) {
    case "safe": return "DELIVERABLE";
    case "invalid": case "disabled": case "spamtrap": return "INVALID";
    case "disposable": return "DISPOSABLE";
    case "catch_all": return "CATCH_ALL";
    case "role_account": return "ROLE";
    default: return "UNKNOWN"; // unknown / inbox_full / 其它
  }
}

async function callReoon(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json } = await getJson(
    `https://emailverifier.reoon.com/api/v1/verify?email=${encodeURIComponent(email)}&key=${encodeURIComponent(apiKey)}&mode=power`,
    REOON_TIMEOUT_MS
  );
  if (!res.ok || !json || json.status === "error" || (!json.status && json.reason)) {
    throw new VerifierApiError(`Reoon 调用失败：${json?.reason || json?.message || res.status}`, res.status);
  }
  const status = mapReoonStatus(String(json.status || ""));
  return {
    status,
    isRole: Boolean(json.is_role_account) || isRoleLocal,
    isCatchAll: Boolean(json.is_catch_all) || status === "CATCH_ALL",
    isDisposable: Boolean(json.is_disposable) || status === "DISPOSABLE",
    reason: `Reoon: ${json.status}${typeof json.overall_score === "number" ? `（评分 ${json.overall_score}）` : ""}`
  };
}

async function postJson(url: string, headers: Record<string, string>, body?: unknown, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const reqHeaders: Record<string, string> = { accept: "application/json", ...headers };
    const init: RequestInit = { method: "POST", headers: reqHeaders, signal: controller.signal };
    if (body !== undefined) {
      reqHeaders["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(url, init);
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应按错误处理 */ }
    return { res, json, text };
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new VerifierApiError(`验证请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），目标邮局响应过慢，请稍后重试`, 408, "timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function callTruelist(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json, text } = await postJson(
    `https://api.truelist.io/api/v1/verify_inline?email=${encodeURIComponent(email)}`,
    { Authorization: `Bearer ${apiKey}` },
    undefined,
    TRUELIST_TIMEOUT_MS
  );
  const item = Array.isArray(json?.emails) ? json.emails[0] : (json?.email_state || json?.status ? json : null);
  if (!res.ok || !item || json?.error) {
    const errMsg = json?.error?.message || json?.error || json?.message || (text && text.length < 160 ? text.trim() : "") || res.status;
    throw new VerifierApiError(`Truelist 调用失败：${errMsg}`, res.status);
  }
  const emailState = String(item.email_state || item.status || "").toLowerCase();
  const subState = String(item.email_sub_state || item.sub_status || "").toLowerCase();
  const disposable = subState.includes("disposable") || Boolean(item.is_disposable);
  const catchAll = emailState === "accept_all"
    || subState.includes("accept_all")
    || subState.includes("catch_all")
    || Boolean(item.is_catch_all);
  const role = subState.includes("role") || Boolean(item.is_role) || isRoleLocal;
  let status: EmailVerificationStatus;
  if (disposable) {
    status = "DISPOSABLE";
  } else if (catchAll) {
    status = "CATCH_ALL";
  } else if (emailState === "unknown" || subState === "failed_greylisted" || subState === "unknown_error") {
    status = "UNKNOWN";
  } else if (
    emailState === "email_invalid"
    || emailState === "invalid"
    || subState === "email_invalid"
    || subState.startsWith("failed_")
  ) {
    status = "INVALID";
  } else if (emailState === "ok" || emailState === "valid" || subState === "email_ok") {
    status = "DELIVERABLE";
  } else if (emailState === "risky") {
    status = role ? "ROLE" : "UNKNOWN";
  } else {
    status = mapProviderStatus(emailState || subState, false);
  }
  return {
    status,
    isRole: role,
    isCatchAll: catchAll,
    isDisposable: disposable,
    reason: `Truelist: ${emailState || status}${subState ? `/${subState}` : ""}`
  };
}

async function callClearout(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json } = await postJson(
    "https://api.clearout.io/v2/email_verify/instant",
    { Authorization: apiKey },
    { email }
  );
  if (!res.ok || !json || json.status === "failed" || json.error) {
    throw new VerifierApiError(`Clearout 调用失败：${json?.error?.message || json?.message || res.status}`, res.status);
  }
  const data = json.data || json;
  const rawStatus = String(data.status || "");
  const catchAll = data.catch_all === "yes" || data.catch_all === true || rawStatus.toLowerCase() === "catch_all";
  const disposable = data.disposable === "yes" || data.disposable === true;
  const role = data.role === "yes" || data.role === true || isRoleLocal;
  const status: EmailVerificationStatus = disposable
    ? "DISPOSABLE"
    : catchAll
      ? "CATCH_ALL"
      : mapProviderStatus(rawStatus, false);
  return {
    status,
    isRole: role,
    isCatchAll: catchAll,
    isDisposable: disposable,
    reason: `Clearout: ${rawStatus || status}${data.safe_to_send ? `（safe_to_send: ${data.safe_to_send}）` : ""}`
  };
}

async function callHunterVerifier(apiKey: string, email: string, isRoleLocal: boolean): Promise<ApiOutcome> {
  const { res, json } = await getJson(
    `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(email)}&api_key=${encodeURIComponent(apiKey)}`
  );
  if (!res.ok || !json || json.errors?.length) {
    const errMsg = json?.errors?.[0]?.details || json?.errors?.[0]?.id || res.status;
    throw new VerifierApiError(`Hunter Verifier 调用失败：${errMsg}`, res.status);
  }
  const data = json.data || {};
  const rawStatus = String(data.status || data.result || "");
  const catchAll = Boolean(data.accept_all) || rawStatus.toLowerCase() === "accept_all";
  const disposable = Boolean(data.disposable) || rawStatus.toLowerCase() === "disposable";
  const role = Boolean(data.role) || isRoleLocal;
  const status: EmailVerificationStatus = disposable
    ? "DISPOSABLE"
    : catchAll
      ? "CATCH_ALL"
      : mapProviderStatus(rawStatus, false);
  return {
    status,
    isRole: role,
    isCatchAll: catchAll,
    isDisposable: disposable,
    reason: `Hunter: ${rawStatus || status}${typeof data.score === "number" ? `（评分 ${data.score}）` : ""}`
  };
}

async function invokeSingleProvider(
  provider: ActiveEmailVerificationProvider,
  apiKey: string,
  email: string,
  isRoleLocal: boolean
): Promise<ApiOutcome> {
  switch (provider) {
    case "truelist": return callTruelist(apiKey, email, isRoleLocal);
    case "zerobounce": return callZeroBounce(apiKey, email, isRoleLocal);
    case "neverbounce": return callNeverBounce(apiKey, email, isRoleLocal);
    case "reoon": return callReoon(apiKey, email, isRoleLocal);
    case "clearout": return callClearout(apiKey, email, isRoleLocal);
    case "hunter": return callHunterVerifier(apiKey, email, isRoleLocal);
  }
}

function recordKeySuccess(keyId: string) {
  const latest = emailVerificationPolicy();
  const target = latest.keyPool.find((item) => item.id === keyId);
  if (!target) return;
  target.usedCount += 1;
  target.lastUsedAt = new Date().toISOString();
  target.lastStatus = "ok";
  target.lastError = undefined;
  target.cooldownUntil = undefined;
  persistRuntimePolicySilently(latest);
}

function recordKeyFailure(keyId: string, failureKind: VerifierFailureKind, message: string) {
  const latest = emailVerificationPolicy();
  const target = latest.keyPool.find((item) => item.id === keyId);
  if (!target) return;
  const failNow = Date.now();
  target.lastError = message.slice(0, 300);
  if (failureKind === "quota_exceeded") {
    target.lastStatus = "quota_exceeded";
    target.cooldownUntil = new Date(failNow + QUOTA_COOLDOWN_MS).toISOString();
  } else if (failureKind === "rate_limited") {
    target.lastStatus = "rate_limited";
    target.cooldownUntil = new Date(failNow + RATE_LIMIT_COOLDOWN_MS).toISOString();
  } else if (failureKind === "auth_error") {
    target.lastStatus = "error";
    target.cooldownUntil = new Date(failNow + AUTH_ERROR_COOLDOWN_MS).toISOString();
  } else {
    target.lastStatus = "error";
  }
  persistRuntimePolicySilently(latest);
}

/**
 * 按添加顺序轮询当前服务的 Key 池：
 * - 优先使用未在冷却期内的 Key；若全部冷却，再按添加顺序兜底尝试一次
 * - 命中配额耗尽 / 限流 / Key 无效时自动标记冷却并立即切换下一个 Key
 * - 成功后累计该 Key 的使用次数并异步落库
 */
async function callProviderWithKeyPool(
  policy: EmailVerificationPolicy,
  email: string,
  isRoleLocal: boolean
): Promise<ApiOutcome> {
  if (policy.provider === "none") throw new Error("未配置第三方验证服务");
  const provider = policy.provider;
  const providerKeys = policy.keyPool.filter((entry) => entry.provider === provider);
  if (!providerKeys.length) throw new Error("未配置第三方验证 API Key");
  const now = Date.now();
  const ready = providerKeys.filter((entry) => !entry.cooldownUntil || Date.parse(entry.cooldownUntil) <= now);
  const cooled = providerKeys.filter((entry) => entry.cooldownUntil && Date.parse(entry.cooldownUntil) > now);
  const candidates = [...ready, ...cooled];
  let lastError: Error | null = null;

  for (const keyEntry of candidates) {
    try {
      const outcome = await invokeSingleProvider(provider, keyEntry.apiKey, email, isRoleLocal);
      recordKeySuccess(keyEntry.id);
      return outcome;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      lastError = err;
      const failureKind: VerifierFailureKind = error instanceof VerifierApiError
        ? error.failureKind
        : classifyVerifierError(0, err.message);
      if (failureKind === "timeout") {
        // 单封邮箱目标邮局响应超时不是 Key 故障：不污染 Key 状态，也不重复消耗备用 Key
        throw err;
      }
      recordKeyFailure(keyEntry.id, failureKind, err.message);
      continue;
    }
  }

  if (candidates.length > 1 && lastError) {
    throw new Error(`已尝试全部 ${candidates.length} 个 Key 均失败：${lastError.message}`);
  }
  throw lastError || new Error("第三方邮箱验证调用失败");
}

// ── 主流程 ────────────────────────────────────────────────────────────────
/**
 * 验证单个邮箱：命中未过期缓存则直接返回（避免重复计费）；
 * 否则先预筛，明确无效 / 一次性不再花钱调 API；通过且配置了 Key 时再调第三方。
 */
export async function verifyEmail(
  teamId: string,
  rawEmail: string,
  options: { force?: boolean; precheckOnly?: boolean } = {}
): Promise<EmailVerificationRecord> {
  const email = rawEmail.trim().toLowerCase();
  const policy = emailVerificationPolicy();
  const apiConfigured = policy.provider !== "none"
    && policy.keyPool.some((entry) => entry.provider === policy.provider);
  if (!options.force) {
    const cached = getEmailVerification(teamId, email);
    // 自动预筛留下的 precheck 记录不算「已用第三方验证」：手动验证且已配 Key 时要补调 API
    if (cached && (options.precheckOnly || !(cached.provider === "precheck" && apiConfigured))) return cached;
  }
  const pre = await precheckEmail(email);
  let outcome: ApiOutcome = {
    status: pre.status,
    isRole: pre.isRole,
    isCatchAll: false,
    isDisposable: pre.isDisposable,
    reason: pre.reason
  };
  let provider = "precheck";
  if (!options.precheckOnly && pre.status === "DOMAIN_VALID" && apiConfigured) {
    outcome = await callProviderWithKeyPool(policy, email, pre.isRole);
    provider = policy.provider;
  }
  const now = Date.now();
  const record: EmailVerificationRecord = {
    id: cache.get(cacheKey(teamId, email))?.id || randomUUID(),
    teamId,
    email,
    status: outcome.status,
    provider,
    isRole: outcome.isRole,
    isCatchAll: outcome.isCatchAll,
    isDisposable: outcome.isDisposable,
    reason: outcome.reason.slice(0, 500),
    checkedAt: new Date(now).toISOString(),
    // UNKNOWN 多为 DNS 临时故障，缩短有效期以便尽快重试
    staleAfter: new Date(now + (outcome.status === "UNKNOWN" ? 3_600_000 : policy.staleDays * 86_400_000)).toISOString()
  };
  await saveRecord(record);
  return record;
}

export const EMAIL_VERIFICATION_STATUS_LABELS: Record<EmailVerificationStatus, string> = {
  DELIVERABLE: "已验证有效",
  DOMAIN_VALID: "域名有效",
  INVALID: "邮箱无效",
  CATCH_ALL: "全收域名",
  DISPOSABLE: "一次性邮箱",
  ROLE: "角色邮箱",
  UNKNOWN: "无法确认"
};

/** 按策略判断该邮箱当前是否应被拦截；返回 null 表示放行（同步，仅读缓存） */
export function emailVerificationBlockReason(teamId: string, email: string): string | null {
  const policy = emailVerificationPolicy();
  if (!policy.enabled) return null;
  const record = getEmailVerification(teamId, email);
  if (!record) return policy.requireVerified ? "该邮箱尚未验证" : null;
  if (policy.blockStatuses.includes(record.status)) {
    return `${EMAIL_VERIFICATION_STATUS_LABELS[record.status]}（${record.reason}）`;
  }
  return null;
}

/** 发信前守卫：requireVerified 时自动触发一次验证；未启用或无记录且不强制时放行 */
export async function assertEmailVerifiedForSend(teamId: string, email: string) {
  const policy = emailVerificationPolicy();
  if (!policy.enabled) return;
  const known = getEmailVerification(teamId, email);
  const needsApi = known?.provider === "precheck" && policy.provider !== "none" && Boolean(policy.apiKey);
  if (policy.requireVerified && (!known || needsApi)) {
    try {
      await verifyEmail(teamId, email);
    } catch (error) {
      throw new Error(`发信保护：邮箱验证服务暂不可用，无法确认 ${email}（${error instanceof Error ? error.message : "未知错误"}）`);
    }
  }
  const reason = emailVerificationBlockReason(teamId, email);
  if (reason) throw new Error(`发信保护：收件邮箱 ${email} 未通过验证 —— ${reason}`);
}

// ── 自动预筛：搜出候选后默认只做免费预筛（不调第三方 API） ─────────────────
const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const MAX_AUTO_PRECHECK = 100;
const inFlight = new Map<string, Promise<unknown>>();

export function candidateEmailAddresses(item: {
  contactInfo?: string; contact?: string; lastDevelopmentEmailTo?: string;
  extractedContacts?: Array<{ emails?: string[] }>;
}) {
  const text = [
    item.lastDevelopmentEmailTo, item.contactInfo, item.contact,
    ...(item.extractedContacts || []).flatMap((contact) => contact.emails || [])
  ].filter(Boolean).join(" ");
  return [...new Set((text.match(EMAIL_IN_TEXT) || []).map((email) => email.toLowerCase()))];
}

/** 对尚无结果的邮箱做免费预筛；已有未过期结果或正在预筛的跳过。返回的 Promise 不会 reject */
export function autoPrecheckEmails(teamId: string, emails: string[]): Promise<void> {
  if (!emailVerificationPolicy().enabled) return Promise.resolve();
  const todo = [...new Set(emails.map((email) => email.trim().toLowerCase()))]
    .filter((email) => email && !getEmailVerification(teamId, email))
    .slice(0, MAX_AUTO_PRECHECK);
  let cursor = 0;
  const worker = async () => {
    while (cursor < todo.length) {
      const email = todo[cursor++];
      const key = cacheKey(teamId, email);
      let task = inFlight.get(key);
      if (!task) {
        task = verifyEmail(teamId, email, { precheckOnly: true })
          .catch(() => undefined)
          .finally(() => inFlight.delete(key));
        inFlight.set(key, task);
      }
      await task;
    }
  };
  return Promise.all(Array.from({ length: Math.min(8, todo.length) }, worker)).then(() => undefined);
}
