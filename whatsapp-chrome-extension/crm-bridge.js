(() => {
  const BRIDGE_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  document.documentElement.dataset.goodjobWaExt = "1";
  document.documentElement.dataset.goodjobWaExtBridgeId = BRIDGE_ID;

  function isActiveBridge() {
    return document.documentElement.dataset.goodjobWaExtBridgeId === BRIDGE_ID;
  }

  function dispatchOpenWhatsApp({ phone, text, requestId, attempt = 0 }) {
    if (!isActiveBridge()) return;
    const postAck = (ok, error = "") => {
      if (!requestId || !isActiveBridge()) return;
      window.postMessage(
        { type: "goodjob:ext-open-whatsapp-ack", requestId, ok: Boolean(ok), error },
        window.location.origin
      );
    };

    if (!chrome.runtime?.id) {
      postAck(false, "EXTENSION_INVALIDATED");
      return;
    }

    try {
      chrome.runtime.sendMessage(
        {
          type: "OPEN_WHATSAPP_CHAT",
          payload: {
            phone: String(phone || ""),
            text: String(text || "")
          }
        },
        (response) => {
          if (!isActiveBridge()) return;
          const runtimeErr = chrome.runtime.lastError;
          if (runtimeErr) {
            const msg = String(runtimeErr.message || "");
            if (attempt === 0 && /receiving end does not exist|message port closed/iu.test(msg)) {
              setTimeout(() => dispatchOpenWhatsApp({ phone, text, requestId, attempt: 1 }), 250);
              return;
            }
            postAck(false, /invalidated/iu.test(msg) ? "EXTENSION_INVALIDATED" : msg);
            return;
          }
          postAck(Boolean(response?.ok), String(response?.error || ""));
        }
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error || "");
      postAck(false, /invalidated/iu.test(msg) ? "EXTENSION_INVALIDATED" : msg);
    }
  }

  if (window.__GJ_WA_BRIDGE_MSG__) {
    window.removeEventListener("message", window.__GJ_WA_BRIDGE_MSG__);
  }
  window.__GJ_WA_BRIDGE_MSG__ = (event) => {
    if (!isActiveBridge()) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.type !== "goodjob:ext-open-whatsapp" || !data.requestId) return;
    dispatchOpenWhatsApp({
      phone: data.phone,
      text: data.text,
      requestId: data.requestId
    });
  };
  window.addEventListener("message", window.__GJ_WA_BRIDGE_MSG__);

  if (window.__GJ_WA_BRIDGE_CLICK__) {
    document.removeEventListener("click", window.__GJ_WA_BRIDGE_CLICK__, true);
  }
  window.__GJ_WA_BRIDGE_CLICK__ = (event) => {
    if (!isActiveBridge()) return;
    const link = event.target?.closest?.('a[href^="https://web.whatsapp.com/send"]');
    if (!link) return;
    try {
      const parsed = new URL(link.href);
      const phone = parsed.searchParams.get("phone") || "";
      const text = parsed.searchParams.get("text") || "";
      if (!phone) return;
      event.preventDefault();
      if (chrome.runtime?.id) {
        event.stopPropagation();
        dispatchOpenWhatsApp({ phone, text, requestId: "" });
      }
    } catch {
      // Fall back to default link behavior if URL malformed
    }
  };
  document.addEventListener("click", window.__GJ_WA_BRIDGE_CLICK__, true);
})();
