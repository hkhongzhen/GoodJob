function sendRuntimeMessage(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => resolve(response || { ok: false }));
  });
}

async function initPopup() {
  const authBadge = document.getElementById("authBadge");
  const userLine = document.getElementById("userLine");
  const originInput = document.getElementById("crmOriginInput");
  const autoToggle = document.getElementById("autoTranslateToggle");
  const saveOriginBtn = document.getElementById("saveOriginBtn");
  const openWaBtn = document.getElementById("openWaBtn");

  const [settingsRes, authRes] = await Promise.all([
    sendRuntimeMessage({ type: "GET_SETTINGS" }),
    sendRuntimeMessage({ type: "CRM_AUTH_STATUS" })
  ]);

  if (settingsRes.ok && settingsRes.data) {
    originInput.value = settingsRes.data.crmOrigin || "https://goodjob.360sanit.com";
    autoToggle.checked = settingsRes.data.autoTranslate !== false;
  }

  if (authRes.ok && authRes.data?.authenticated && authRes.data.user) {
    authBadge.textContent = "已连接";
    authBadge.classList.add("ok");
    const modeLabel = authRes.data.mode === "plugin_token" ? "扩展独立会话" : "已同步网页会话";
    userLine.textContent = `${authRes.data.user.name} · ${modeLabel}`;
  } else {
    authBadge.textContent = "未登录";
    userLine.textContent = "请先在浏览器登录 GoodJob，或在 WhatsApp 右侧栏登录";
  }

  autoToggle.addEventListener("change", async () => {
    await sendRuntimeMessage({ type: "SET_SETTINGS", patch: { autoTranslate: autoToggle.checked } });
  });

  saveOriginBtn.addEventListener("click", async () => {
    const val = originInput.value.trim();
    if (!val) return;
    saveOriginBtn.disabled = true;
    await sendRuntimeMessage({ type: "SET_SETTINGS", patch: { crmOrigin: val } });
    saveOriginBtn.textContent = "已保存";
    setTimeout(() => {
      saveOriginBtn.disabled = false;
      saveOriginBtn.textContent = "保存地址";
    }, 1000);
  });

  openWaBtn.addEventListener("click", async () => {
    const tabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*" });
    if (tabs.length > 0) {
      const target = tabs[0];
      if (typeof target.windowId === "number") {
        await chrome.windows.update(target.windowId, { focused: true }).catch(() => undefined);
      }
      await chrome.tabs.update(target.id, { active: true });
    } else {
      await chrome.tabs.create({ url: "https://web.whatsapp.com/", active: true });
    }
    window.close();
  });
}

void initPopup();
