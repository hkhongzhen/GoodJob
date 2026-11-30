/**
 * 发信前邮箱验证：状态徽标、单个/批量验证、AI 配置页的验证策略配置。
 * 后端见 backend/src/email-verifier.ts；结果按「团队 + 邮箱」缓存。
 */
import { badge, escapeHtml, qs, qsa, setFieldValue } from "./shared";
import { api, setButtonPending, toast } from "./ui";

export type EmailVerificationStatus =
  | "DELIVERABLE" | "DOMAIN_VALID" | "INVALID" | "CATCH_ALL" | "DISPOSABLE" | "ROLE" | "UNKNOWN";

export interface EmailVerificationResult {
  email: string;
  status: EmailVerificationStatus;
  provider: string;
  isRole: boolean;
  isCatchAll: boolean;
  isDisposable: boolean;
  reason: string;
  checkedAt: string;
}

const STATUS_META: Record<EmailVerificationStatus, { label: string; tone: string }> = {
  DELIVERABLE: { label: "已验证有效", tone: "green" },
  DOMAIN_VALID: { label: "域名有效", tone: "green" },
  INVALID: { label: "邮箱无效", tone: "red" },
  CATCH_ALL: { label: "全收域名", tone: "amber" },
  DISPOSABLE: { label: "一次性邮箱", tone: "red" },
  ROLE: { label: "角色邮箱", tone: "amber" },
  UNKNOWN: { label: "无法确认", tone: "amber" }
};

export function emailVerificationBadge(result?: EmailVerificationResult | null) {
  if (!result) return badge("未验证", "gray");
  const meta = STATUS_META[result.status] || STATUS_META.UNKNOWN;
  const role = result.isRole && result.status !== "ROLE" ? " · 角色" : "";
  return `<span title="${escapeHtml(result.reason)}">${badge(`${meta.label}${role}`, meta.tone)}</span>`;
}

