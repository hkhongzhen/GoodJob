/**
 * 全局事件绑定（installEvents）。
 *
 * 由 prototype-api.ts 拆分而来：代码逐字迁移。本模块只包含函数、类型和字面量初始化的状态，
 * 加载期执行的代码（顶层语句与依赖其他变量的初始化）都留在入口 prototype-api.ts，按原顺序执行。
 */
import { type IntegrationCenterController, mountIntegrationCenter } from "../integrations/integration-center";
import { closeModal, openModal, state } from "../prototype-api";
import { qs } from "./shared";
import { api, toast } from "./ui";
import { hasIamCapability } from "./auth";
import { MAIL_SECTION_ITEMS } from "./mail-center";

export let integrationCenterController: IntegrationCenterController | null = null;

export function installIntegrationCenterInteractions() {
  integrationCenterController = mountIntegrationCenter({
    request: api,
    toast,
    openModal,
    closeModal,
    hasPermission: hasIamCapability,
    permissionScopes: (permissionCode) => state.iamCapabilities?.permissions[permissionCode] || []
  });
}

const LAST_LOGIN_ACCOUNT_KEY = "goodjob:last-login-account";

/** 仅记住上次成功登录的账号（邮箱或手机号），绝不保存密码。 */
export function rememberLastLoginAccount(account: string) {
  const value = String(account || "").trim();
  if (!value) return;
  try {
    localStorage.setItem(LAST_LOGIN_ACCOUNT_KEY, value);
  } catch {
    // 隐私模式写不了 localStorage 时静默忽略
  }
}

/** 重置登录密码框的可见性开关（退出登录或登录成功后恢复隐藏状态）。 */
export function resetLoginPasswordVisibility() {
  const passwordInput = qs<HTMLInputElement>("#loginPassword");
  const toggleButton = qs<HTMLButtonElement>("#loginPasswordToggle");
  if (passwordInput && passwordInput.type !== "password") {
    passwordInput.type = "password";
  }
  if (toggleButton) {
    toggleButton.classList.remove("is-visible");
    toggleButton.setAttribute("aria-pressed", "false");
    toggleButton.setAttribute("aria-label", "显示密码");
    toggleButton.title = "显示密码";
  }
}

/**
 * 登录页不再预填默认管理员账号密码，以消除公网暴露风险并配合浏览器密码保存与自动填充。
 * 若上次登录过账号且当前输入框为空，仅回填上次账号（邮箱或手机号）。
 */
export function prefillLoginCredentials() {
  if (document.body.classList.contains("is-authenticated")) return;
  const emailInput = qs<HTMLInputElement>("#loginEmail");
  const passwordInput = qs<HTMLInputElement>("#loginPassword");
  if (!emailInput || !passwordInput) return;
  if (emailInput.value === "admin@goodjob.com") emailInput.value = "";
  if (emailInput.value === "" && passwordInput.value === "goodjob123") passwordInput.value = "";
  resetLoginPasswordVisibility();
  if (!emailInput.value.trim()) {
    try {
      const remembered = localStorage.getItem(LAST_LOGIN_ACCOUNT_KEY) || "";
      if (remembered) emailInput.value = remembered;
    } catch {
      // 隐私模式读取失败时保持为空
    }
  }
}

/** 邮件中心的子视图在「最近打开」里共用一个页签，别把一节拆成四个标签 */
export function workspaceTabKey(view: string) {
  if (view !== "mail-center" && MAIL_SECTION_ITEMS.some((item) => item.view === view)) return "mail-center";
  return view;
}
