import { activateNavView, state } from "../prototype-api";
import { type CompanyProfile } from "./models";
import { escapeHtml, qs, qsa } from "./shared";
import { api, setButtonPending, toast } from "./ui";
import { syncDevelopmentEmailCompanyProfile } from "./development-email";

export type BusinessHubTab = "company" | "lines" | "catalog" | "preview";
export type BusinessPreviewScene = "research" | "whatsapp" | "email" | "search" | "tender";

export interface BusinessProductLineView {
  id: string;
  nameZh: string;
  nameEn: string;
  targetScenarios: string;
  keyStrengths: string;
  keywords: string[];
  linkedCategories: string[];
  enabled: boolean;
}

export interface TeamBusinessAiContextView {
  elevatorPitch: string;
  companyIntro: string;
  coreAdvantages: string[];
  targetMarkets: string;
  idealCustomerProfile: string;
  excludedIndustries: string;
  tonePreference: string;
  productLines: BusinessProductLineView[];
  preprocessedSummary?: {
    digestZh: string;
    digestEn: string;
    processedAt: string;
    mode: "ai" | "rule";
  };
  updatedBy: string;
  updatedAt: string;
}

export interface BusinessSetupChecklistView {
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

interface BusinessContextApiResponse {
  profile: CompanyProfile;
  aiContext: TeamBusinessAiContextView;
  productStats: { total: number; categoryCount: number; withEnglishCount: number };
  categories: string[];
  checklist: BusinessSetupChecklistView;
  canManage: boolean;
}

let activeHubTab: BusinessHubTab = "company";
let hubCanManage = false;
let hubLoaded = false;
let hubLoading: Promise<void> | null = null;
let hubChecklistExpanded = false;
let hubProfile: CompanyProfile | null = null;
let hubAiContext: TeamBusinessAiContextView | null = null;
let hubCategories: string[] = [];
let hubProductStats = { total: 0, categoryCount: 0, withEnglishCount: 0 };
let hubChecklist: BusinessSetupChecklistView | null = null;
let hubPreviewScene: BusinessPreviewScene = "research";
let hubPreviewTargetText = "";
let hubEventsBound = false;

function splitListInput(raw: string): string[] {
  return raw
    .split(/[,，、;\n]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function syncHubTabUi() {
  const effectiveTab: BusinessHubTab = activeHubTab;
  qsa<HTMLButtonElement>("[data-business-tab]").forEach((button) => {
    const tab = (button.dataset.businessTab || "company") as BusinessHubTab;
    const isActive = tab === effectiveTab;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", isActive ? "true" : "false");
  });
  qsa<HTMLElement>("[data-business-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.businessPanel !== effectiveTab;
  });
}

export function switchBusinessHubTab(tab: BusinessHubTab) {
  activeHubTab = tab;
  if (tab === "catalog") {
    syncHubTabUi();
    activateNavView("products");
    return;
  }
  const currentView = qs<HTMLElement>(".view.active")?.id;
  if (currentView !== "business-hub") {
    activateNavView("business-hub");
  }
  syncHubTabUi();
  if (tab === "preview") {
    void runBusinessPreviewTest();
  }
}

function readDraftProfileFromDom(): CompanyProfile {
  return {
    teamId: hubProfile?.teamId || state.user?.teamId || "default",
    companyName: qs<HTMLInputElement>("#companyProfileName")?.value.trim() || "",
    website: qs<HTMLInputElement>("#companyProfileWebsite")?.value.trim() || "",
    email: qs<HTMLInputElement>("#companyProfileEmail")?.value.trim() || "",
    phone: qs<HTMLInputElement>("#companyProfilePhone")?.value.trim() || "",
    address: qs<HTMLInputElement>("#companyProfileAddress")?.value.trim() || "",
    productSummary: qs<HTMLTextAreaElement>("#companyProfileProducts")?.value.trim() || "",
    updatedBy: hubProfile?.updatedBy || "",
    updatedAt: hubProfile?.updatedAt || ""
  };
}

function readDraftAiContextFromDom(): TeamBusinessAiContextView {
  const base: TeamBusinessAiContextView = hubAiContext || {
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
  return {
    ...base,
    elevatorPitch: qs<HTMLInputElement>("#bizElevatorPitch")?.value.trim() ?? base.elevatorPitch,
    companyIntro: qs<HTMLTextAreaElement>("#bizCompanyIntro")?.value.trim() ?? base.companyIntro,
    coreAdvantages: splitListInput(qs<HTMLTextAreaElement>("#bizCoreAdvantages")?.value || ""),
    targetMarkets: qs<HTMLInputElement>("#bizTargetMarkets")?.value.trim() ?? base.targetMarkets,
    idealCustomerProfile: qs<HTMLTextAreaElement>("#bizIdealCustomerProfile")?.value.trim() ?? base.idealCustomerProfile,
    excludedIndustries: qs<HTMLInputElement>("#bizExcludedIndustries")?.value.trim() ?? base.excludedIndustries,
    tonePreference: qs<HTMLInputElement>("#bizTonePreference")?.value.trim() ?? base.tonePreference,
    productLines: base.productLines
  };
}

function renderBusinessFormValues() {
  const profile = hubProfile;
  const ai = hubAiContext;
  if (!profile || !ai) return;

  const missing: string[] = [];
  if (!profile.companyName.trim()) missing.push("公司名称");
  if (!profile.productSummary.trim() && !hubProductStats.total && !ai.productLines.some((l) => l.enabled)) missing.push("主营产品");
  if (!profile.website.trim()) missing.push("公司官网");

  const profileFields: Array<[string, keyof CompanyProfile]> = [
    ["#companyProfileName", "companyName"],
    ["#companyProfileWebsite", "website"],
    ["#companyProfileEmail", "email"],
    ["#companyProfilePhone", "phone"],
    ["#companyProfileAddress", "address"],
    ["#companyProfileProducts", "productSummary"]
  ];
  profileFields.forEach(([selector, key]) => {
    const node = qs<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (!node) return;
    node.value = String(profile[key] || "");
    node.disabled = !hubCanManage;
  });

  const setInput = (selector: string, value: string) => {
    const node = qs<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (!node) return;
    node.value = value;
    node.disabled = !hubCanManage;
  };
  setInput("#bizElevatorPitch", ai.elevatorPitch || "");
  setInput("#bizCompanyIntro", ai.companyIntro || "");
  setInput("#bizCoreAdvantages", (ai.coreAdvantages || []).join("\n"));
  setInput("#bizTargetMarkets", ai.targetMarkets || "");
  setInput("#bizIdealCustomerProfile", ai.idealCustomerProfile || "");
  setInput("#bizExcludedIndustries", ai.excludedIndustries || "");
  setInput("#bizTonePreference", ai.tonePreference || "");

  const badgeEl = qs<HTMLElement>("#companyProfileReadiness");
  if (badgeEl) {
    badgeEl.textContent = missing.length ? `缺 ${missing.length} 项：${missing.join("、")}` : "基础档案完整";
    badgeEl.className = `badge ${missing.length ? "amber" : "green"}`;
  }

  const roBanner = qs<HTMLElement>("#bizReadonlyBanner");
  if (roBanner) roBanner.hidden = hubCanManage;

  const manageIds = [
    "#companyProfileSaveButton",
    "#bizPreprocessButton",
    "#bizDeriveLinesButton",
    "#bizAddLineButton",
    "#bizSaveLinesButton"
  ];
  manageIds.forEach((selector) => {
    const btn = qs<HTMLButtonElement>(selector);
    if (btn) btn.hidden = !hubCanManage;
  });

  const preprocessMeta = qs<HTMLElement>("#bizPreprocessMeta");
  if (preprocessMeta) {
    if (ai.preprocessedSummary?.digestZh || ai.preprocessedSummary?.digestEn) {
      const modeLabel = ai.preprocessedSummary.mode === "ai" ? "AI 智能提炼" : "规则提炼";
      preprocessMeta.innerHTML = `<span class="badge green">${modeLabel}</span> <span class="biz-digest-text">${escapeHtml(ai.preprocessedSummary.digestZh || ai.preprocessedSummary.digestEn)}</span>`;
    } else {
      preprocessMeta.innerHTML = `<span class="badge amber">尚未预加工</span> <span class="biz-digest-text">建议填写公司与产品后点击「AI 智能预加工」，系统将自动浓缩核心卖点并用于分场景路由。</span>`;
    }
  }

  const statBadge = qs<HTMLElement>("#bizCatalogStatsBadge");
  if (statBadge) {
    statBadge.textContent = `产品线 ${ai.productLines.filter((l) => l.enabled).length} 条 · SKU ${hubProductStats.total} 个`;
  }
}

function renderProductLinesEditor() {
  const listEl = qs<HTMLElement>("#bizProductLinesList");
  if (!listEl || !hubAiContext) return;
  const lines = hubAiContext.productLines || [];
  if (!lines.length) {
    listEl.innerHTML = `
      <div class="biz-empty-box">
        <h4>还没有结构化产品线</h4>
        <p>把海量产品归纳成 2–8 条「产品线（适用客户 + 核心卖点）」，AI 才会按客户行业精准挑线推荐，绝不把无关产品塞进破冰和开发信。</p>
        ${hubCanManage ? `<div class="biz-empty-actions">
          <button class="btn primary" type="button" data-biz-derive-inline>从产品目录一键生成产品线</button>
          <button class="btn" type="button" data-biz-add-inline>+ 手动新增产品线</button>
        </div>` : ""}
      </div>
    `;
    qs<HTMLButtonElement>("[data-biz-derive-inline]", listEl)?.addEventListener("click", () => void deriveProductLinesDraft());
    qs<HTMLButtonElement>("[data-biz-add-inline]", listEl)?.addEventListener("click", () => addEmptyProductLine());
    return;
  }

  const disabledAttr = hubCanManage ? "" : "disabled";
  listEl.innerHTML = lines.map((line, index) => `
    <article class="panel biz-line-card ${line.enabled ? "" : "is-disabled"}" data-line-index="${index}">
      <div class="biz-line-head">
        <div class="biz-line-title">
          <span class="badge ${line.enabled ? "green" : ""}">产品线 #${index + 1}</span>
          <strong>${escapeHtml(line.nameZh || line.nameEn || "未命名产品线")}</strong>
        </div>
        <div class="biz-line-actions">
          <label class="biz-switch">
            <input type="checkbox" data-line-field="enabled" ${line.enabled ? "checked" : ""} ${disabledAttr}>
            <span>${line.enabled ? "参与 AI 路由" : "已停用"}</span>
          </label>
          ${hubCanManage ? `<button class="btn danger" type="button" data-line-remove="${index}">移除</button>` : ""}
        </div>
      </div>
      <div class="biz-line-grid">
        <label>
          <span>中文名称</span>
          <input type="text" data-line-field="nameZh" value="${escapeHtml(line.nameZh)}" placeholder="如：建筑铝型材耐候聚酯粉末" ${disabledAttr}>
        </label>
        <label>
          <span>英文名称（开发信 / WhatsApp 优先使用）</span>
          <input type="text" data-line-field="nameEn" value="${escapeHtml(line.nameEn)}" placeholder="如：Architectural Weather-Resistant Polyester Powder" ${disabledAttr}>
        </label>
        <label class="wide">
          <span>适用客户与应用场景（中英文均可，路由核心依据）</span>
          <input type="text" data-line-field="targetScenarios" value="${escapeHtml(line.targetScenarios)}" placeholder="如：铝型材挤压厂、门窗幕墙厂 / aluminum extrusion, architectural profiles, curtain wall" ${disabledAttr}>
        </label>
        <label class="wide">
          <span>核心卖点 / 认证标准</span>
          <input type="text" data-line-field="keyStrengths" value="${escapeHtml(line.keyStrengths)}" placeholder="如：Qualicoat Class 1/2、AAMA 2604、15年户外耐候、批间色差 ΔE<0.5" ${disabledAttr}>
        </label>
        <label>
          <span>匹配关键词（逗号分隔）</span>
          <input type="text" data-line-field="keywords" value="${escapeHtml((line.keywords || []).join(", "))}" placeholder="aluminum, extrusion, profile, 铝型材" ${disabledAttr}>
        </label>
        <label>
          <span>关联产品目录分类（多选用逗号分隔）</span>
          <input type="text" data-line-field="linkedCategories" list="bizCategoryDatalist" value="${escapeHtml((line.linkedCategories || []).join(", "))}" placeholder="${escapeHtml(hubCategories.slice(0, 3).join(", ") || "可选产品分类")}" ${disabledAttr}>
        </label>
      </div>
    </article>
  `).join("");

  const datalist = qs<HTMLDataListElement>("#bizCategoryDatalist");
  if (datalist) {
    datalist.innerHTML = hubCategories.map((cat) => `<option value="${escapeHtml(cat)}"></option>`).join("");
  }

  qsa<HTMLElement>(".biz-line-card", listEl).forEach((card) => {
    const idx = Number(card.dataset.lineIndex);
    const line = hubAiContext?.productLines[idx];
    if (!line) return;
    card.querySelectorAll<HTMLInputElement>("[data-line-field]").forEach((input) => {
      input.addEventListener("input", () => {
        const field = input.dataset.lineField;
        if (!field) return;
        if (field === "enabled") {
          line.enabled = input.checked;
          card.classList.toggle("is-disabled", !line.enabled);
          const span = input.parentElement?.querySelector("span");
          if (span) span.textContent = line.enabled ? "参与 AI 路由" : "已停用";
        } else if (field === "keywords") {
          line.keywords = splitListInput(input.value);
        } else if (field === "linkedCategories") {
          line.linkedCategories = splitListInput(input.value);
        } else if (field === "nameZh" || field === "nameEn" || field === "targetScenarios" || field === "keyStrengths") {
          line[field] = input.value;
          const strong = card.querySelector(".biz-line-title strong");
          if (strong) strong.textContent = line.nameZh || line.nameEn || "未命名产品线";
        }
      });
    });
    qs<HTMLButtonElement>("[data-line-remove]", card)?.addEventListener("click", () => {
      if (!hubAiContext) return;
      hubAiContext.productLines.splice(idx, 1);
      renderProductLinesEditor();
    });
  });
}

function addEmptyProductLine() {
  if (!hubCanManage) return;
  if (!hubAiContext) {
    hubAiContext = readDraftAiContextFromDom();
  }
  hubAiContext.productLines.push({
    id: `pl_new_${Date.now().toString(36)}`,
    nameZh: "",
    nameEn: "",
    targetScenarios: "",
    keyStrengths: "",
    keywords: [],
    linkedCategories: [],
    enabled: true
  });
  renderProductLinesEditor();
}

export async function deriveProductLinesDraft() {
  if (!hubCanManage) return;
  const button = qs<HTMLButtonElement>("#bizDeriveLinesButton");
  setButtonPending(button, true, "按产品目录一键生成产品线", "生成中…");
  try {
    const productSummary = qs<HTMLTextAreaElement>("#companyProfileProducts")?.value.trim() || "";
    const result = await api<{ productLines: BusinessProductLineView[] }>("/api/business-context/derive-lines", {
      method: "POST",
      body: JSON.stringify({ productSummary })
    });
    if (!result.productLines?.length) {
      toast("当前产品目录和主营摘要为空，请先添加产品或手动新增产品线", "error");
      return;
    }
    if (!hubAiContext) hubAiContext = readDraftAiContextFromDom();
    const existingNames = new Set(
      hubAiContext.productLines.map((item) => (item.nameZh || item.nameEn).trim().toLowerCase()).filter(Boolean)
    );
    const additions = result.productLines.filter((item) => {
      const key = (item.nameZh || item.nameEn).trim().toLowerCase();
      return key && !existingNames.has(key);
    });
    hubAiContext.productLines = [...hubAiContext.productLines, ...additions].slice(0, 20);
    renderProductLinesEditor();
    toast(additions.length ? `已追加 ${additions.length} 条产品线草稿，确认后请点击保存` : "产品目录分类均已在当前产品线中");
  } catch (error) {
    toast(error instanceof Error ? error.message : "生成产品线失败", "error");
  } finally {
    setButtonPending(button, false, "按产品目录一键生成产品线", "生成中…");
  }
}

export async function runBusinessAiPreprocess() {
  if (!hubCanManage) return;
  const button = qs<HTMLButtonElement>("#bizPreprocessButton");
  setButtonPending(button, true, "AI 智能预加工提炼", "AI 提炼中…");
  try {
    const draftProfile = readDraftProfileFromDom();
    const draftAi = readDraftAiContextFromDom();
    const result = await api<{ aiContext: TeamBusinessAiContextView; mode: "ai" | "rule"; note: string }>(
      "/api/business-context/preprocess",
      {
        method: "POST",
        body: JSON.stringify({ profile: draftProfile, aiContext: draftAi })
      }
    );
    hubProfile = draftProfile;
    hubAiContext = result.aiContext;
    renderBusinessFormValues();
    renderProductLinesEditor();
    toast(result.note || "预加工完成");
  } catch (error) {
    toast(error instanceof Error ? error.message : "资料预加工失败", "error");
  } finally {
    setButtonPending(button, false, "AI 智能预加工提炼", "AI 提炼中…");
  }
}

export async function saveBusinessHub(triggerButton?: HTMLButtonElement | null) {
  if (!hubCanManage) return;
  const button = triggerButton || qs<HTMLButtonElement>("#companyProfileSaveButton");
  setButtonPending(button, true, "保存企业与产品基座", "保存中…");
  try {
    const draftProfile = readDraftProfileFromDom();
    const draftAi = readDraftAiContextFromDom();
    const syncLetterhead = Boolean(qs<HTMLInputElement>("#bizSyncLetterhead")?.checked);
    const result = await api<{
      profile: CompanyProfile;
      aiContext: TeamBusinessAiContextView;
      checklist: BusinessSetupChecklistView;
      letterheadSynced: boolean;
      canManage: boolean;
    }>("/api/business-context", {
      method: "PUT",
      body: JSON.stringify({
        profile: draftProfile,
        aiContext: draftAi,
        syncLetterhead
      })
    });
    hubProfile = result.profile;
    hubAiContext = result.aiContext;
    hubChecklist = result.checklist;
    hubCanManage = result.canManage;
    syncDevelopmentEmailCompanyProfile(result.profile, result.canManage);
    renderBusinessFormValues();
    renderProductLinesEditor();
    renderDashboardSetupChecklist();
    toast(result.letterheadSynced ? "企业与产品基座已保存，并已同步单据抬头" : "企业与产品基座已保存");
  } catch (error) {
    toast(error instanceof Error ? error.message : "保存失败", "error");
  } finally {
    setButtonPending(button, false, "保存企业与产品基座", "保存中…");
  }
}

export async function runBusinessPreviewTest() {
  const output = qs<HTMLElement>("#bizPreviewResult");
  if (!output) return;
  const sceneSelect = qs<HTMLSelectElement>("#bizPreviewScene");
  const targetInput = qs<HTMLInputElement>("#bizPreviewTargetInput");
  if (sceneSelect) hubPreviewScene = (sceneSelect.value || "research") as BusinessPreviewScene;
  if (targetInput) hubPreviewTargetText = targetInput.value.trim();

  output.innerHTML = `<div class="biz-preview-loading">正在计算当前场景路由结果…</div>`;
  try {
    const result = await api<{
      scene: BusinessPreviewScene;
      budgetChars: number;
      usedChars: number;
      promptBlock: string;
      matchedLineSummary: string;
      matchedLines: Array<{
        id: string;
        nameZh: string;
        nameEn: string;
        targetScenarios?: string;
        score: number;
        matchedTerms: string[];
      }>;
    }>("/api/business-context/preview", {
      method: "POST",
      body: JSON.stringify({
        scene: hubPreviewScene,
        targetText: hubPreviewTargetText,
        draftProfile: readDraftProfileFromDom(),
        draftAiContext: readDraftAiContextFromDom()
      })
    });
    const ratio = result.budgetChars > 0 ? Math.min(100, Math.round((result.usedChars / result.budgetChars) * 100)) : 0;
    const matchBadges = result.matchedLines.length
      ? result.matchedLines.map((item, idx) => {
          const sampleQuery = (item.targetScenarios || item.nameEn || item.nameZh || "").trim();
          const scoreText = item.score > 0
            ? `匹配分 ${item.score}${item.matchedTerms.length ? ` · 命中词：${escapeHtml(item.matchedTerms.join("、"))}` : ""}`
            : "未命中 · 点此按该产品线试测";
          return `
            <button type="button" class="biz-match-chip ${idx === 0 && item.score > 0 ? "is-top" : ""}" data-preview-line-query="${escapeHtml(sampleQuery)}" title="点击把此产品线适用客户填入测试框并刷新预览">
              <b>#${idx + 1} ${escapeHtml(item.nameZh || item.nameEn)}</b>
              <span>${scoreText}</span>
            </button>
          `;
        }).join("")
      : `<span class="badge amber">暂无已启用产品线，当前按默认摘要兜底</span>`;

    output.innerHTML = `
      <div class="biz-preview-meta">
        <div>
          <span>提示词篇幅预算</span>
          <strong>${result.usedChars} / ${result.budgetChars} 字符（${ratio}%）</strong>
          <div class="biz-budget-bar"><i style="width:${ratio}%"></i></div>
        </div>
        <div>
          <span>产品线路由排序（点击任意产品线可切换模拟客户测试）</span>
          <div class="biz-match-list">${matchBadges}</div>
        </div>
      </div>
      <div class="biz-preview-code">
        <div class="biz-preview-code-head">
          <span>实际注入 AI 提示词的紧凑业务上下文（严控上限，不灌入全库垃圾信息）</span>
        </div>
        <pre>${escapeHtml(result.promptBlock || "（尚未填写企业或产品资料，当前注入为空）")}</pre>
      </div>
    `;
    qsa<HTMLButtonElement>("[data-preview-line-query]", output).forEach((btn) => {
      btn.addEventListener("click", () => {
        const query = btn.dataset.previewLineQuery || "";
        if (!query) return;
        if (targetInput) targetInput.value = query;
        hubPreviewTargetText = query;
        void runBusinessPreviewTest();
      });
    });
  } catch (error) {
    output.innerHTML = `<div class="empty-cell">${escapeHtml(error instanceof Error ? error.message : "预览生成失败")}</div>`;
  }
}

export function renderDashboardSetupChecklist() {
  const navBadge = qs<HTMLElement>("#bizNavBadge");
  if (navBadge && hubChecklist) {
    navBadge.hidden = hubChecklist.companyReady && hubChecklist.catalogReady;
  }
  const host = qs<HTMLElement>("#dashboardSetupChecklist");
  if (!host) return;
  const checklist = hubChecklist;
  if (!checklist) {
    host.hidden = true;
    return;
  }
  host.hidden = false;

  if (checklist.allReady && !hubChecklistExpanded) {
    host.className = "panel dp-panel biz-checklist is-ready-collapsed";
    host.innerHTML = `
      <div class="biz-ready-pill">
        <div class="biz-ready-left">
          <span class="badge green">AI 业务基座已就绪 (${checklist.completedCount}/${checklist.totalCount})</span>
          <small>已配置企业档案 · 产品目录 ${checklist.productCount} 个 / 产品线 ${checklist.productLineCount} 条 · AI 引擎可用</small>
        </div>
        <div class="biz-ready-actions">
          <button class="btn" type="button" data-biz-goto="company">管理企业与产品</button>
          <button class="btn" type="button" data-biz-checklist-toggle>展开清单</button>
        </div>
      </div>
    `;
  } else {
    const items = [
      {
        done: checklist.companyReady,
        title: "1. 我方企业档案",
        desc: checklist.companyReady ? "已填写公司名称、官网/简介与主营定位" : "填写公司名称、官网、主营产品与单据抬头信息",
        action: "去填写",
        tab: "company" as const,
        view: "business-hub"
      },
      {
        done: checklist.catalogReady,
        title: "2. 产品线与 SKU 目录",
        desc: checklist.catalogReady
          ? `产品线 ${checklist.productLineCount} 条 / SKU ${checklist.productCount} 个`
          : "建立产品线（适用客户 + 卖点）或录入出口 SKU",
        action: "维护产品",
        tab: "lines" as const,
        view: "business-hub"
      },
      {
        done: checklist.aiPremiseReady,
        title: "3. AI 业务前提与 ICP",
        desc: checklist.aiPremiseReady ? "已设置目标市场、ICP 或核心优势，全系统自动按需注入" : "补充目标市场与理想客户画像，背调与搜客不再跑偏",
        action: "配 AI 前提",
        tab: "company" as const,
        view: "business-hub"
      },
      {
        done: checklist.engineReady,
        title: "4. AI 模型与执行引擎",
        desc: checklist.engineReady ? "AI 模型或本机/VPS Runner 已就绪" : "配置通用 AI / 专职翻译模型，或绑定本机/VPS CLI Runner",
        action: "配 AI 模型",
        tab: null,
        view: "ai-config"
      }
    ];
    host.className = "panel dp-panel biz-checklist";
    host.innerHTML = `
      <div class="biz-checklist-head">
        <div>
          <span class="dp-index">新手启动就绪清单 · ${checklist.completedCount}/${checklist.totalCount}（${checklist.percent}%）</span>
          <h3>先建好「企业与产品」业务基座，AI 背调、搜客、破冰与开发信才会精准</h3>
        </div>
        <div class="biz-ready-actions">
          <button class="btn primary" type="button" data-biz-goto="company">进入企业与产品</button>
          ${checklist.allReady ? `<button class="btn" type="button" data-biz-checklist-toggle>收起清单</button>` : ""}
        </div>
      </div>
      <div class="biz-checklist-grid">
        ${items.map((item) => `
          <div class="biz-step-card ${item.done ? "is-done" : "is-pending"}">
            <div class="biz-step-top">
              <span class="badge ${item.done ? "green" : "amber"}">${item.done ? "已完成" : "待补充"}</span>
              <b>${escapeHtml(item.title)}</b>
            </div>
            <p>${escapeHtml(item.desc)}</p>
            <button class="btn" type="button" data-step-view="${escapeHtml(item.view)}" ${item.tab ? `data-step-tab="${item.tab}"` : ""}>${item.done ? "查看" : item.action}</button>
          </div>
        `).join("")}
      </div>
    `;
  }

  qs<HTMLButtonElement>("[data-biz-checklist-toggle]", host)?.addEventListener("click", () => {
    hubChecklistExpanded = !hubChecklistExpanded;
    renderDashboardSetupChecklist();
  });
  qsa<HTMLButtonElement>("[data-biz-goto]", host).forEach((btn) => {
    btn.addEventListener("click", () => {
      switchBusinessHubTab((btn.dataset.bizGoto || "company") as BusinessHubTab);
    });
  });
  qsa<HTMLButtonElement>("[data-step-view]", host).forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetView = btn.dataset.stepView || "business-hub";
      const targetTab = btn.dataset.stepTab as BusinessHubTab | undefined;
      if (targetView === "business-hub" && targetTab) {
        switchBusinessHubTab(targetTab);
      } else {
        activateNavView(targetView);
      }
    });
  });
}