export async function lookupEmailVerifications(emails: string[]) {
  const unique = [...new Set(emails.map((item) => item.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
  if (!unique.length) return new Map<string, EmailVerificationResult>();
  const { results } = await api<{ results: EmailVerificationResult[] }>("/api/email-verifications/lookup", {
    method: "POST",
    body: JSON.stringify({ emails: unique })
  });
  return new Map(results.map((item) => [item.email, item]));
}

/** 验证并 toast 汇总；超过 50 个按批切分 */
export async function verifyEmails(emails: string[], force = false) {
  const unique = [...new Set(emails.map((item) => item.trim().toLowerCase()).filter(Boolean))];
  const results: EmailVerificationResult[] = [];
  const errors: Array<{ email: string; message: string }> = [];
  for (let index = 0; index < unique.length; index += 50) {
    const chunk = await api<{ results: EmailVerificationResult[]; errors: Array<{ email: string; message: string }> }>(
      "/api/email-verifications/verify",
      { method: "POST", body: JSON.stringify({ emails: unique.slice(index, index + 50), force }) }
    );
    results.push(...chunk.results);
    errors.push(...chunk.errors);
  }
  return { results, errors };
}

export function summarizeVerification(results: EmailVerificationResult[], errors: Array<{ email: string; message: string }>) {
  const bad = results.filter((item) => item.status === "INVALID" || item.status === "DISPOSABLE").length;
  const risky = results.filter((item) => ["CATCH_ALL", "UNKNOWN", "ROLE"].includes(item.status)).length;
  const good = results.length - bad - risky;
  return `已验证 ${results.length} 个：有效 ${good}，无效/一次性 ${bad}，风险 ${risky}${errors.length ? `，失败 ${errors.length}（${errors[0].message}）` : ""}`;
}

/** 单个邮箱验证按钮 + 徽标：点击验证，完成后原位刷新徽标 */
export function emailVerifyControlHtml(email: string) {
  return `<span class="email-verify-control" data-email-verify-box="${escapeHtml(email.toLowerCase())}"><span data-email-verify-badge>${badge("未验证", "gray")}</span> <button class="btn" type="button" data-email-verify-button>验证</button></span>`;
}

export async function bindEmailVerifyControls(root: HTMLElement) {
  const boxes = Array.from(root.querySelectorAll<HTMLElement>("[data-email-verify-box]"));
  if (!boxes.length) return;
  const emails = boxes.map((box) => box.dataset.emailVerifyBox || "");
  try {
    const known = await lookupEmailVerifications(emails);
    boxes.forEach((box) => {
      const slot = box.querySelector<HTMLElement>("[data-email-verify-badge]");
      if (slot) slot.innerHTML = emailVerificationBadge(known.get(box.dataset.emailVerifyBox || ""));
    });
  } catch { /* 状态读取失败按未验证展示 */ }
  boxes.forEach((box) => {
    const button = box.querySelector<HTMLButtonElement>("[data-email-verify-button]");
    button?.addEventListener("click", async () => {
      const email = box.dataset.emailVerifyBox || "";
      setButtonPending(button, true, "验证", "验证中");
      try {
        const { results, errors } = await verifyEmails([email], true);
        const slot = box.querySelector<HTMLElement>("[data-email-verify-badge]");
        if (slot && results[0]) slot.innerHTML = emailVerificationBadge(results[0]);
        if (errors.length) toast(errors[0].message, "error");
        else if (results[0]) toast(`${email}：${results[0].reason}`, ["INVALID", "DISPOSABLE"].includes(results[0].status) ? "error" : "success");
      } catch (error) {
        toast(error instanceof Error ? error.message : "邮箱验证失败", "error");
      } finally {
        setButtonPending(button, false, "验证", "验证中");
      }
    });
  });
}

// ── 邮箱设置 → 邮箱验证 ───────────────────────────────────────────────────
type EmailVerifyProvider = "none" | "truelist" | "zerobounce" | "neverbounce" | "reoon" | "clearout" | "hunter";
type ActiveEmailVerifyProvider = Exclude<EmailVerifyProvider, "none">;

interface VerificationKeyView {
  id: string;
  provider: ActiveEmailVerifyProvider;
  suffix: string;
  addedAt: string;
  usedCount: number;
  lastUsedAt?: string;
  lastStatus: "idle" | "ok" | "quota_exceeded" | "rate_limited" | "error";
  lastError?: string;
  cooldownUntil?: string;
  inCooldown: boolean;
}

interface VerificationConfigView {
  enabled: boolean;
  provider: EmailVerifyProvider;
  apiKeyConfigured: boolean;
  staleDays: number;
  blockStatuses: EmailVerificationStatus[];
  requireVerified: boolean;
  keys?: VerificationKeyView[];
  keysByProvider?: Record<ActiveEmailVerifyProvider, VerificationKeyView[]>;
}

const PROVIDER_LABELS: Record<ActiveEmailVerifyProvider, string> = {
  truelist: "Truelist.io",
  clearout: "Clearout.io",
  hunter: "Hunter.io",
  zerobounce: "ZeroBounce",
  neverbounce: "NeverBounce",
  reoon: "Reoon"
};

const PROVIDER_DOCS: Record<ActiveEmailVerifyProvider, { url: string; hint: string }> = {
  truelist: {
    url: "https://truelist.io/docs/api",
    hint: "Truelist.io 实时验证（POST /api/v1/verify_inline，Bearer Key 认证）；支持添加多个 Key，配额耗尽或限流时自动切换下一个。"
  },
  clearout: {
    url: "https://docs.clearout.io/",
    hint: "Clearout.io 实时邮箱验证；支持添加多个 Key，按添加顺序轮询。"
  },
  hunter: {
    url: "https://hunter.io/api-documentation/v2#email-verifier",
    hint: "Hunter.io Email Verifier；支持添加多个 Key，达到月度额度或限流时自动切换。"
  },
  zerobounce: {
    url: "https://www.zerobounce.net/docs/email-validation-api-quickstart/",
    hint: "ZeroBounce 单条实时验证；支持添加多个 Key，按顺序自动切换。"
  },
  neverbounce: {
    url: "https://developers.neverbounce.com/",
    hint: "NeverBounce Single Check API；支持添加多个 Key，按顺序自动切换。"
  },
  reoon: {
    url: "https://www.reoon.com/articles/api-documentation-of-reoon-email-verifier/",
    hint: "Reoon Power 模式实时邮箱验证（单条可达 1 分钟）；支持添加多个 Key 自动切换。"
  }
};

const BLOCKABLE: EmailVerificationStatus[] = ["INVALID", "DISPOSABLE", "CATCH_ALL", "UNKNOWN", "ROLE"];

let latestVerificationConfig: VerificationConfigView | null = null;
let canManageVerification = false;
let verificationControlsBound = false;

function selectedVerificationProvider(): EmailVerifyProvider {
  const val = qs<HTMLSelectElement>("#emailVerifyProvider")?.value || "none";
  return (["none", "truelist", "clearout", "hunter", "zerobounce", "neverbounce", "reoon"].includes(val)
    ? val
    : "none") as EmailVerifyProvider;
}

function keysForProvider(config: VerificationConfigView | null, provider: EmailVerifyProvider): VerificationKeyView[] {
  if (!config || provider === "none") return [];
  if (config.keysByProvider && Array.isArray(config.keysByProvider[provider])) {
    return config.keysByProvider[provider];
  }
  if (config.provider === provider && Array.isArray(config.keys)) return config.keys;
  return [];
}

function formatKeyTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function keyStatusBadgeHtml(key: VerificationKeyView): string {
  const errTip = key.lastError ? ` title="${escapeHtml(key.lastError)}"` : "";
  if (key.lastStatus === "quota_exceeded") {
    const until = key.inCooldown && key.cooldownUntil ? `（冷却至 ${formatKeyTime(key.cooldownUntil)}）` : "";
    return `<span${errTip}>${badge(`配额已满 · 自动切换${until}`, "amber")}</span>`;
  }
  if (key.lastStatus === "rate_limited") {
    const until = key.inCooldown && key.cooldownUntil ? `（冷却至 ${formatKeyTime(key.cooldownUntil)}）` : "";
    return `<span${errTip}>${badge(`触发限流 · 自动切换${until}`, "amber")}</span>`;
  }
  if (key.lastStatus === "error") {
    return `<span${errTip}>${badge("调用异常", "red")}</span>`;
  }
  if (key.lastStatus === "ok") {
    return badge("正常", "green");
  }
  return badge("待使用", "gray");
}

function renderVerificationKeyList(provider: EmailVerifyProvider) {
  const box = qs<HTMLElement>("#emailVerifyKeyList");
  const hint = qs<HTMLElement>("#emailVerifyProviderHint");
  const keyInput = qs<HTMLInputElement>("#emailVerifyApiKey");
  const addButton = qs<HTMLButtonElement>("#emailVerifyAddKeyButton");

  if (hint) {
    if (provider === "none") {
      hint.textContent = "预筛只能挡明显无效的地址，查不出邮箱是否真实存在；接入 Truelist / Clearout / Hunter / ZeroBounce 等第三方后才能确认，按次计费。";
    } else {
      const info = PROVIDER_DOCS[provider];
      hint.innerHTML = `${escapeHtml(info.hint)} <a href="${escapeHtml(info.url)}" target="_blank" rel="noreferrer">查看 API 文档 ↗</a>`;
    }
  }

  const keys = keysForProvider(latestVerificationConfig, provider);
  if (keyInput) {
    keyInput.disabled = !canManageVerification || provider === "none";
    keyInput.placeholder = provider === "none"
      ? "请先选择第三方验证服务"
      : keys.length
        ? `新增 ${PROVIDER_LABELS[provider]} API Key（将排在第 ${keys.length + 1} 位）`
        : `粘贴 ${PROVIDER_LABELS[provider]} 的 API Key`;
  }
  if (addButton) {
    addButton.disabled = !canManageVerification || provider === "none";
  }

  if (!box) return;
  if (provider === "none") {
    box.innerHTML = `<div class="ev-key-empty">当前为「仅免费预筛」模式；如需启用第三方实时验证，请在上方选择服务并添加 API Key。</div>`;
    return;
  }
  if (!keys.length) {
    box.innerHTML = `<div class="ev-key-empty">尚未添加 ${escapeHtml(PROVIDER_LABELS[provider])} 的 API Key。请在上方输入并点击「添加 Key」，支持添加多个 Key 按顺序自动切换。</div>`;
    return;
  }
  box.innerHTML = keys.map((key, index) => {
    const mask = key.suffix ? `••••${escapeHtml(key.suffix)}` : "已加密保存";
    const usageText = `已用 ${key.usedCount} 次${key.lastUsedAt ? ` · 最近 ${formatKeyTime(key.lastUsedAt)}` : ""}`;
    const needsReset = key.inCooldown || key.lastStatus === "quota_exceeded" || key.lastStatus === "rate_limited" || key.lastStatus === "error";
    return `
      <div class="ev-key-item" data-ev-key-id="${escapeHtml(key.id)}">
        <div class="ev-key-main">
          <span class="ev-key-order">#${index + 1}</span>
          <span class="ev-key-mask">${mask}</span>
          ${keyStatusBadgeHtml(key)}
          <span class="ev-key-meta">${escapeHtml(usageText)}</span>
        </div>
        ${canManageVerification ? `
          <div class="ev-key-actions">
            ${needsReset ? `<button class="btn tiny" type="button" data-ev-key-reset="${escapeHtml(key.id)}">恢复使用</button>` : ""}
            <button class="btn tiny" type="button" data-ev-key-remove="${escapeHtml(key.id)}">移除</button>
          </div>` : ""}
      </div>`;
  }).join("");
}

function renderVerificationStatus(config: VerificationConfigView) {
  const status = qs<HTMLElement>("#emailVerifyStatus");
  if (!status) return;
  const activeKeys = keysForProvider(config, config.provider);
  const readyCount = activeKeys.filter((item) => !item.inCooldown).length;
  const totalUsed = activeKeys.reduce((sum, item) => sum + (item.usedCount || 0), 0);
  if (!config.enabled) {
    status.innerHTML = badge("已关闭", "gray");
    return;
  }
  if (config.provider !== "none" && activeKeys.length > 0) {
    const label = PROVIDER_LABELS[config.provider] || config.provider;
    const poolSummary = `${activeKeys.length} 个 Key（可用 ${readyCount} 个 · 累计已用 ${totalUsed} 次）`;
    status.innerHTML = `${badge(`预筛 + ${label}`, readyCount > 0 ? "green" : "amber")} <small>${escapeHtml(poolSummary)}</small>`;
    return;
  }
  status.innerHTML = badge("仅免费预筛（语法 / MX / 一次性）", "amber");
}

function renderVerificationConfig(config: VerificationConfigView) {
  latestVerificationConfig = config;
  const enabled = qs<HTMLInputElement>("#emailVerifyEnabled");
  if (enabled) enabled.checked = config.enabled;
  const require = qs<HTMLInputElement>("#emailVerifyRequire");
  if (require) require.checked = config.requireVerified;
  setFieldValue("#emailVerifyProvider", config.provider);
  setFieldValue("#emailVerifyStaleDays", String(config.staleDays));
  setFieldValue("#emailVerifyApiKey", "");
  BLOCKABLE.forEach((status) => {
    const box = qs<HTMLInputElement>(`[data-email-verify-block="${status}"]`);
    if (box) box.checked = config.blockStatuses.includes(status);
  });
  renderVerificationKeyList(config.provider);
  renderVerificationStatus(config);
}

async function addVerificationApiKey(button?: HTMLButtonElement | null) {
  const provider = selectedVerificationProvider();
  if (provider === "none") {
    toast("请先选择第三方验证服务", "error");
    return;
  }
  const input = qs<HTMLInputElement>("#emailVerifyApiKey");
  const apiKey = input?.value.trim() || "";
  if (!apiKey) {
    toast("请先粘贴 API Key", "error");
    input?.focus();
    return;
  }
  setButtonPending(button ?? null, true, "添加 Key", "添加中");
  try {
    const { config } = await api<{ config: VerificationConfigView }>("/api/email-delivery/verification/keys", {
      method: "POST",
      body: JSON.stringify({ provider, apiKey })
    });
    if (input) input.value = "";
    latestVerificationConfig = config;
    // 保留用户在下拉框中选中的服务视图（若后端仍是其他服务，用户可点击保存切换生效）
    renderVerificationKeyList(provider);
    renderVerificationStatus(config);
    toast(
      config.provider === provider
        ? `已添加 ${PROVIDER_LABELS[provider]} Key，已按顺序加入轮询池`
        : `已添加 ${PROVIDER_LABELS[provider]} Key（点击右上角「保存」即可切换为当前生效服务）`,
      "success"
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : "添加 API Key 失败", "error");
  } finally {
    setButtonPending(button ?? null, false, "添加 Key", "添加中");
  }
}

function bindVerificationPanelEvents() {
  if (verificationControlsBound) return;
  verificationControlsBound = true;
  const providerSelect = qs<HTMLSelectElement>("#emailVerifyProvider");
  providerSelect?.addEventListener("change", () => {
    renderVerificationKeyList(selectedVerificationProvider());
  });
  const addButton = qs<HTMLButtonElement>("#emailVerifyAddKeyButton");
  addButton?.addEventListener("click", () => void addVerificationApiKey(addButton));
  const keyInput = qs<HTMLInputElement>("#emailVerifyApiKey");
  keyInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void addVerificationApiKey(addButton);
    }
  });
  const keyList = qs<HTMLElement>("#emailVerifyKeyList");
  keyList?.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null;
    const removeBtn = target?.closest<HTMLButtonElement>("[data-ev-key-remove]");
    if (removeBtn) {
      const keyId = removeBtn.dataset.evKeyRemove || "";
      if (!keyId) return;
      const provider = selectedVerificationProvider();
      setButtonPending(removeBtn, true, "移除", "移除中");
      try {
        const { config } = await api<{ config: VerificationConfigView }>(
          `/api/email-delivery/verification/keys/${encodeURIComponent(keyId)}`,
          { method: "DELETE" }
        );
        latestVerificationConfig = config;
        renderVerificationKeyList(provider);
        renderVerificationStatus(config);
        toast("已移除该 API Key", "success");
      } catch (error) {
        toast(error instanceof Error ? error.message : "移除 API Key 失败", "error");
        setButtonPending(removeBtn, false, "移除", "移除中");
      }
      return;
    }
    const resetBtn = target?.closest<HTMLButtonElement>("[data-ev-key-reset]");
    if (resetBtn) {
      const keyId = resetBtn.dataset.evKeyReset || "";
      if (!keyId) return;
      const provider = selectedVerificationProvider();
      setButtonPending(resetBtn, true, "恢复使用", "恢复中");
      try {
        const { config } = await api<{ config: VerificationConfigView }>(
          `/api/email-delivery/verification/keys/${encodeURIComponent(keyId)}/reset`,
          { method: "POST" }
        );
        latestVerificationConfig = config;
        renderVerificationKeyList(provider);
        renderVerificationStatus(config);
        toast("已解除该 Key 的冷却/异常状态，恢复参与轮询", "success");
      } catch (error) {
        toast(error instanceof Error ? error.message : "恢复失败", "error");
        setButtonPending(resetBtn, false, "恢复使用", "恢复中");
      }
    }
  });
}

