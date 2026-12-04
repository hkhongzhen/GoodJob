const DEFAULT_SETTINGS = {
  crmOrigin: "https://goodjob.360sanit.com",
  pluginToken: "",
  autoTranslate: true,
  sidebarCollapsed: false,
  targetLang: "en"
};

const CACHE_LIMIT = 500;

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return {
    crmOrigin: String(stored.crmOrigin || DEFAULT_SETTINGS.crmOrigin).replace(/\/+$/u, ""),
    pluginToken: String(stored.pluginToken || ""),
    autoTranslate: stored.autoTranslate !== false,
    sidebarCollapsed: Boolean(stored.sidebarCollapsed),
    targetLang: String(stored.targetLang || DEFAULT_SETTINGS.targetLang)
  };
}

async function setSettings(patch) {
  const clean = {};
  if (typeof patch.crmOrigin === "string" && patch.crmOrigin.trim()) {
    clean.crmOrigin = patch.crmOrigin.trim().replace(/\/+$/u, "");
  }
  if (typeof patch.pluginToken === "string") clean.pluginToken = patch.pluginToken;
  if (typeof patch.autoTranslate === "boolean") clean.autoTranslate = patch.autoTranslate;
  if (typeof patch.sidebarCollapsed === "boolean") clean.sidebarCollapsed = patch.sidebarCollapsed;
  if (typeof patch.targetLang === "string" && patch.targetLang.trim()) clean.targetLang = patch.targetLang.trim();
  await chrome.storage.local.set(clean);
  return getSettings();
}

async function getCachedTranslation(key) {
  const { translationCache = {} } = await chrome.storage.local.get("translationCache");
  return translationCache[key] || null;
}

async function setCachedTranslation(key, value) {
  const { translationCache = {}, translationCacheOrder = [] } = await chrome.storage.local.get([
    "translationCache",
    "translationCacheOrder"
  ]);
  const nextCache = { ...translationCache, [key]: value };
  const nextOrder = translationCacheOrder.filter((item) => item !== key);
  nextOrder.push(key);
  while (nextOrder.length > CACHE_LIMIT) {
    const oldest = nextOrder.shift();
    if (oldest) delete nextCache[oldest];
  }
  await chrome.storage.local.set({
    translationCache: nextCache,
    translationCacheOrder: nextOrder
  });
}

async function readCsrfToken(crmOrigin) {
  try {
    const cookie = await chrome.cookies.get({ url: crmOrigin, name: "gj_csrf" });
    return cookie?.value ? decodeURIComponent(cookie.value) : "";
  } catch {
    return "";
  }
}