export async function loadBusinessHub(force = false) {
  if (hubLoaded && !force) {
    renderBusinessFormValues();
    renderProductLinesEditor();
    renderDashboardSetupChecklist();
    syncHubTabUi();
    return;
  }
  if (hubLoading) return hubLoading;
  hubLoading = (async () => {
    try {
      const result = await api<BusinessContextApiResponse>("/api/business-context");
      hubProfile = result.profile;
      hubAiContext = result.aiContext;
      hubProductStats = result.productStats;
      hubCategories = result.categories || [];
      hubChecklist = result.checklist;
      hubCanManage = result.canManage;
      hubLoaded = true;
      syncDevelopmentEmailCompanyProfile(result.profile, result.canManage);
      renderBusinessFormValues();
      renderProductLinesEditor();
      renderDashboardSetupChecklist();
      syncHubTabUi();
    } catch {
    } finally {
      hubLoading = null;
    }
  })();
  return hubLoading;
}

export function bindBusinessHubEvents() {
  if (hubEventsBound) return;
  hubEventsBound = true;
  qsa<HTMLButtonElement>("[data-business-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      const tab = (button.dataset.businessTab || "company") as BusinessHubTab;
      switchBusinessHubTab(tab);
    });
  });
  qs<HTMLButtonElement>("#bizPreprocessButton")?.addEventListener("click", () => void runBusinessAiPreprocess());
  qs<HTMLButtonElement>("#bizDeriveLinesButton")?.addEventListener("click", () => void deriveProductLinesDraft());
  qs<HTMLButtonElement>("#bizAddLineButton")?.addEventListener("click", () => addEmptyProductLine());
  qs<HTMLButtonElement>("#bizSaveLinesButton")?.addEventListener("click", (event) => {
    void saveBusinessHub(event.currentTarget as HTMLButtonElement);
  });
  qs<HTMLButtonElement>("#bizPreviewRunButton")?.addEventListener("click", () => void runBusinessPreviewTest());
  qs<HTMLSelectElement>("#bizPreviewScene")?.addEventListener("change", () => void runBusinessPreviewTest());
  qsa<HTMLButtonElement>("[data-biz-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = qs<HTMLInputElement>("#bizPreviewTargetInput");
      if (input) input.value = btn.dataset.bizPreset || "";
      void runBusinessPreviewTest();
    });
  });
}