export async function loadEmailVerificationConfig(canManage: boolean) {
  canManageVerification = canManage;
  bindVerificationPanelEvents();
  const panel = qs<HTMLElement>('[data-ai-settings-panel="verification"]');
  const status = qs<HTMLElement>("#emailVerifyStatus");
  if (!panel || !status) return;
  const controls = qsa<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button", panel);
  controls.forEach((control) => { control.disabled = true; });
  try {
    const config = (await api<{ config: VerificationConfigView }>("/api/email-delivery/verification")).config;
    if (canManage) controls.forEach((control) => { control.disabled = false; });
    renderVerificationConfig(config);
  } catch (error) {
    status.innerHTML = `${badge("读取失败", "amber")} <small>${escapeHtml(error instanceof Error ? error.message : "未知错误")}</small>`;
  }
}

export async function saveEmailVerificationConfig(button?: HTMLButtonElement | null) {
  const staleDays = Math.round(Number(qs<HTMLInputElement>("#emailVerifyStaleDays")?.value || 30));
  if (!(staleDays >= 1 && staleDays <= 365)) { toast("验证有效期需在 1–365 天之间", "error"); return; }
  const provider = selectedVerificationProvider();
  const apiKey = qs<HTMLInputElement>("#emailVerifyApiKey")?.value.trim() || "";
  if (apiKey && provider === "none") {
    toast("请先选择第三方验证服务", "error");
    return;
  }
  const blockStatuses = BLOCKABLE.filter((status) => qs<HTMLInputElement>(`[data-email-verify-block="${status}"]`)?.checked);
  setButtonPending(button ?? null, true, "保存", "保存中");
  try {
    const { config } = await api<{ config: VerificationConfigView }>("/api/email-delivery/verification", {
      method: "PUT",
      body: JSON.stringify({
        enabled: qs<HTMLInputElement>("#emailVerifyEnabled")?.checked ?? true,
        provider,
        ...(apiKey ? { apiKey } : {}),
        staleDays,
        blockStatuses,
        requireVerified: qs<HTMLInputElement>("#emailVerifyRequire")?.checked ?? false
      })
    });
    renderVerificationConfig(config);
    toast("邮箱验证设置已保存，立即生效", "success");
  } catch (error) {
    toast(error instanceof Error ? error.message : "保存邮箱验证设置失败", "error");
  } finally {
    setButtonPending(button ?? null, false, "保存", "保存中");
  }
}