async function crmFetch(path, options = {}) {
  const settings = await getSettings();
  const method = String(options.method || "GET").toUpperCase();
  const headers = {
    "content-type": "application/json",
    ...(options.headers || {})
  };

  if (settings.pluginToken) {
    headers.authorization = `Bearer ${settings.pluginToken}`;
  } else if (method !== "GET" && method !== "HEAD") {
    const csrf = await readCsrfToken(settings.crmOrigin);
    if (csrf) headers["x-csrf-token"] = csrf;
  }

  const response = await fetch(`${settings.crmOrigin}${path}`, {
    method,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: settings.pluginToken ? "omit" : "include"
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && settings.pluginToken) {
      await chrome.storage.local.set({ pluginToken: "" });
    }
    const err = new Error(data?.message || data?.error || `请求失败 (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function reinjectCrmBridge() {
  void chrome.tabs.query({ url: "https://goodjob.360sanit.com/*" }).then((tabs) => {
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      void chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["crm-bridge.js"]
      }).catch(() => undefined);
    }
  }).catch(() => undefined);
}

chrome.runtime.onInstalled.addListener(reinjectCrmBridge);
chrome.runtime.onStartup.addListener(reinjectCrmBridge);

function isWhatsAppWebTab(tab) {
  const url = String(tab?.url || tab?.pendingUrl || "").toLowerCase();
  return url.startsWith("https://web.whatsapp.com");
}

function tabQueryPhone(tab) {
  try {
    const raw = String(tab?.url || tab?.pendingUrl || "");
    if (!raw) return "";
    const parsed = new URL(raw);
    return (parsed.searchParams.get("phone") || "").replace(/\D/gu, "");
  } catch {
    return "";
  }
}

async function handleOpenWhatsAppChat({ phone, text }, senderTab) {
  const digits = String(phone || "").replace(/\D/gu, "");
  if (!digits || digits.length < 7) {
    return { ok: false, error: "WhatsApp 号码无效" };
  }
  const cleanText = String(text || "");
  const encodedText = cleanText ? `&text=${encodeURIComponent(cleanText)}` : "";
  const directUrl = `https://web.whatsapp.com/send?phone=${digits}${encodedText}`;
  const allTabs = await chrome.tabs.query({});
  const existingTabs = allTabs.filter(isWhatsAppWebTab);

  if (existingTabs.length > 0) {
    const senderWindowId = typeof senderTab?.windowId === "number" ? senderTab.windowId : undefined;
    const sameWindowTabs = senderWindowId !== undefined
      ? existingTabs.filter((item) => item.windowId === senderWindowId)
      : existingTabs;
    const pool = sameWindowTabs.length > 0 ? sameWindowTabs : existingTabs;
    const targetTab = pool.find((item) => item.active) || pool[0];

    if (typeof targetTab.windowId === "number") {
      await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => undefined);
    }
    const alreadySamePhoneNoText = !cleanText && tabQueryPhone(targetTab) === digits;
    if (alreadySamePhoneNoText) {
      await chrome.tabs.update(targetTab.id, { active: true });
      return { ok: true, reusedTabId: targetTab.id, navigated: false };
    }
    await chrome.tabs.update(targetTab.id, { url: directUrl, active: true });
    return { ok: true, reusedTabId: targetTab.id, navigated: true };
  }

  const created = await chrome.tabs.create({ url: directUrl, active: true });
  return { ok: true, createdTabId: created.id };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void (async () => {
    try {
      switch (message?.type) {
        case "GET_SETTINGS": {
          sendResponse({ ok: true, data: await getSettings() });
          return;
        }
        case "SET_SETTINGS": {
          const updated = await setSettings(message.patch || {});
          const tabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*" });
          await Promise.allSettled(
            tabs.map((tab) => chrome.tabs.sendMessage(tab.id, { type: "EXT_SETTINGS_UPDATED", settings: updated }))
          );
          sendResponse({ ok: true, data: updated });
          return;
        }
        case "CRM_AUTH_STATUS": {
          const settings = await getSettings();
          try {
            const data = await crmFetch("/api/auth/me");
            sendResponse({
              ok: true,
              data: {
                authenticated: Boolean(data?.user),
                user: data?.user || null,
                mode: settings.pluginToken ? "plugin_token" : "browser_cookie",
                crmOrigin: settings.crmOrigin
              }
            });
          } catch (err) {
            sendResponse({
              ok: true,
              data: {
                authenticated: false,
                user: null,
                error: err?.message || "未登录",
                crmOrigin: settings.crmOrigin
              }
            });
          }
          return;
        }
        case "CRM_LOGIN": {
          const { email, password } = message.payload || {};
          const data = await crmFetch("/api/auth/login", {
            method: "POST",
            body: { email, password, client: "plugin" }
          });
          if (data.mfaRequired || data.mfaSetupRequired) {
            throw new Error("该账号启用了运维双重验证，请先在 GoodJob 网页端完成登录");
          }
          if (!data.token || !data.user) {
            throw new Error("登录响应缺少插件凭证");
          }
          await chrome.storage.local.set({ pluginToken: data.token });
          sendResponse({ ok: true, data: { user: data.user } });
          return;
        }
        case "CRM_LOGOUT": {
          await chrome.storage.local.set({ pluginToken: "" });
          sendResponse({ ok: true });
          return;
        }
        case "CRM_CONTEXT": {
          const { phone = "", crmContactId = "", name = "" } = message.payload || {};
          const qs = new URLSearchParams({
            phone: String(phone || ""),
            ...(crmContactId ? { crmContactId: String(crmContactId) } : {}),
            ...(name ? { name: String(name) } : {})
          });
          const data = await crmFetch(`/api/whatsapp/crm-context?${qs.toString()}`);
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_TRANSLATE": {
          const payload = message.payload || {};
          const text = String(payload.text || "").trim();
          const direction = payload.direction === "outbound" ? "outbound" : "inbound";
          const targetLang = String(payload.targetLang || (direction === "inbound" ? "zh-CN" : "en"));
          if (!text) {
            sendResponse({ ok: true, data: { translated: "", skipped: true } });
            return;
          }
          const cacheKey = `${direction}|${targetLang}|${text}`;
          if (!payload.force) {
            const cached = await getCachedTranslation(cacheKey);
            if (cached) {
              sendResponse({ ok: true, data: { ...cached, cached: true } });
              return;
            }
          }
          const data = await crmFetch("/api/whatsapp/translate-text", {
            method: "POST",
            body: {
              text,
              direction,
              targetLang,
              contextHint: String(payload.contextHint || "")
            }
          });
          await setCachedTranslation(cacheKey, data);
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_ICEBREAKER": {
          const { entityType, entityId, contactName = "", intent = "破冰建联" } = message.payload || {};
          const data = await crmFetch(`/api/whatsapp/entities/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}/icebreaker`, {
            method: "POST",
            body: { contactName, intent }
          });
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_ADD_ACTIVITY": {
          const { entityType, entityId, content } = message.payload || {};
          const path = entityType === "customer"
            ? `/api/customers/${encodeURIComponent(entityId)}/activities`
            : `/api/leads/${encodeURIComponent(entityId)}/activities`;
          const data = await crmFetch(path, {
            method: "POST",
            body: { type: "whatsapp", content }
          });
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_SOCIAL_TOUCH": {
          const { entityType, entityId, message: touchMessage = "" } = message.payload || {};
          const cleanMessage = String(touchMessage || "").trim().slice(0, 1200);
          if (!entityId || !cleanMessage) {
            sendResponse({ ok: false, error: "缺少触达内容" });
            return;
          }
          if (entityType === "lead") {
            const data = await crmFetch(`/api/leads/${encodeURIComponent(entityId)}/social-touch`, {
              method: "POST",
              body: { channel: "whatsapp", message: cleanMessage }
            });
            sendResponse({ ok: true, data });
            return;
          }
          const data = await crmFetch(`/api/customers/${encodeURIComponent(entityId)}/activities`, {
            method: "POST",
            body: { type: "whatsapp", content: `[WhatsApp] ${cleanMessage}` }
          });
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_UPDATE_LEAD": {
          const { leadId, stage, intent } = message.payload || {};
          const data = await crmFetch(`/api/leads/${encodeURIComponent(leadId)}`, {
            method: "PATCH",
            body: { ...(stage ? { stage } : {}), ...(intent ? { intent } : {}) }
          });
          sendResponse({ ok: true, data });
          return;
        }
        case "CRM_CREATE_LEAD": {
          const data = await crmFetch("/api/leads", {
            method: "POST",
            body: message.payload || {}
          });
          sendResponse({ ok: true, data });
          return;
        }
        case "OPEN_WHATSAPP_CHAT": {
          const result = await handleOpenWhatsAppChat(message.payload || {}, sender?.tab);
          sendResponse(result);
          return;
        }
        default:
          sendResponse({ ok: false, error: "Unsupported message type" });
      }
    } catch (error) {
      sendResponse({
        ok: false,
        status: error?.status || 0,
        error: error instanceof Error ? error.message : "扩展请求异常"
      });
    }
  })();
  return true;
});
