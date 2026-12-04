(() => {
  if (window.__GOODJOB_WA_EXT_LOADED__) return;
  window.__GOODJOB_WA_EXT_LOADED__ = true;

  const LEAD_STAGES = ["新线索", "已联系", "已建联", "已报价", "已转化", "已放弃"];
  const LEAD_INTENTS = ["高", "中", "低"];

  const state = {
    settings: {
      crmOrigin: "https://goodjob.360sanit.com",
      autoTranslate: true,
      sidebarCollapsed: false,
      targetLang: "en"
    },
    auth: {
      checked: false,
      authenticated: false,
      user: null,
      mode: ""
    },
    chatKey: "",
    detectedPhone: "",
    detectedName: "",
    selectedCrmContactId: "",
    crmLoading: false,
    crmError: "",
    crmContext: null,
    lastInboundHint: "",
    toastText: "",
    toastTone: "info"
  };

  const inFlightKeys = new Set();
  const translatedByKey = new Map();
  let scanTimer = null;
  let toastTimer = null;
  let shadowRoot = null;
  let sidebarHost = null;
  let collapseTab = null;
  let pendingOpenedPhone = "";
  let pendingOpenedAt = 0;

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ ok: false, error: err.message });
            return;
          }
          resolve(response || { ok: false, error: "无响应" });
        });
      } catch (error) {
        resolve({ ok: false, error: error instanceof Error ? error.message : "通信失败" });
      }
    });
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/gu, "&amp;")
      .replace(/</gu, "&lt;")
      .replace(/>/gu, "&gt;")
      .replace(/"/gu, "&quot;")
      .replace(/'/gu, "&#39;");
  }

  function showToast(text, tone = "info") {
    state.toastText = text;
    state.toastTone = tone;
    renderSidebar();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toastText = "";
      renderSidebar();
    }, 3200);
  }

  function injectGlobalStyles() {
    if (document.getElementById("gj-wa-global-style")) return;
    const style = document.createElement("style");
    style.id = "gj-wa-global-style";
    style.textContent = `
      body.gj-wa-sidebar-open #app {
        width: calc(100vw - 340px) !important;
        max-width: calc(100vw - 340px) !important;
        transition: width .18s ease;
      }
      .gj-wa-trans-box {
        margin-top: 6px;
        padding: 6px 9px;
        border-left: 3px solid #6366f1;
        background: rgba(79, 70, 229, 0.08);
        border-radius: 0 6px 6px 0;
        font-size: 12.5px;
        line-height: 1.5;
        color: #1e293b;
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
        user-select: text;
        direction: ltr;
        text-align: left;
      }
      body.gj-wa-dark .gj-wa-trans-box {
        background: rgba(99, 102, 241, 0.22);
        border-left-color: #818cf8;
        color: #f1f5f9;
      }
      .gj-wa-trans-text {
        flex: 1 1 auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .gj-wa-inline-actions {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex: 0 0 auto;
      }
      .gj-wa-mini-btn {
        border: 1px solid rgba(79, 70, 229, 0.3);
        background: #fff;
        color: #4f46e5;
        border-radius: 4px;
        padding: 1px 6px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        line-height: 1.5;
      }
      body.gj-wa-dark .gj-wa-mini-btn {
        background: rgba(15, 23, 42, 0.72);
        border-color: rgba(129, 140, 248, 0.45);
        color: #c7d2fe;
      }
      .gj-wa-mini-btn:hover {
        background: #eef2ff;
      }
      body.gj-wa-dark .gj-wa-mini-btn:hover {
        background: rgba(79, 70, 229, 0.35);
      }
      .gj-wa-mini-btn:disabled {
        opacity: .55;
        cursor: wait;
      }
      .gj-wa-compose-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 14px 4px;
        background: rgba(248, 250, 252, 0.94);
        border-top: 1px solid rgba(15, 23, 42, 0.08);
        font-size: 12px;
        color: #334155;
        flex-wrap: wrap;
      }
      body.gj-wa-dark .gj-wa-compose-bar {
        background: rgba(30, 41, 59, 0.92);
        border-top-color: rgba(148, 163, 184, 0.18);
        color: #e2e8f0;
      }
      .gj-wa-compose-label {
        font-weight: 700;
        color: #4f46e5;
        font-size: 11px;
        margin-right: 2px;
      }
      body.gj-wa-dark .gj-wa-compose-label {
        color: #a5b4fc;
      }
      .gj-wa-compose-bar select {
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        background: #fff;
        color: #0f172a;
        padding: 3px 6px;
        font-size: 11.5px;
      }
      body.gj-wa-dark .gj-wa-compose-bar select {
        background: #0f172a;
        border-color: #475569;
        color: #f8fafc;
      }
      .gj-wa-compose-btn {
        border: 1px solid #cbd5e1;
        background: #fff;
        color: #0f172a;
        border-radius: 6px;
        padding: 3px 9px;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
      }
      body.gj-wa-dark .gj-wa-compose-btn:not(.primary) {
        background: #1e293b;
        border-color: #475569;
        color: #e2e8f0;
      }
      .gj-wa-compose-btn.primary {
        background: #4f46e5;
        border-color: #4f46e5;
        color: #fff;
      }
      .gj-wa-compose-btn:hover {
        filter: brightness(0.96);
      }
      .gj-wa-compose-btn:disabled {
        opacity: .6;
        cursor: wait;
      }
      .gj-wa-compose-hint {
        margin-left: auto;
        font-size: 11px;
        color: #64748b;
      }
      body.gj-wa-dark .gj-wa-compose-hint {
        color: #94a3b8;
      }
    `;
    document.head.appendChild(style);
  }

  function isDarkWhatsAppTheme() {
    if (document.body.classList.contains("dark") || document.documentElement.classList.contains("dark")) {
      return true;
    }
    const surface = document.getElementById("main") || document.getElementById("app") || document.body;
    const bg = surface ? getComputedStyle(surface).backgroundColor : "";
    const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/u);
    if (!match) return false;
    const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
  }

  function applyLayoutState() {
    const collapsed = Boolean(state.settings.sidebarCollapsed);
    document.body.classList.toggle("gj-wa-sidebar-open", !collapsed);
    if (sidebarHost) sidebarHost.style.display = collapsed ? "none" : "block";
    if (collapseTab) collapseTab.style.display = collapsed ? "inline-flex" : "none";
  }

  function mountSidebar() {
    if (sidebarHost) return;
    sidebarHost = document.createElement("div");
    sidebarHost.id = "gj-wa-crm-host";
    sidebarHost.style.cssText = "position:fixed;top:0;right:0;bottom:0;width:340px;z-index:9999;background:#fff;box-shadow:-2px 0 12px rgba(15,23,42,0.08);";
    shadowRoot = sidebarHost.attachShadow({ mode: "open" });
    document.body.appendChild(sidebarHost);

    collapseTab = document.createElement("button");
    collapseTab.id = "gj-wa-crm-expand";
    collapseTab.type = "button";
    collapseTab.textContent = "GoodJob CRM";
    collapseTab.style.cssText = "position:fixed;right:12px;top:72px;z-index:9998;display:none;align-items:center;gap:6px;padding:7px 11px;border:1px solid rgba(79,70,229,0.28);border-radius:999px;background:#4f46e5;color:#fff;font:600 12px/1 -apple-system,sans-serif;box-shadow:0 4px 12px rgba(79,70,229,0.28);cursor:pointer;";
    collapseTab.addEventListener("click", async () => {
      state.settings.sidebarCollapsed = false;
      applyLayoutState();
      await sendRuntimeMessage({ type: "SET_SETTINGS", patch: { sidebarCollapsed: false } });
    });
    document.body.appendChild(collapseTab);

    applyLayoutState();
  }

  function phoneFromDataId(rawDataId) {
    if (!rawDataId) return "";
    const parts = String(rawDataId).split("_");
    const jid = parts.find((part) => part.endsWith("@c.us") || part.endsWith("@s.whatsapp.net"));
    if (!jid) return "";
    const digits = jid.split("@")[0].split(":")[0].replace(/\D/gu, "");
    if (digits.length < 7 || digits.length > 15) return "";
    return `+${digits}`;
  }

  function parsePhoneLikeText(raw) {
    const cleaned = String(raw || "").trim();
    if (!cleaned || /[a-zA-Z\u4e00-\u9fa5]/u.test(cleaned)) return "";
    const digits = cleaned.replace(/\D/gu, "");
    if (digits.length < 7 || digits.length > 15) return "";
    return cleaned.startsWith("+") ? `+${digits}` : `+${digits}`;
  }

  function readActiveChatIdentity() {
    const main = document.getElementById("main");
    if (!main) return { chatKey: "", phone: "", name: "" };

    const header = main.querySelector("header");
    let displayName = "";
    if (header) {
      const titleNode = header.querySelector("[data-testid='conversation-info-header-chat-title'], span[title], span[dir='auto']");
      displayName = (titleNode?.getAttribute("title") || titleNode?.textContent || "").trim();
    }

    let phone = "";
    const msgWithId = main.querySelectorAll("[data-id]");
    for (let i = msgWithId.length - 1; i >= 0; i -= 1) {
      const dataId = msgWithId[i].getAttribute("data-id") || "";
      if (dataId.includes("@g.us")) {
        phone = "";
        break;
      }
      const parsed = phoneFromDataId(dataId);
      if (parsed) {
        phone = parsed;
        break;
      }
    }

    if (!phone && displayName) {
      phone = parsePhoneLikeText(displayName);
    }

    if (phone) {
      pendingOpenedPhone = "";
      pendingOpenedAt = 0;
    } else if (pendingOpenedPhone && Date.now() - pendingOpenedAt < 20000) {
      phone = pendingOpenedPhone;
    }

    const chatKey = phone || (displayName ? `name:${displayName}` : "");
    return { chatKey, phone, name: displayName };
  }

  function activeComposerElement() {
    const main = document.getElementById("main");
    if (!main) return null;
    const footer = main.querySelector("footer");
    if (!footer) return null;
    return footer.querySelector('div[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-tab], div[contenteditable="true"]');
  }

  function getComposerText() {
    const el = activeComposerElement();
    if (!el) return "";
    return (el.innerText || el.textContent || "").trim();
  }

  async function setComposerText(text) {
    const el = activeComposerElement();
    if (!el) return false;
    const clean = String(text ?? "").trim();
    el.focus();

    // Only clear existing draft if composer is non-empty, then yield 30ms for Lexical to flush deletion
    if ((el.innerText || el.textContent || "").trim()) {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try {
        document.execCommand("selectAll", false);
        document.execCommand("delete", false);
      } catch {
        // Ignore if delete unsupported
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    // Dispatch single ClipboardEvent("paste"); Lexical synchronously sets defaultPrevented=true
    // when it accepts the paste and flushes DOM asynchronously — never fire insertText after that!
    let acceptedByPaste = false;
    try {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/plain", clean);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dataTransfer
      });
      el.dispatchEvent(pasteEvent);
      if (pasteEvent.defaultPrevented) {
        return true;
      }
      acceptedByPaste = true;
    } catch {
      acceptedByPaste = false;
    }

    if (acceptedByPaste) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (!(el.innerText || el.textContent || "").trim()) {
      try {
        document.execCommand("insertText", false, clean);
      } catch {
        return false;
      }
    }
    return true;
  }

  function isChineseTextClient(text) {
    const sample = String(text || "").trim();
    if (!sample) return true;
    if (!/[\u4e00-\u9fff]/u.test(sample)) return false;
    const latinCount = (sample.match(/[A-Za-z]/gu) || []).length;
    const nonSpaceLen = sample.replace(/\s+/gu, "").length || 1;
    return latinCount / nonSpaceLen < 0.25;
  }

  function findIncomingMessageRows(main) {
    const candidates = new Set();
    main.querySelectorAll(".message-in").forEach((el) => candidates.add(el));
    main.querySelectorAll('[data-id^="false_"]').forEach((el) => candidates.add(el));
    if (!candidates.size) {
      main.querySelectorAll('[role="row"]').forEach((el) => {
        if (el.querySelector(".message-out, [data-id^='true_']")) return;
        if (el.querySelector(".copyable-text, span.selectable-text")) candidates.add(el);
      });
    }
    const list = Array.from(candidates).filter((node) => {
      if (node.closest(".message-out") || node.querySelector(".message-out, [data-id^='true_']")) return false;
      // If a parent wrapper [data-id^="false_"] contains .message-in, prefer the inner .message-in node
      if (!node.classList.contains("message-in") && node.querySelector(".message-in")) return false;
      return Boolean(node.querySelector(".copyable-text, span.selectable-text"));
    });
    return list.slice(-20);
  }

  function extractMessageText(row) {
    const container = row.querySelector(".copyable-text") || row;
    const clone = container.cloneNode(true);
    clone.querySelectorAll(".gj-wa-trans-box, .gj-wa-inline-actions, [data-testid='quoted-message'], [data-testid='msg-meta']").forEach((node) => node.remove());
    const text = (clone.innerText || clone.textContent || "").trim();
    if (text) return text;
    const spans = Array.from(row.querySelectorAll("span.selectable-text"))
      .filter((span) => !span.closest(".gj-wa-trans-box"))
      .map((span) => (span.innerText || span.textContent || "").trim())
      .filter(Boolean);
    return spans.join("\n").trim();
  }

  function activeEntitySummary() {
    const ctx = state.crmContext;
    if (!ctx) return null;
    if (ctx.entityType === "customer" && ctx.customer) {
      return { entityType: "customer", entityId: ctx.customer.id, name: ctx.customer.contact || ctx.customer.company };
    }
    if (ctx.entityType === "lead" && ctx.lead) {
      return { entityType: "lead", entityId: ctx.lead.id, name: ctx.lead.contact || ctx.lead.company };
    }
    return null;
  }

  async function saveSnippetToFollowup(originalText, translatedText, triggerBtn) {
    const target = activeEntitySummary();
    if (!target) {
      showToast("当前聊天尚未关联 GoodJob 客户或线索，请先在右侧新建或关联", "error");
      return;
    }
    const label = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "写入中…";
    }
    const content = translatedText
      ? `[WhatsApp客户消息] ${originalText}\n译：${translatedText}`
      : `[WhatsApp客户消息] ${originalText}`;
    const res = await sendRuntimeMessage({
      type: "CRM_ADD_ACTIVITY",
      payload: {
        entityType: target.entityType,
        entityId: target.entityId,
        content
      }
    });
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = label || "记跟进";
    }
    if (res.ok) {
      showToast("已写入 GoodJob 跟进记录", "ok");
      void loadCrmContext();
    } else {
      showToast(res.error || "写入跟进失败", "error");
    }
  }

  async function translateSingleRow(row, messageKey, text, force = false) {
    if (!row.isConnected || inFlightKeys.has(messageKey)) return;
    inFlightKeys.add(messageKey);
    renderBubbleTranslation(row, messageKey, text, { loading: true });
    try {
      const res = await sendRuntimeMessage({
        type: "CRM_TRANSLATE",
        payload: { text, direction: "inbound", targetLang: "zh-CN", force }
      });
      const entry = res.ok ? res.data : { error: res.error || "翻译失败" };
      translatedByKey.set(messageKey, entry);
      renderBubbleTranslation(row, messageKey, text, entry);
    } finally {
      inFlightKeys.delete(messageKey);
    }
  }

  function renderBubbleTranslation(row, messageKey, text, result) {
    if (!row.isConnected) return;
    const copyable = row.querySelector(".copyable-text");
    const anchor = (copyable && copyable.parentElement) || row.querySelector("span.selectable-text")?.parentElement || row;
    if (!anchor) return;

    const existing = row.querySelector(".gj-wa-trans-box");
    if (existing) existing.remove();

    if (result?.skipped) {
      return;
    }

    const box = document.createElement("div");
    box.className = "gj-wa-trans-box";
    box.setAttribute("dir", "ltr");

    const textEl = document.createElement("div");
    textEl.className = "gj-wa-trans-text";

    const actions = document.createElement("div");
    actions.className = "gj-wa-inline-actions";

    if (result?.loading) {
      textEl.textContent = "正在翻译为中文…";
      textEl.style.opacity = "0.8";
    } else if (result?.translated) {
      textEl.textContent = `译：${result.translated}`;
    } else if (result?.error) {
      textEl.textContent = `翻译失败：${result.error}`;
      textEl.style.color = document.body.classList.contains("gj-wa-dark") ? "#fca5a5" : "#b91c1c";
    } else {
      textEl.textContent = "待翻译";
      textEl.style.opacity = "0.78";
    }

    if (!result?.loading) {
      const transBtn = document.createElement("button");
      transBtn.type = "button";
      transBtn.className = "gj-wa-mini-btn";
      transBtn.textContent = result?.translated ? "重译" : result?.error ? "重试" : "译为中文";
      transBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void translateSingleRow(row, messageKey, text, Boolean(result?.translated || result?.error));
      });
      actions.appendChild(transBtn);
    }

    const logBtn = document.createElement("button");
    logBtn.type = "button";
    logBtn.className = "gj-wa-mini-btn";
    logBtn.textContent = "记跟进";
    logBtn.title = "把这条客户消息写入 GoodJob 跟进记录";
    logBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void saveSnippetToFollowup(text, result?.translated || "", logBtn);
    });
    actions.appendChild(logBtn);

    box.appendChild(textEl);
    box.appendChild(actions);
    anchor.appendChild(box);
  }

  async function processInboundMessages(forceManual = false) {
    if (!state.auth.authenticated) return;
    const main = document.getElementById("main");
    if (!main) return;
    const rows = findIncomingMessageRows(main);
    const pending = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const text = extractMessageText(row);
      if (!text || text.length < 2) continue;
      if (isChineseTextClient(text)) continue;
      state.lastInboundHint = text;
      const dataId = row.getAttribute("data-id") || row.closest("[data-id]")?.getAttribute("data-id") || "";
      const key = dataId ? `id:${dataId}` : `${state.chatKey}|${text.slice(0, 80)}`;
      const cached = translatedByKey.get(key);
      if (cached && (!forceManual || cached.translated)) {
        if (!row.querySelector(".gj-wa-trans-box")) {
          renderBubbleTranslation(row, key, text, cached);
        }
        continue;
      }
      if (!state.settings.autoTranslate && !forceManual) {
        if (!row.querySelector(".gj-wa-trans-box")) {
          renderBubbleTranslation(row, key, text, null);
        }
        continue;
      }
      if (inFlightKeys.has(key)) continue;
      pending.push({ row, key, text, force: Boolean(forceManual && cached?.error) });
    }

    // 控制并发最多 2 个请求，避免切换会话瞬间并发打满 AI 模型限流
    let cursor = 0;
    async function worker() {
      while (cursor < pending.length) {
        const item = pending[cursor];
        cursor += 1;
        if (!item || !item.row.isConnected || inFlightKeys.has(item.key)) continue;
        await translateSingleRow(item.row, item.key, item.text, item.force);
      }
    }

    if (pending.length) {
      await Promise.all([worker(), worker()]);
    }
  }

  function ensureComposerToolbar() {
    const main = document.getElementById("main");
    const footer = main?.querySelector("footer");
    if (!footer) return;
    let bar = footer.querySelector(".gj-wa-compose-bar");
    if (bar) return;

    bar = document.createElement("div");
    bar.className = "gj-wa-compose-bar";
    bar.innerHTML = `
      <span class="gj-wa-compose-label">GoodJob AI</span>
      <select id="gjWaTargetLang" title="选择发信翻译语种">
        <option value="en">英文 (English)</option>
        <option value="auto">跟随客户语种</option>
        <option value="es">西班牙语 (Español)</option>
        <option value="ar">阿拉伯语 (العربية)</option>
        <option value="fr">法语 (Français)</option>
        <option value="de">德语 (Deutsch)</option>
        <option value="pt">葡萄牙语 (Português)</option>
        <option value="ru">俄语 (Русский)</option>
        <option value="ja">日语 (日本語)</option>
        <option value="ko">韩语 (한국어)</option>
      </select>
      <button type="button" class="gj-wa-compose-btn primary" id="gjWaTranslateOutboundBtn">中→外 译并填入</button>
      <button type="button" class="gj-wa-compose-btn" id="gjWaInsertIcebreakerBtn">AI 破冰</button>
      <span class="gj-wa-compose-hint">仅预填，确认后由你手动发送</span>
    `;

    const select = bar.querySelector("#gjWaTargetLang");
    if (select) {
      select.value = state.settings.targetLang || "en";
      select.addEventListener("change", () => {
        state.settings.targetLang = select.value;
        void sendRuntimeMessage({ type: "SET_SETTINGS", patch: { targetLang: select.value } });
      });
    }

    const transBtn = bar.querySelector("#gjWaTranslateOutboundBtn");
    transBtn?.addEventListener("click", async () => {
      if (!state.auth.authenticated) {
        showToast("请先在右侧栏登录 GoodJob", "error");
        return;
      }
      const draft = getComposerText();
      if (!draft) {
        showToast("请先在输入框输入要翻译的中文内容", "error");
        activeComposerElement()?.focus();
        return;
      }
      const orig = transBtn.textContent;
      transBtn.disabled = true;
      transBtn.textContent = "翻译中…";
      const res = await sendRuntimeMessage({
        type: "CRM_TRANSLATE",
        payload: {
          text: draft,
          direction: "outbound",
          targetLang: state.settings.targetLang || "en",
          contextHint: state.lastInboundHint || ""
        }
      });
      transBtn.disabled = false;
      transBtn.textContent = orig;
      if (res.ok && res.data?.translated) {
        await setComposerText(res.data.translated);
      } else {
        showToast(res.error || "翻译失败，请检查 AI 模型配置", "error");
      }
    });

    const iceBtn = bar.querySelector("#gjWaInsertIcebreakerBtn");
    iceBtn?.addEventListener("click", async () => {
      await handleGenerateIcebreaker(iceBtn);
    });

    footer.insertBefore(bar, footer.firstChild);
  }

  const recentSentSyncMap = new Map();
  let sendTrackerBound = false;

  function scheduleOutboundSendSync() {
    if (!state.auth.authenticated) return;
    const target = activeEntitySummary();
    if (!target) return;
    const draftText = getComposerText();
    if (!draftText) return;
    const main = document.getElementById("main");
    if (!main) return;
    const chatKeyAtTrigger = state.chatKey;
    const priorStage = state.crmContext?.lead?.stage || "";
    const outCountBefore = main.querySelectorAll(".message-out, [data-id^='true_']").length;

    window.setTimeout(() => {
      const stillSameChat = state.chatKey === chatKeyAtTrigger;
      const currentMain = document.getElementById("main");
      const currentOutCount = stillSameChat && currentMain
        ? currentMain.querySelectorAll(".message-out, [data-id^='true_']").length
        : outCountBefore;
      const composerNow = stillSameChat ? getComposerText() : "";
      const messageConsumed = stillSameChat
        ? (!composerNow || currentOutCount > outCountBefore)
        : false;
      if (!messageConsumed) return;

      const dedupeKey = `${target.entityType}:${target.entityId}|${draftText}`;
      const now = Date.now();
      for (const [k, ts] of recentSentSyncMap.entries()) {
        if (now - ts > 15_000) recentSentSyncMap.delete(k);
      }
      const lastSyncedAt = recentSentSyncMap.get(dedupeKey) || 0;
      if (now - lastSyncedAt < 15_000) return;
      recentSentSyncMap.set(dedupeKey, now);

      void sendRuntimeMessage({
        type: "CRM_SOCIAL_TOUCH",
        payload: {
          entityType: target.entityType,
          entityId: target.entityId,
          message: draftText
        }
      }).then((res) => {
        if (!res.ok) return;
        void loadCrmContext();
        if (target.entityType === "lead" && (res.data?.stageAdvanced || priorStage === "新线索")) {
          showToast("已同步 WhatsApp 触达，线索自动更新为「已联系」", "ok");
        } else {
          showToast("已自动记录本次 WhatsApp 发送", "ok");
        }
      });
    }, 520);
  }

  function installOutboundSendObserver() {
    if (sendTrackerBound) return;
    sendTrackerBound = true;
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) {
        return;
      }
      const composer = activeComposerElement();
      if (!composer) return;
      const targetNode = event.target instanceof Node ? event.target : null;
      if (!targetNode || (targetNode !== composer && !composer.contains(targetNode))) return;
      scheduleOutboundSendSync();
    }, true);

    document.addEventListener("click", (event) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl) return;
      const footer = document.querySelector("#main footer");
      if (!footer || !footer.contains(targetEl)) return;
      if (!targetEl.closest('[data-testid="send"], [data-icon="send"], button[aria-label*="Send" i], button[aria-label*="发送"]')) {
        return;
      }
      scheduleOutboundSendSync();
    }, true);
  }

  let icebreakerInFlight = false;

  async function handleGenerateIcebreaker(triggerBtn) {
    if (icebreakerInFlight) return;
    if (!state.auth.authenticated) {
      showToast("请先在右侧栏登录 GoodJob", "error");
      return;
    }
    const target = activeEntitySummary();
    if (!target) {
      showToast("当前对话未匹配到 CRM 线索/客户，请先在右侧栏新建或选择线索", "error");
      return;
    }
    icebreakerInFlight = true;
    const orig = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "生成中…";
    }
    try {
      const res = await sendRuntimeMessage({
        type: "CRM_ICEBREAKER",
        payload: {
          entityType: target.entityType,
          entityId: target.entityId,
          contactName: target.name || state.detectedName,
          intent: "破冰建联"
        }
      });
      let message = String(res.data?.message || "").trim();
      if (message && !message.includes("(") && message.endsWith(")")) {
        message = message.slice(0, -1).trim();
      }
      if (res.ok && message) {
        if (await setComposerText(message)) {
          showToast("已预填破冰话术到输入框，请检查后发送", "ok");
        } else {
          showToast("未能定位到聊天输入框", "error");
        }
      } else {
        showToast(res.error || "破冰话术生成失败", "error");
      }
    } finally {
      icebreakerInFlight = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = orig;
      }
    }
  }

  async function refreshAuthStatus() {
    const res = await sendRuntimeMessage({ type: "CRM_AUTH_STATUS" });
    state.auth.checked = true;
    if (res.ok && res.data) {
      state.auth.authenticated = Boolean(res.data.authenticated);
      state.auth.user = res.data.user || null;
      state.auth.mode = res.data.mode || "";
      if (res.data.crmOrigin) state.settings.crmOrigin = res.data.crmOrigin;
    } else {
      state.auth.authenticated = false;
      state.auth.user = null;
    }
    renderSidebar();
    if (state.auth.authenticated) {
      void loadCrmContext();
      scheduleDomScan();
    }
  }

  async function loadCrmContext() {
    if (!state.auth.authenticated) return;
    if (!state.detectedPhone && !state.detectedName && !state.selectedCrmContactId) {
      state.crmContext = null;
      state.crmError = "";
      renderSidebar();
      return;
    }
    state.crmLoading = true;
    state.crmError = "";
    renderSidebar();
    const res = await sendRuntimeMessage({
      type: "CRM_CONTEXT",
      payload: {
        phone: state.detectedPhone,
        crmContactId: state.selectedCrmContactId,
        name: state.detectedName
      }
    });
    state.crmLoading = false;
    if (res.ok) {
      state.crmContext = res.data;
    } else {
      state.crmContext = null;
      state.crmError = res.error || "CRM 上下文加载失败";
      if (res.status === 401) {
        state.auth.authenticated = false;
        state.auth.user = null;
      }
    }
    renderSidebar();
  }

  function renderSidebar() {
    if (!shadowRoot) return;
    const ctx = state.crmContext;
    const customer = ctx?.entityType === "customer" ? ctx.customer : null;
    const lead = ctx?.entityType === "lead" ? ctx.lead : null;
    const research = ctx?.research || null;
    const activities = Array.isArray(ctx?.activities) ? ctx.activities : [];
    const todos = Array.isArray(ctx?.todos) ? ctx.todos : [];
    const candidates = Array.isArray(ctx?.candidates) ? ctx.candidates : [];

    const mainBody = !state.auth.checked
      ? `<div class="muted-box">正在连接 GoodJob CRM…</div>`
      : !state.auth.authenticated
        ? `
          <div class="card">
            <h3>登录 GoodJob CRM</h3>
            <p class="hint">同一个浏览器已登录 GoodJob 网页端时可直接同步；也可在此登录保存 30 天扩展凭证。</p>
            <form id="gjLoginForm" class="stack">
              <input id="gjLoginAccount" type="text" placeholder="邮箱或手机号" required>
              <input id="gjLoginPassword" type="password" placeholder="密码" required>
              <button class="btn primary" type="submit">登录扩展</button>
            </form>
            <button class="btn" id="gjSyncSessionBtn" type="button">已登录网页端？点此同步</button>
          </div>`
        : !state.chatKey
          ? `<div class="muted-box">请在左侧选择一个客户对话，右侧会自动匹配对应的 GoodJob 线索与跟进资料。</div>`
          : state.crmLoading && !ctx
            ? `<div class="muted-box">正在查询 CRM 客户与背调资料…</div>`
            : state.crmError
              ? `<div class="card"><p class="err">${escapeHtml(state.crmError)}</p><button class="btn" id="gjRetryContextBtn" type="button">重试读取</button></div>`
              : lead
                ? `
                  <div class="card">
                    <div class="row-between">
                      <span class="tag tag-lead">线索</span>
                      <span class="sub">${escapeHtml(lead.country || "国家未知")} · ${escapeHtml(lead.ownerName || "")}</span>
                    </div>
                    <h3>${escapeHtml(lead.company)}</h3>
                    <div class="meta-line">联系人：${escapeHtml(lead.contact || "待补充")}</div>
                    <div class="meta-line">WhatsApp：${escapeHtml(lead.whatsapp || lead.phone || state.detectedPhone || "未登记")}</div>
                    ${lead.email ? `<div class="meta-line">邮箱：${escapeHtml(lead.email)}</div>` : ""}
                    <div class="grid-2">
                      <label>跟进阶段
                        <select id="gjLeadStage">
                          ${LEAD_STAGES.map((s) => `<option value="${escapeHtml(s)}"${lead.stage === s ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}
                        </select>
                      </label>
                      <label>意向度
                        <select id="gjLeadIntent">
                          ${LEAD_INTENTS.map((i) => `<option value="${escapeHtml(i)}"${lead.intent === i ? " selected" : ""}>${escapeHtml(i)}</option>`).join("")}
                        </select>
                      </label>
                    </div>
                    <div class="btn-row">
                      <button class="btn primary" id="gjIcebreakerBtn" type="button">AI 生成破冰话术</button>
                    </div>
                  </div>
                  ${research ? `
                    <div class="card">
                      <div class="row-between"><strong>AI 背调摘要</strong><span class="tag">${escapeHtml(research.score ?? "-")} 分</span></div>
                      <p class="summary">${escapeHtml(research.summary || research.verdict || "暂无摘要")}</p>
                    </div>` : ""}
                  <div class="card">
                    <strong>记录 WhatsApp 跟进</strong>
                    <div class="stack">
                      <textarea id="gjActivityText" rows="2" placeholder="输入沟通要点、客户反馈或下一步计划…"></textarea>
                      <button class="btn" id="gjAddActivityBtn" type="button">保存跟进记录</button>
                    </div>
                  </div>
                  <div class="card">
                    <strong>最近跟进与待办 (${activities.length + todos.length})</strong>
                    <div class="list">
                      ${todos.map((t) => `<div class="item todo"><span>待办：${escapeHtml(t.title)}</span><small>${escapeHtml((t.dueAt || "").slice(0, 16).replace("T", " "))}</small></div>`).join("")}
                      ${activities.map((a) => `<div class="item"><span>${escapeHtml(a.content)}</span><small>${escapeHtml(a.operatorName || "")} · ${escapeHtml((a.createdAt || "").slice(0, 16).replace("T", " "))}</small></div>`).join("")}
                      ${!todos.length && !activities.length ? `<div class="hint">暂无历史跟进记录</div>` : ""}
                    </div>
                  </div>`
                : customer
                  ? `
                    <div class="card">
                      <div class="row-between">
                        <span class="tag tag-cust">正式客户</span>
                        <span class="sub">${escapeHtml(customer.country || "国家未知")} · ${escapeHtml(customer.stage || "")}</span>
                      </div>
                      <h3>${escapeHtml(customer.company)}</h3>
                      <div class="meta-line">联系人：${escapeHtml(customer.contact || "待补充")}</div>
                      <div class="meta-line">WhatsApp：${escapeHtml(customer.whatsapp || customer.phone || state.detectedPhone || "未登记")}</div>
                      ${customer.email ? `<div class="meta-line">邮箱：${escapeHtml(customer.email)}</div>` : ""}
                      <div class="btn-row">
                        <button class="btn primary" id="gjIcebreakerBtn" type="button">AI 生成跟进话术</button>
                      </div>
                    </div>
                    ${research ? `
                      <div class="card">
                        <div class="row-between"><strong>AI 背调摘要</strong><span class="tag">${escapeHtml(research.score ?? "-")} 分</span></div>
                        <p class="summary">${escapeHtml(research.summary || research.verdict || "暂无摘要")}</p>
                      </div>` : ""}
                    <div class="card">
                      <strong>记录 WhatsApp 跟进</strong>
                      <div class="stack">
                        <textarea id="gjActivityText" rows="2" placeholder="输入沟通进展、样品或报价跟进…"></textarea>
                        <button class="btn" id="gjAddActivityBtn" type="button">保存跟进记录</button>
                      </div>
                    </div>
                    <div class="card">
                      <strong>最近跟进与待办 (${activities.length + todos.length})</strong>
                      <div class="list">
                        ${todos.map((t) => `<div class="item todo"><span>待办：${escapeHtml(t.title)}</span><small>${escapeHtml((t.dueAt || "").slice(0, 16).replace("T", " "))}</small></div>`).join("")}
                        ${activities.map((a) => `<div class="item"><span>${escapeHtml(a.content)}</span><small>${escapeHtml(a.operatorName || "")} · ${escapeHtml((a.createdAt || "").slice(0, 16).replace("T", " "))}</small></div>`).join("")}
                        ${!todos.length && !activities.length ? `<div class="hint">暂无历史跟进记录</div>` : ""}
                      </div>
                    </div>`
                  : `
                    ${candidates.length ? `
                      <div class="card">
                        <strong>可能匹配的 CRM 档案</strong>
                        <p class="hint">未读取到手机号，以下按联系人/公司名模糊匹配：</p>
                        <div class="list">
                          ${candidates.map((c) => `
                            <button type="button" class="candidate-btn" data-cid="${escapeHtml(c.id)}">
                              <b>${escapeHtml(c.company)}</b>
                              <small>${c.entityType === "customer" ? "客户" : "线索"}${c.contact ? ` · ${escapeHtml(c.contact)}` : ""}${c.whatsapp || c.phone ? ` · ${escapeHtml(c.whatsapp || c.phone)}` : ""}</small>
                            </button>`).join("")}
                        </div>
                      </div>` : ""}
                    <div class="card">
                      <strong>未建档联系人 · 一键建线索</strong>
                      <p class="hint">未在 GoodJob 中找到 ${escapeHtml(state.detectedPhone || state.detectedName)}，可直接入库：</p>
                      <form id="gjCreateLeadForm" class="stack">
                        <input id="gjNewCompany" type="text" placeholder="公司名称 *" value="${escapeHtml(state.detectedName || state.detectedPhone)}" required>
                        <input id="gjNewContact" type="text" placeholder="联系人姓名" value="${escapeHtml(state.detectedName)}">
                        <input id="gjNewCountry" type="text" placeholder="国家 / 地区">
                        <input id="gjNewPhone" type="text" placeholder="WhatsApp 号码" value="${escapeHtml(state.detectedPhone)}">
                        <textarea id="gjNewRemark" rows="2" placeholder="备注（产品需求等）"></textarea>
                        <button class="btn primary" type="submit">保存为新线索</button>
                      </form>
                    </div>`;

    shadowRoot.innerHTML = `
      <style>
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #0f172a; }
        .wrap { display: flex; flex-direction: column; height: 100vh; background: #f8fafc; border-left: 1px solid #e2e8f0; box-sizing: border-box; }
        .head { padding: 10px 12px; background: #fff; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
        .head-title { display: flex; flex-direction: column; }
        .head-title b { font-size: 13px; color: #1e293b; }
        .head-title small { font-size: 11px; color: #64748b; }
        .head-actions { display: flex; align-items: center; gap: 4px; }
        .toolbar { padding: 7px 12px; background: #f1f5f9; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: #334155; }
        .toolbar label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
        .body { flex: 1 1 auto; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
        .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
        .muted-box { background: #fff; border: 1px dashed #cbd5e1; border-radius: 10px; padding: 14px; font-size: 12px; color: #64748b; line-height: 1.5; text-align: center; }
        h3 { margin: 0; font-size: 14px; color: #0f172a; }
        .hint { margin: 0; font-size: 11.5px; color: #64748b; line-height: 1.45; }
        .err { margin: 0; font-size: 12px; color: #b91c1c; }
        .sub { font-size: 11px; color: #64748b; }
        .meta-line { font-size: 12px; color: #334155; word-break: break-all; }
        .summary { margin: 0; font-size: 12px; color: #334155; line-height: 1.5; white-space: pre-wrap; }
        .row-between { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
        .tag { font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 999px; background: #e2e8f0; color: #334155; }
        .tag-lead { background: #eef2ff; color: #4338ca; }
        .tag-cust { background: #dcfce7; color: #166534; }
        .stack { display: flex; flex-direction: column; gap: 7px; }
        .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        label { font-size: 11px; color: #64748b; display: flex; flex-direction: column; gap: 3px; }
        input, select, textarea { border: 1px solid #cbd5e1; border-radius: 7px; padding: 6px 8px; font-size: 12px; font-family: inherit; box-sizing: border-box; width: 100%; background: #fff; }
        textarea { resize: vertical; }
        .btn-row { display: flex; gap: 6px; }
        .btn { border: 1px solid #cbd5e1; background: #fff; color: #0f172a; border-radius: 7px; padding: 6px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
        .btn.tiny { padding: 3px 7px; font-size: 11px; }
        .btn.primary { background: #4f46e5; border-color: #4f46e5; color: #fff; flex: 1; }
        .btn:hover { filter: brightness(0.96); }
        .btn:disabled { opacity: .6; cursor: wait; }
        .list { display: flex; flex-direction: column; gap: 6px; }
        .item { padding: 6px 8px; border-radius: 7px; background: #f8fafc; border: 1px solid #e2e8f0; display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
        .item.todo { border-color: #fde68a; background: #fffbeb; }
        .item small { font-size: 10.5px; color: #64748b; }
        .candidate-btn { text-align: left; border: 1px solid #cbd5e1; background: #f8fafc; border-radius: 7px; padding: 7px 9px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
        .candidate-btn:hover { background: #eef2ff; border-color: #818cf8; }
        .candidate-btn b { font-size: 12.5px; color: #0f172a; }
        .candidate-btn small { font-size: 11px; color: #64748b; }
        .toast { margin: 8px 12px 0; padding: 7px 10px; border-radius: 7px; font-size: 12px; background: #eef2ff; color: #3730a3; border: 1px solid #c7d2fe; }
        .toast.ok { background: #dcfce7; color: #166534; border-color: #bbf7d0; }
        .toast.error { background: #fee2e2; color: #991b1b; border-color: #fecaca; }
      </style>
      <div class="wrap">
        <header class="head">
          <div class="head-title">
            <b>GoodJob CRM</b>
            <small>${state.auth.user ? `${escapeHtml(state.auth.user.name)}` : "官方通道增强"}</small>
          </div>
          <div class="head-actions">
            <button class="btn tiny" id="gjRefreshBtn" type="button" title="刷新客户资料">刷新</button>
            ${state.auth.mode === "plugin_token" ? `<button class="btn tiny" id="gjLogoutBtn" type="button">退出</button>` : ""}
            <button class="btn tiny" id="gjCollapseBtn" type="button" title="收起侧栏">收起</button>
          </div>
        </header>
        <div class="toolbar">
          <label>
            <input id="gjAutoTranslateChk" type="checkbox"${state.settings.autoTranslate ? " checked" : ""} style="width:auto">
            <span>自动译客户消息</span>
          </label>
          <button class="btn tiny" id="gjTranslatePageBtn" type="button" title="手动翻译当前聊天里的客户消息">译本页</button>
        </div>
        ${state.toastText ? `<div class="toast ${escapeHtml(state.toastTone)}">${escapeHtml(state.toastText)}</div>` : ""}
        <div class="body">${mainBody}</div>
      </div>
    `;

    shadowRoot.getElementById("gjCollapseBtn")?.addEventListener("click", async () => {
      state.settings.sidebarCollapsed = true;
      applyLayoutState();
      await sendRuntimeMessage({ type: "SET_SETTINGS", patch: { sidebarCollapsed: true } });
    });

    shadowRoot.getElementById("gjRefreshBtn")?.addEventListener("click", () => {
      if (!state.auth.authenticated) void refreshAuthStatus();
      else {
        void loadCrmContext();
        void processInboundMessages(true);
      }
    });

    shadowRoot.getElementById("gjTranslatePageBtn")?.addEventListener("click", () => {
      if (!state.auth.authenticated) {
        showToast("请先登录 GoodJob CRM", "error");
        return;
      }
      void processInboundMessages(true);
    });

    shadowRoot.getElementById("gjLogoutBtn")?.addEventListener("click", async () => {
      await sendRuntimeMessage({ type: "CRM_LOGOUT" });
      await refreshAuthStatus();
    });

    const autoChk = shadowRoot.getElementById("gjAutoTranslateChk");
    autoChk?.addEventListener("change", async () => {
      state.settings.autoTranslate = Boolean(autoChk.checked);
      await sendRuntimeMessage({ type: "SET_SETTINGS", patch: { autoTranslate: state.settings.autoTranslate } });
      if (state.settings.autoTranslate) void processInboundMessages();
    });

    shadowRoot.getElementById("gjSyncSessionBtn")?.addEventListener("click", () => void refreshAuthStatus());
    shadowRoot.getElementById("gjRetryContextBtn")?.addEventListener("click", () => void loadCrmContext());

    const loginForm = shadowRoot.getElementById("gjLoginForm");
    loginForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const account = shadowRoot.getElementById("gjLoginAccount")?.value.trim() || "";
      const password = shadowRoot.getElementById("gjLoginPassword")?.value || "";
      const btn = loginForm.querySelector("button[type='submit']");
      if (btn) { btn.disabled = true; btn.textContent = "登录中…"; }
      const res = await sendRuntimeMessage({ type: "CRM_LOGIN", payload: { email: account, password } });
      if (btn) { btn.disabled = false; btn.textContent = "登录扩展"; }
      if (res.ok) {
        showToast("扩展登录成功", "ok");
        await refreshAuthStatus();
      } else {
        showToast(res.error || "登录失败", "error");
      }
    });

    const stageSel = shadowRoot.getElementById("gjLeadStage");
    const intentSel = shadowRoot.getElementById("gjLeadIntent");
    const updateLeadField = async (patch) => {
      if (!lead) return;
      const res = await sendRuntimeMessage({ type: "CRM_UPDATE_LEAD", payload: { leadId: lead.id, ...patch } });
      if (res.ok) {
        showToast("线索状态已更新", "ok");
        void loadCrmContext();
      } else {
        showToast(res.error || "更新失败", "error");
      }
    };
    stageSel?.addEventListener("change", () => void updateLeadField({ stage: stageSel.value }));
    intentSel?.addEventListener("change", () => void updateLeadField({ intent: intentSel.value }));

    const iceBtn = shadowRoot.getElementById("gjIcebreakerBtn");
    iceBtn?.addEventListener("click", () => void handleGenerateIcebreaker(iceBtn));

    const addActBtn = shadowRoot.getElementById("gjAddActivityBtn");
    addActBtn?.addEventListener("click", async () => {
      const textarea = shadowRoot.getElementById("gjActivityText");
      const content = textarea?.value.trim() || "";
      const target = activeEntitySummary();
      if (!content || !target) {
        showToast("请输入跟进内容", "error");
        return;
      }
      addActBtn.disabled = true;
      addActBtn.textContent = "保存中…";
      const res = await sendRuntimeMessage({
        type: "CRM_ADD_ACTIVITY",
        payload: { entityType: target.entityType, entityId: target.entityId, content }
      });
      addActBtn.disabled = false;
      addActBtn.textContent = "保存跟进记录";
      if (res.ok) {
        if (textarea) textarea.value = "";
        showToast("跟进记录已保存", "ok");
        void loadCrmContext();
      } else {
        showToast(res.error || "保存失败", "error");
      }
    });

    shadowRoot.querySelectorAll(".candidate-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedCrmContactId = btn.getAttribute("data-cid") || "";
        void loadCrmContext();
      });
    });

    const createForm = shadowRoot.getElementById("gjCreateLeadForm");
    createForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const company = shadowRoot.getElementById("gjNewCompany")?.value.trim() || "";
      const contact = shadowRoot.getElementById("gjNewContact")?.value.trim() || "";
      const country = shadowRoot.getElementById("gjNewCountry")?.value.trim() || "";
      const whatsapp = shadowRoot.getElementById("gjNewPhone")?.value.trim() || "";
      const remark = shadowRoot.getElementById("gjNewRemark")?.value.trim() || "";
      const submitBtn = createForm.querySelector("button[type='submit']");
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "保存中…"; }
      const res = await sendRuntimeMessage({
        type: "CRM_CREATE_LEAD",
        payload: {
          company,
          contact,
          country,
          whatsapp,
          phone: whatsapp,
          source: "WhatsApp",
          stage: "已联系",
          intent: "中",
          remark
        }
      });
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "保存为新线索"; }
      if (res.ok) {
        state.selectedCrmContactId = res.data?.lead?.id || "";
        showToast("已保存为新线索", "ok");
        void loadCrmContext();
      } else {
        showToast(res.error || "新建线索失败", "error");
      }
    });
  }

  function scanWorkspace() {
    document.body.classList.toggle("gj-wa-dark", isDarkWhatsAppTheme());
    const identity = readActiveChatIdentity();
    const chatChanged = identity.chatKey !== state.chatKey
      || identity.phone !== state.detectedPhone
      || identity.name !== state.detectedName;

    if (chatChanged) {
      const switchedConversation = identity.chatKey !== state.chatKey;
      state.chatKey = identity.chatKey;
      state.detectedPhone = identity.phone;
      state.detectedName = identity.name;
      if (switchedConversation) {
        state.selectedCrmContactId = "";
        state.lastInboundHint = "";
      }
      if (state.auth.authenticated) void loadCrmContext();
      else renderSidebar();
    }

    ensureComposerToolbar();
    if (state.auth.authenticated) {
      void processInboundMessages();
    }
  }

  function scheduleDomScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanWorkspace();
    }, 260);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "EXT_SETTINGS_UPDATED" && message.settings) {
      state.settings = { ...state.settings, ...message.settings };
      applyLayoutState();
      renderSidebar();
      const langSel = document.getElementById("gjWaTargetLang");
      if (langSel && state.settings.targetLang) langSel.value = state.settings.targetLang;
      if (state.settings.autoTranslate) void processInboundMessages();
    }
    return false;
  });

  async function bootstrap() {
    const urlPhone = parsePhoneLikeText(new URLSearchParams(window.location.search).get("phone") || "");
    if (urlPhone) {
      pendingOpenedPhone = urlPhone;
      pendingOpenedAt = Date.now();
    }
    injectGlobalStyles();
    const res = await sendRuntimeMessage({ type: "GET_SETTINGS" });
    if (res.ok && res.data) {
      state.settings = { ...state.settings, ...res.data };
    }
    mountSidebar();
    installOutboundSendObserver();
    await refreshAuthStatus();

    const observer = new MutationObserver(() => scheduleDomScan());
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleDomScan();
  }

  void bootstrap();
})();