const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** 从搜客候选里收集所有可能的收件邮箱（与后端资格灯同一批来源） */
export function candidateEmails(item: {
  contactInfo?: string; contact?: string; lastDevelopmentEmailTo?: string;
  extractedContacts?: Array<{ emails?: string[] }>;
  emailEligibility?: { recipient?: string };
}) {
  const text = [
    item.emailEligibility?.recipient, item.lastDevelopmentEmailTo, item.contactInfo, item.contact,
    ...(item.extractedContacts || []).flatMap((contact) => contact.emails || [])
  ].filter(Boolean).join(" ");
  return [...new Set((text.match(EMAIL_IN_TEXT) || []).map((email) => email.toLowerCase()))];
}

// ── 开发信工作区「收件邮箱」旁的验证按钮与状态 ──────────────────────────────
let mailToVerifyBound = false;
let mailToVerifyTimer: number | undefined;
let mailToVerifySeq = 0;

function mailToEmail() {
  return (qs<HTMLInputElement>("#prospectMailTo")?.value || "").trim().toLowerCase();
}

/** 按输入框当前邮箱查缓存并显示状态；已验证过直接展示，未验证显示"未验证" */
export async function refreshMailToVerify() {
  const box = qs<HTMLElement>("#prospectMailVerifyStatus");
  const input = qs<HTMLInputElement>("#prospectMailTo");
  if (!box || !input) return;
  if (!mailToVerifyBound) {
    mailToVerifyBound = true;
    input.addEventListener("input", () => {
      window.clearTimeout(mailToVerifyTimer);
      mailToVerifyTimer = window.setTimeout(() => void refreshMailToVerify(), 400);
    });
    const button = qs<HTMLButtonElement>("#prospectMailVerifyButton");
    button?.addEventListener("click", async () => {
      const email = mailToEmail();
      if (!email) { toast("请先填写收件邮箱", "error"); return; }
      setButtonPending(button, true, "验证", "验证中");
      try {
        const { results, errors } = await verifyEmails([email], true);
        if (errors.length) toast(errors[0].message, "error");
        else if (results[0]) toast(`${email}：${results[0].reason}`, ["INVALID", "DISPOSABLE"].includes(results[0].status) ? "error" : "success");
        await refreshMailToVerify();
      } catch (error) {
        toast(error instanceof Error ? error.message : "邮箱验证失败", "error");
      } finally {
        setButtonPending(button, false, "验证", "验证中");
      }
    });
  }
  const email = mailToEmail();
  if (!email) { box.innerHTML = ""; return; }
  const seq = ++mailToVerifySeq;
  try {
    const known = await lookupEmailVerifications([email]);
    if (seq !== mailToVerifySeq) return;
    const record = known.get(email);
    box.innerHTML = `${emailVerificationBadge(record)}${record ? ` <small>${escapeHtml(record.reason)}</small>` : ""}`;
  } catch {
    if (seq === mailToVerifySeq) box.innerHTML = "";
  }
}
