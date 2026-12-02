/**
 * 线索。
 *
 * 由 prototype-api.ts 拆分而来：代码逐字迁移。本模块只包含函数、类型和字面量初始化的状态，
 * 加载期执行的代码（顶层语句与依赖其他变量的初始化）都留在入口 prototype-api.ts，按原顺序执行。
 */
import { activateNavView, closeModal, openBackgroundResearch, openModal, renderProspectList, state } from "../prototype-api";
import {
  type BackgroundResearch, type Customer, type Deal, type DealRecommendation, type Lead, type LeadActivity, type LeadConversionMatch,
  type LeadSourceEvent, type ProcurementContext, type ResearchEngineSource
} from "./models";
import { effectiveResearchSource, engineSourceSelectHtml, ensureAiEngineSettings } from "./ai-engine-settings";
import {
  LEAD_ACTIVITY_LABEL, LEAD_PAGE_SIZE, LEAD_STAGES, LEAD_STATUS_LABEL, LEAD_STATUS_TONE, leadFollowState,
  leadSourceLabel, leadStageTone, refreshDashboardOnly
} from "./dashboard";
import { normalizeWhatsAppPhone, renderCustomers } from "./customers";
import {
  PROSPECT_PAGE_SIZE, bindProcurementContextActions, prospectFilteredRows, prospectRequestId,
  renderProcurementContextPanel
} from "./prospecting";
import { amount, badge, escapeHtml, qs, qsa } from "./shared";
import { countryFlag, isContactDockRowAction, leadContactDockSubject, refreshContactDock, selectLeadForContact } from "./customer-detail";
import { openDecisionMakerLookupModal, openDevelopmentEmail, openInstantCommunicationConversation, openWebsiteInvestigateModal, openWhatsAppForContact, researchButtonIcon, setBackgroundResearchSourceOverride } from "./development-email";
import { bindEmailVerifyControls, emailVerifyControlHtml } from "./email-verification";
import { whatsAppEntryAttrs, whatsAppEntryClass, whatsAppWebLink } from "./whatsapp";
import { api, toast } from "./ui";
import { defaultFutureDate, renderPipeline } from "./deals";

export function renderLeads() {
  const tbody = qs<HTMLElement>("#leadsTableBody");
  const cards = qs<HTMLElement>("#leadMobileList");
  if (!tbody || !cards) return;
  const chipsWrap = qs<HTMLElement>("#leadStageChips");
  const canAssign = canAssignLeads();
  const canAssignAny = canAssignAnyTeamLead();
  const userId = state.user?.id || "";
  const assignableLead = (lead: Lead) => canAssign && (canAssignAny || lead.ownerId === userId || lead.assignedBy === userId);
  const activeLeads = state.leadView === "trash" ? state.leadTrash : state.leads;
  const q = state.leadSearch.trim().toLowerCase();
  const sourceOptions = [...new Set(activeLeads.map(leadSourceLabel))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const sourceSelect = qs<HTMLSelectElement>("#leadSourceFilter");
  if (sourceSelect) {
    const selected = sourceOptions.includes(state.leadSourceFilter) ? state.leadSourceFilter : "all";
    state.leadSourceFilter = selected;
    sourceSelect.innerHTML = `<option value="all">全部来源</option>${sourceOptions.map((source) => `<option value="${escapeHtml(source)}">${escapeHtml(source)}</option>`).join("")}`;
    sourceSelect.value = selected;
  }
  const filtered = activeLeads.filter((lead) => {
    const matchStage = state.leadStageFilter === "all" || lead.stage === state.leadStageFilter;
    const matchIntent = state.leadIntentFilter === "all" || lead.intent === state.leadIntentFilter;
    const matchSource = state.leadSourceFilter === "all" || leadSourceLabel(lead) === state.leadSourceFilter;
    const matchFollow = state.leadFollowFilter === "all" || leadFollowState(lead) === state.leadFollowFilter;
    const matchReply = state.leadReplyFilter === "all" || Boolean(lead.lastEmailReplyAt);
    const haystack = [lead.company, lead.contact, lead.country, lead.email, lead.phone, lead.source, lead.sourceChannel, lead.externalId, lead.inquiryContent]
      .filter(Boolean).join(" ").toLowerCase();
    return matchStage && matchIntent && matchSource && matchFollow && matchReply && (!q || haystack.includes(q));
  });
  const totalPages = Math.max(1, Math.ceil(filtered.length / LEAD_PAGE_SIZE));
  state.leadPage = Math.min(state.leadPage, totalPages);
  const pageRows = filtered.slice((state.leadPage - 1) * LEAD_PAGE_SIZE, state.leadPage * LEAD_PAGE_SIZE);

  if (chipsWrap) {
    const counts = LEAD_STAGES.map((stage) => [stage, activeLeads.filter((lead) => lead.stage === stage).length] as const);
    chipsWrap.innerHTML = `<button class="filter lead-chip ${state.leadStageFilter === "all" ? "active" : ""}" data-lead-stage="all">全部 ${activeLeads.length}</button>` +
      counts.filter(([, count]) => count > 0).map(([stage, count]) => `<button class="filter lead-chip ${state.leadStageFilter === stage ? "active" : ""}" data-lead-stage="${escapeHtml(stage)}">${escapeHtml(stage)} ${count}</button>`).join("");
    qsa<HTMLElement>(".lead-chip", chipsWrap).forEach((chip) => {
      chip.addEventListener("click", () => {
        state.leadStageFilter = chip.dataset.leadStage || "all";
        state.leadPage = 1;
        renderLeads();
      });
    });
  }

  const replyFlag = (lead: { lastEmailReplyAt?: string }) => lead.lastEmailReplyAt
    ? `<span class="lead-reply-flag" title="客户已回复：${escapeHtml(new Date(lead.lastEmailReplyAt).toLocaleString("zh-CN"))}">✉</span>`
    : "";
  const rowActions = (lead: Lead) => {
    const action = (name: string, label: string, style = "") =>
      `<button class="btn tiny ${style}" type="button" data-lead-row-action="${name}" data-lead-row-id="${escapeHtml(lead.id)}">${label}</button>`;
    if (state.leadView === "trash") {
      return action("restore", "恢复") + (lead.convertedCustomerId ? "" : action("permanent", "永久删除", "danger"));
    }
    return (lead.convertedCustomerId ? badge("已转客户", "green") : action("convert", "转为客户", "primary"))
      + (assignableLead(lead) ? action("assign", "指派") : "")
      + action("trash", "删除", "danger subtle");
  };
  const rowCheck = (lead: Lead) =>
    `<input type="checkbox" class="lead-row-check" data-lead-check="${escapeHtml(lead.id)}" ${state.selectedLeadIds.includes(lead.id) ? "checked" : ""} aria-label="选择 ${escapeHtml(lead.company)}" title="勾选加入发信批次">`;
  const contactSummary = (lead: Lead) => {
    const extraCount = lead.extraEmails?.length || 0;
    const emailLabel = lead.email ? `${lead.email}${extraCount ? ` (+${extraCount})` : ""}` : (extraCount ? `${lead.extraEmails![0].email}${extraCount > 1 ? ` (+${extraCount - 1})` : ""}` : "");
    return [lead.contact || "联系人待补充", lead.country || "国家待补充", emailLabel].filter(Boolean).map(escapeHtml).join(" · ");
  };
  tbody.innerHTML = pageRows.length ? pageRows.map((lead) => `<tr data-lead-id="${lead.id}" class="${lead.id === state.selectedLeadId ? "selected" : ""}">
    <td><div class="company">${rowCheck(lead)}${countryFlag(lead.country)}<div class="lead-company-details"><div class="lead-company-title"><button class="lead-name" data-open-lead="${lead.id}">${escapeHtml(lead.company)}</button>${replyFlag(lead)}</div><span class="lead-company-meta">${contactSummary(lead)}</span></div></div></td>
    <td><div class="lead-decision-cell">${badge("意向" + lead.intent, lead.intent === "高" ? "red" : lead.intent === "中" ? "amber" : "gray")}${badge(lead.stage, leadStageTone(lead.stage))}</div></td>
    <td><div class="lead-follow-cell"><b>${escapeHtml(lead.nextFollowAt || "未安排")}</b><span>${leadFollowState(lead) === "overdue" ? "已逾期" : leadFollowState(lead) === "unset" ? "待安排" : "已计划"}</span></div></td>
    <td><div class="lead-source-cell"><b>${escapeHtml(leadSourceLabel(lead))}</b><span>${escapeHtml(lead.sourceCampaign || lead.externalId || "无活动编号")}</span></div></td>
    <td><div class="lead-created-cell"><b>${escapeHtml(formatLeadDate(lead.createdAt))}</b></div></td>
    <td>${badge(state.leadView === "trash" ? "垃圾箱" : (LEAD_STATUS_LABEL[lead.status] || lead.status), state.leadView === "trash" ? "red" : (LEAD_STATUS_TONE[lead.status] || ""))}</td>
    <td><div class="lead-row-actions">${rowActions(lead)}</div></td>
  </tr>`).join("") : `<tr><td colspan="7" class="empty-cell">${state.leadView === "trash" ? "垃圾箱中没有符合条件的线索" : "暂无符合条件的线索"}</td></tr>`;

  cards.innerHTML = pageRows.length ? pageRows.map((lead) => `
    <article class="lead-mobile-card ${lead.id === state.selectedLeadId ? "selected" : ""}" data-lead-id="${lead.id}">
      <span class="lead-mobile-top">${rowCheck(lead)}<button class="lead-name" data-open-lead="${lead.id}">${escapeHtml(lead.company)}</button>${replyFlag(lead)}${badge("意向" + lead.intent, lead.intent === "高" ? "red" : lead.intent === "中" ? "amber" : "gray")}</span>
      <span>${contactSummary(lead)}</span>
      <span class="lead-mobile-meta"><i>${escapeHtml(lead.stage)}</i><i>${escapeHtml(leadSourceLabel(lead))}</i><i>${escapeHtml(lead.nextFollowAt || "待安排跟进")}</i><i>${escapeHtml(formatLeadDate(lead.createdAt))}</i></span>
      <span class="lead-mobile-actions">${rowActions(lead)}</span>
    </article>`).join("") : `<div class="empty-cell">${state.leadView === "trash" ? "垃圾箱中没有符合条件的线索" : "暂无符合条件的线索"}</div>`;

  qsa<HTMLButtonElement>("[data-open-lead]", qs("#leads")!).forEach((button) => button.addEventListener("click", () => {
    const id = button.dataset.openLead || "";
    if (id) void openLead(id);
  }));
  qsa<HTMLElement>("tr[data-lead-id]", tbody).forEach((row) => {
    row.addEventListener("click", (event) => {
      if (isContactDockRowAction(event.target)) return;
      const lead = activeLeads.find((item) => item.id === row.dataset.leadId);
      if (lead) selectLeadForContact(lead);
    });
  });
  qsa<HTMLElement>("[data-lead-id]", cards).forEach((card) => {
    card.addEventListener("click", (event) => {
      if (isContactDockRowAction(event.target)) return;
      const lead = activeLeads.find((item) => item.id === card.dataset.leadId);
      if (lead) selectLeadForContact(lead);
    });
  });
  refreshContactDock("leads", (id) => {
    const lead = [...state.leads, ...state.leadTrash].find((item) => item.id === id);
    return lead ? leadContactDockSubject(lead) : null;
  });
  qsa<HTMLButtonElement>("[data-lead-row-action]", qs("#leads")!).forEach((button) => button.addEventListener("click", () => {
    const lead = activeLeads.find((item) => item.id === button.dataset.leadRowId);
    if (!lead) return;
    const action = button.dataset.leadRowAction;
    if (action === "convert") void openLeadConversion(lead.id);
    if (action === "trash") openLeadTrashModal(lead);
    if (action === "assign") void openLeadAssignModal([lead.id]);
    if (action === "restore") void restoreLead(lead.id);
    if (action === "permanent") openLeadPermanentModal(lead);
  }));
  qsa<HTMLInputElement>(".lead-row-check", qs("#leads")!).forEach((box) => box.addEventListener("change", () => {
    const id = box.dataset.leadCheck || "";
    if (!id) return;
    if (box.checked && !state.selectedLeadIds.includes(id)) state.selectedLeadIds.push(id);
    if (!box.checked) state.selectedLeadIds = state.selectedLeadIds.filter((item) => item !== id);
    qsa<HTMLInputElement>(".lead-row-check").forEach((other) => {
      if (other.dataset.leadCheck === id) other.checked = box.checked;
    });
    const createButton = qs<HTMLButtonElement>("#leadCreateOutreachBatchButton");
    if (createButton) createButton.textContent = state.selectedLeadIds.length ? `✉ 生成发信批次（${state.selectedLeadIds.length}）` : "✉ 生成发信批次";
  }));

  const pagination = qs<HTMLElement>("#leadPagination");
  if (pagination) {
    pagination.innerHTML = `<span>共 ${filtered.length} 条 · 第 ${state.leadPage}/${totalPages} 页</span><div><button class="btn tiny" id="leadPrevPage" ${state.leadPage <= 1 ? "disabled" : ""}>上一页</button><button class="btn tiny" id="leadNextPage" ${state.leadPage >= totalPages ? "disabled" : ""}>下一页</button></div>`;
    qs<HTMLButtonElement>("#leadPrevPage", pagination)?.addEventListener("click", () => { state.leadPage -= 1; renderLeads(); });
    qs<HTMLButtonElement>("#leadNextPage", pagination)?.addEventListener("click", () => { state.leadPage += 1; renderLeads(); });
  }

  qs("#leadActiveTab")?.classList.toggle("active", state.leadView === "active");
  qs("#leadTrashTab")?.classList.toggle("active", state.leadView === "trash");
  const activeCount = qs("#leadActiveCount");
  const trashCount = qs("#leadTrashCount");
  if (activeCount) activeCount.textContent = String(state.leads.length);
  if (trashCount) trashCount.textContent = String(state.leadTrash.length);
}

export async function openLead(id: string) {
  state.selectedLeadId = id;
  qsa<HTMLElement>("#leadsTableBody tr[data-lead-id]").forEach((row) => row.classList.toggle("selected", row.dataset.leadId === id));
  const drawer = qs<HTMLElement>("#leadDrawer");
  if (!drawer) return;
  drawer.classList.add("open");
  qs("#leadDrawerBackdrop")?.classList.add("active");
  document.body.classList.add("lead-drawer-open");
  drawer.innerHTML = `<div class="drawer-head"><div><h2>加载中…</h2></div></div>`;
  try {
    const data = await api<{
      lead: Lead;
      activities: LeadActivity[];
      sourceEvents: LeadSourceEvent[];
      procurement: ProcurementContext;
    }>(`/api/leads/${id}`);
    renderLeadDrawer(
      data.lead,
      data.activities,
      data.sourceEvents || [],
      data.procurement
    );
  } catch (error) {
    drawer.innerHTML = `<div class="drawer-head"><div><h2>加载失败</h2><p>${escapeHtml(error instanceof Error ? error.message : "")}</p></div><button class="btn icon-only" id="leadDrawerClose" title="关闭">×</button></div>`;
    qs("#leadDrawerClose", drawer)?.addEventListener("click", closeLeadDrawer);
  }
}

export function closeLeadDrawer() {
  qs("#leadDrawer")?.classList.remove("open");
  qs("#leadDrawerBackdrop")?.classList.remove("active");
  document.body.classList.remove("lead-drawer-open");
}

export function formatLeadDate(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function sourceTypeText(value?: string) {
  const labels: Record<string, string> = { outbound: "主动开发", inbound: "主动询盘", offline: "线下活动", referral: "转介绍", import: "批量导入" };
  return labels[value || ""] || value || "未标注";
}

function leadWebsiteUrl(lead: Pick<Lead, "sourceUrl" | "company">, sourceEvent?: LeadSourceEvent) {
  const candidates = [lead.sourceUrl, sourceEvent?.sourceUrl, lead.company];
  for (const raw of candidates) {
    const value = String(raw || "").trim();
    if (!value) continue;
    const url = /^https?:\/\//iu.test(value)
      ? value
      : /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:\/[^\s]*)?$/iu.test(value)
        ? `https://${value}`
        : "";
    if (!url) continue;
    try {
      const parsed = new URL(url);
      if (["http:", "https:"].includes(parsed.protocol) && parsed.hostname.includes(".")) return parsed.toString();
    } catch {
      continue;
    }
  }
  return "";
}

function renderLeadDrawer(
  lead: Lead,
  activities: LeadActivity[],
  sourceEvents: LeadSourceEvent[],
  procurement?: ProcurementContext
) {
  const drawer = qs<HTMLElement>("#leadDrawer");
  if (!drawer) return;
  const sourceProspect = state.websiteOpportunities.find((item) => item.leadId === lead.id);
  const inTrash = Boolean(lead.deletedAt);
  const sourceEvent = sourceEvents[0];
  const website = leadWebsiteUrl(lead, sourceEvent);
  const rawWaPhone = lead.whatsapp || lead.phone || "";
  const leadWaPhone = normalizeWhatsAppPhone(rawWaPhone, lead.country || "");
  const fields: Array<[string, string, boolean?]> = [
    ["公司官网", website || "—", Boolean(website)],
    ["联系人", lead.contact || "—"], ["国家/地区", lead.country || "—"], ["邮箱", lead.email || "—"],
    ["电话", lead.phone || "—"], ["WhatsApp", leadWaPhone || lead.whatsapp || "—"], ["微信", lead.wechat || "—"], ["预估金额", amount(lead.estimatedAmount || 0)]
  ];
  const sourceFields: Array<[string, string]> = [
    ["来源类型", sourceTypeText(sourceEvent?.sourceType || lead.sourceType)],
    ["来源渠道", sourceEvent?.channel || lead.sourceChannel || lead.source || "—"],
    ["来源活动", sourceEvent?.campaign || lead.sourceCampaign || "—"],
    ["外部编号", sourceEvent?.externalId || lead.externalId || "—"],
    ["来源地址", sourceEvent?.sourceUrl || lead.sourceUrl || "—"],
    ["平台发生时间", formatLeadDate(sourceEvent?.occurredAt)],
    ["系统接收时间", formatLeadDate(sourceEvent?.receivedAt || lead.createdAt)]
  ];
  const dedupeBasis = sourceEvent?.externalId
    ? `按业务员 + ${sourceEvent.channel} + ${sourceEvent.externalId} 去重`
    : "未提供平台外部编号，本次以系统线索编号留档";
  const currentSource = effectiveResearchSource();
  drawer.innerHTML = `
    <div class="drawer-head">
      <div><h2>${escapeHtml(lead.company)}</h2><p>${escapeHtml(lead.country || "—")} · ${escapeHtml(lead.contact || "—")}</p></div>
      <div class="lead-drawer-head-actions">${inTrash ? "" : `<button class="${whatsAppEntryClass(rawWaPhone, "btn", lead.country || "")}" id="leadWhatsAppButton" ${whatsAppEntryAttrs(rawWaPhone, "该线索未维护电话 / WhatsApp 号码，补齐后再联系", lead.country || "")}>WhatsApp</button><button class="btn" id="leadDevelopmentEmailButton">写开发信</button><button class="btn primary ai-entry-button" id="leadAiResearchButton">${researchButtonIcon()}背景调查</button>`}${badge(inTrash ? "垃圾箱" : (LEAD_STATUS_LABEL[lead.status] || lead.status), inTrash ? "red" : (LEAD_STATUS_TONE[lead.status] || ""))}<button class="btn icon-only" id="leadDrawerClose" title="关闭">×</button></div>
    </div>
    ${lead.remark ? `<p class="lead-remark">${escapeHtml(lead.remark)}</p>` : ""}
    ${inTrash ? `
      <div class="lead-delete-audit">
        <div><span>删除原因</span><b>${escapeHtml(lead.deletedReason || "未填写")}</b></div>
        <div><span>删除时间</span><b>${escapeHtml(formatLeadDate(lead.deletedAt))}</b></div>
        <div><span>操作账号</span><b>${escapeHtml(lead.deletedBy || "—")}</b></div>
        <div><span>计划清理</span><b>${escapeHtml(formatLeadDate(lead.purgeAt))}</b></div>
      </div>
      <div class="lead-drawer-actions"><button class="btn primary" id="leadRestoreButton">恢复线索</button>${lead.convertedCustomerId ? `<span class="lead-retention-note">关联客户和商机仍在使用，不能永久删除来源记录</span>` : `<button class="btn danger" id="leadPermanentButton">永久删除</button>`}</div>
    ` : `
      <div class="lead-compose">
        <select id="leadNoteType"><option value="call">电话</option><option value="wechat">微信</option><option value="whatsapp">WhatsApp</option><option value="linkedin">LinkedIn</option><option value="email">邮件</option><option value="meeting">会面</option><option value="note">备注</option></select>
        <input id="leadNoteInput" placeholder="填写本次跟进内容" />
        <input id="leadNoteNext" placeholder="下次跟进时间（可选）" />
        <button class="btn primary" id="leadNoteButton">记录跟进</button>
      </div>
      <div class="lead-drawer-actions">
        <label>阶段<select id="leadStageSelect">${LEAD_STAGES.map((stage) => `<option ${stage === lead.stage ? "selected" : ""}>${stage}</option>`).join("")}</select></label>
        <div>
          ${lead.convertedCustomerId
            ? `${badge("已转客户", "green")}${lead.convertedDealId ? badge("已建商机", "green") : ""}`
            : `<button class="btn primary" id="leadConvertButton">转为客户</button>`}
          <button class="btn danger subtle" id="leadTrashButton">移入垃圾箱</button>
          ${sourceProspect ? `<button class="btn" id="leadBackToProspectButton">返回来源候选</button>` : ""}
        </div>
      </div>
    `}
    ${sourceProspect ? renderProcurementContextPanel(procurement, sourceProspect) : ""}
    ${inTrash ? "" : `
    <section class="lead-detail-section" id="leadResearchSection">
      <div class="lead-section-head">
        <h3>背景调查</h3>
        <div class="inline-actions">
          ${engineSourceSelectHtml("leadDrawerResearchSource", "research", currentSource)}
          <button class="btn tiny primary" type="button" id="leadDrawerRunResearchButton">开始调查</button>
          ${website ? `<button class="btn tiny" type="button" id="leadDrawerProbeInvestigateButton" title="重新探测官网并执行背调">探测官网</button>` : ""}
        </div>
      </div>
      <div id="leadDrawerResearchBody" class="lead-dev-email-loading">正在读取历史背调记录…</div>
    </section>`}
    <section class="lead-detail-section"><div class="lead-section-head"><h3>联系与需求</h3>${inTrash ? "" : `<div class="inline-actions"><button class="btn tiny" type="button" id="leadLookupDecisionMakerButton">查决策人邮箱</button><button class="btn tiny" type="button" id="leadEditContactButton">编辑基础与联系方式</button></div>`}</div><div class="info-grid">${fields.map(([label, value, isLink]) => `<div class="info"><span>${label}</span><b>${isLink ? `<a href="${escapeHtml(value)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>` : escapeHtml(value)}</b></div>`).join("")}</div>
    ${(() => {
      const allEmails: Array<{ email: string; isPrimary: boolean; name?: string; title?: string; source?: string; bouncedAt?: string }> = [
        ...(lead.email ? [{ email: lead.email, isPrimary: true }] : []),
        ...(lead.extraEmails || []).map((item) => ({ ...item, isPrimary: false }))
      ];
      if (!allEmails.length) return "";
      return `<div class="lead-emails-panel" style="margin-top:10px;border-top:1px solid var(--line-soft,#eef1f6);padding-top:10px">
        <div style="font-size:12px;color:var(--text-2,#666);margin-bottom:6px">已保存邮箱（共 ${allEmails.length} 个，支持验证真伪与切换主邮箱）</div>
        <div style="display:flex;flex-direction:column;gap:6px">${allEmails.map((entry) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 8px;border:1px solid var(--line,#e2e8f0);border-radius:8px;font-size:12.5px">
            <div style="min-width:0">
              <b>${escapeHtml(entry.email)}</b>
              ${entry.isPrimary ? badge("主邮箱", "green") : badge("备用", "gray")}
              ${entry.bouncedAt ? badge("已退信", "red") : ""}
              ${entry.name || entry.title || entry.source ? `<small style="display:block;color:var(--text-2,#666)">${escapeHtml([entry.name, entry.title, entry.source].filter(Boolean).join(" · "))}</small>` : ""}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              ${emailVerifyControlHtml(entry.email)}
              ${!inTrash && !entry.isPrimary ? `<button class="btn tiny" type="button" data-lead-promote-email="${escapeHtml(entry.email)}">设为主邮箱</button><button class="btn tiny danger subtle" type="button" data-lead-remove-email="${escapeHtml(entry.email)}">移除</button>` : ""}
            </div>
          </div>`).join("")}</div>
      </div>`;
    })()}
    </section>
    <section class="lead-detail-section lead-inquiry-section"><div class="lead-section-head"><h3>询盘内容</h3><span>保存客户发来的原始需求，和内部备注分开管理</span></div><textarea id="leadInquiryContentInput" rows="7" placeholder="粘贴客户发来的询盘、邮件或平台留言">${escapeHtml(lead.inquiryContent || "")}</textarea><div class="lead-section-actions"><button class="btn" id="leadInquiryContentSaveButton">保存询盘内容</button></div></section>
    <section class="lead-detail-section">
      <h3>来源证据</h3>
      <div class="info-grid">${sourceFields.map(([label, value]) => `<div class="info"><span>${label}</span><b>${escapeHtml(value)}</b></div>`).join("")}</div>
      <div class="lead-dedupe"><span>去重依据</span><b>${escapeHtml(dedupeBasis)}</b><small>同一业务员、同一平台渠道和同一外部编号会复用原线索；不同业务员数据相互隔离。</small></div>
      ${sourceEvent?.rawPayload ? `<details class="lead-raw-payload"><summary>查看平台原始载荷</summary><pre>${escapeHtml(sourceEvent.rawPayload)}</pre></details>` : ""}
    </section>
    <section class="lead-detail-section" id="leadDevEmailSection">
      <div class="lead-section-head"><h3>开发信历史</h3><span>发出去的每一封、打开与回复</span></div>
      <div class="lead-dev-email-loading">正在读取开发信记录…</div>
    </section>
    <section class="lead-detail-section"><h3>跟进记录</h3>
    <div class="timeline">
      ${activities.length ? activities.map((activity) => `<div class="timeline-item"><b>${LEAD_ACTIVITY_LABEL[activity.type] || activity.type}</b><span>${escapeHtml(activity.content)}</span><small>${new Date(activity.createdAt).toLocaleString("zh-CN")}${activity.nextFollowAt ? " · 下次：" + escapeHtml(activity.nextFollowAt) : ""}</small></div>`).join("") : `<div class="timeline-item"><span>暂无跟进记录</span></div>`}
    </div></section>`;

  qs("#leadDrawerClose", drawer)?.addEventListener("click", closeLeadDrawer);
  qs<HTMLButtonElement>("#leadWhatsAppButton", drawer)?.addEventListener("click", () => {
    openLeadWhatsAppModal(lead);
  });
  qs<HTMLButtonElement>("#leadDevelopmentEmailButton", drawer)?.addEventListener("click", () => openDevelopmentEmail("lead", lead.id, lead.company, "leads", lead.whatsapp || lead.phone || "", lead.country || ""));
  qs<HTMLButtonElement>("#leadEditContactButton", drawer)?.addEventListener("click", () => openLeadContactModal(lead, website));
  qs<HTMLButtonElement>("#leadLookupDecisionMakerButton", drawer)?.addEventListener("click", () => {
    openDecisionMakerLookupModal({
      entityType: "lead",
      entityId: lead.id,
      company: lead.company,
      domain: website || (lead.email?.split("@")[1] || ""),
      contactName: lead.contact || "",
      onSaved: async () => { await openLead(lead.id); }
    });
  });
  qsa<HTMLButtonElement>("[data-lead-promote-email]", drawer).forEach((btn) => btn.addEventListener("click", async () => {
    const targetEmail = btn.dataset.leadPromoteEmail || "";
    if (!targetEmail) return;
    const prevPrimary = lead.email || "";
    const remaining = (lead.extraEmails || []).filter((item) => item.email.toLowerCase() !== targetEmail.toLowerCase());
    if (prevPrimary && prevPrimary.toLowerCase() !== targetEmail.toLowerCase()) {
      remaining.unshift({ email: prevPrimary, source: "原主邮箱" });
    }
    try {
      await api(`/api/leads/${encodeURIComponent(lead.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ email: targetEmail, extraEmails: remaining })
      });
      await reloadLeads();
      await openLead(lead.id);
      toast(`已将 ${targetEmail} 设为主邮箱`, "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "切换主邮箱失败", "error");
    }
  }));
  qsa<HTMLButtonElement>("[data-lead-remove-email]", drawer).forEach((btn) => btn.addEventListener("click", async () => {
    const targetEmail = btn.dataset.leadRemoveEmail || "";
    if (!targetEmail) return;
    const remaining = (lead.extraEmails || []).filter((item) => item.email.toLowerCase() !== targetEmail.toLowerCase());
    try {
      await api(`/api/leads/${encodeURIComponent(lead.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ extraEmails: remaining })
      });
      await reloadLeads();
      await openLead(lead.id);
      toast(`已移除备用邮箱 ${targetEmail}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : "移除失败", "error");
    }
  }));
  void bindEmailVerifyControls(drawer);
  qs<HTMLButtonElement>("#leadAiResearchButton", drawer)?.addEventListener("click", () => openBackgroundResearch("lead", lead.id, lead.company, "leads"));
  qs<HTMLSelectElement>("#leadDrawerResearchSource", drawer)?.addEventListener("change", (event) => {
    setBackgroundResearchSourceOverride((event.currentTarget as HTMLSelectElement).value as ResearchEngineSource);
  });
  qs<HTMLButtonElement>("#leadDrawerRunResearchButton", drawer)?.addEventListener("click", () => {
    const selected = (qs<HTMLSelectElement>("#leadDrawerResearchSource", drawer)?.value || effectiveResearchSource()) as ResearchEngineSource;
    setBackgroundResearchSourceOverride(selected);
    openBackgroundResearch("lead", lead.id, lead.company, "leads", { forceRun: true, source: selected });
  });
  qs<HTMLButtonElement>("#leadDrawerProbeInvestigateButton", drawer)?.addEventListener("click", () => {
    const selected = (qs<HTMLSelectElement>("#leadDrawerResearchSource", drawer)?.value || effectiveResearchSource()) as ResearchEngineSource;
    openWebsiteInvestigateModal({ url: website, country: lead.country || "", target: "lead", source: selected });
  });
  qs<HTMLSelectElement>("#leadStageSelect", drawer)?.addEventListener("change", (event) => {
    void changeLeadStage(lead.id, (event.target as HTMLSelectElement).value);
  });
  qs<HTMLButtonElement>("#leadConvertButton", drawer)?.addEventListener("click", () => void openLeadConversion(lead.id));
  qs<HTMLButtonElement>("#leadNoteButton", drawer)?.addEventListener("click", () => void addLeadActivity(lead.id));
  qs<HTMLButtonElement>("#leadInquiryContentSaveButton", drawer)?.addEventListener("click", () => void saveLeadInquiryContent(lead.id));
  qs<HTMLButtonElement>("#leadTrashButton", drawer)?.addEventListener("click", () => openLeadTrashModal(lead));
  qs<HTMLButtonElement>("#leadRestoreButton", drawer)?.addEventListener("click", () => void restoreLead(lead.id));
  qs<HTMLButtonElement>("#leadPermanentButton", drawer)?.addEventListener("click", () => openLeadPermanentModal(lead));
  qs<HTMLButtonElement>("#leadBackToProspectButton", drawer)?.addEventListener("click", () => {
    if (!sourceProspect) return;
    state.selectedProspectId = sourceProspect.id;
    state.prospectFilter = "all";
    const index = prospectFilteredRows().findIndex((item) => item.id === sourceProspect.id);
    state.prospectPage = index >= 0 ? Math.floor(index / PROSPECT_PAGE_SIZE) + 1 : 1;
    activateNavView("prospect-list", renderProspectList);
  });
  if (sourceProspect) {
    bindProcurementContextActions(drawer, sourceProspect, procurement);
  }
  if (!inTrash) void loadLeadResearchHistory(lead);
  void loadLeadDevEmailHistory(lead);
}

async function loadLeadResearchHistory(lead: Lead) {
  const box = qs<HTMLElement>("#leadDrawerResearchBody");
  if (!box) return;
  try {
    await ensureAiEngineSettings();
    const select = qs<HTMLSelectElement>("#leadDrawerResearchSource");
    if (select && select.isConnected) select.value = effectiveResearchSource();
    const [data, taskRes] = await Promise.all([
      api<{
        research: BackgroundResearch | null;
        completedAt: string | null;
        engine: string;
      }>(`/api/ai-background-research/lead/${encodeURIComponent(lead.id)}`),
      api<{ tasks: Array<{ status: string; stageText: string; probeEmails?: string[] }> }>(
        `/api/website-investigate/tasks?entityType=lead&entityId=${encodeURIComponent(lead.id)}`
      ).catch(() => ({ tasks: [] }))
    ]);
    if (!box.isConnected || state.selectedLeadId !== lead.id) return;
    const runningTask = taskRes.tasks.find((item) => ["queued", "probing", "researching"].includes(item.status));
    const runningBadge = runningTask?.status === "queued"
      ? badge("排队等待中", "amber")
      : badge("后台调查中", "blue");
    const runningBanner = runningTask
      ? `<div class="lead-research-summary-card" style="margin-bottom:8px;border-color:#93c5fd;background:#eff6ff">
          <div class="lead-research-summary-head">${runningBadge}<b>${escapeHtml(runningTask.stageText)}</b></div>
          <div class="inline-actions"><button class="btn tiny" type="button" id="leadDrawerRefreshResearchButton">刷新进度</button></div>
        </div>`
      : "";
    if (runningTask) {
      // 后台任务尚未完成时自动定时刷新一次排队位置与结果，避免用户误以为卡住
      window.setTimeout(() => {
        if (box.isConnected && state.selectedLeadId === lead.id) {
          void loadLeadResearchHistory(lead);
        }
      }, 5_000);
    }
    if (!data.research) {
      box.innerHTML = runningBanner || `<div class="lead-dev-email-empty">暂无已保存背调记录。选择上方调查方式后点「开始调查」即可自动留档。</div>`;
      qs<HTMLButtonElement>("#leadDrawerRefreshResearchButton", box)?.addEventListener("click", () => void openLead(lead.id));
      return;
    }
    const report = data.research;
    const tone = report.score >= 78 ? "green" : report.score >= 60 ? "amber" : "red";
    box.innerHTML = `${runningBanner}
      <div class="lead-research-summary-card">
        <div class="lead-research-summary-head">
          ${badge(`可信度 ${report.score}`, tone)}
          <b>${escapeHtml(report.verdict || "已完成背调")}</b>
          <small>${escapeHtml(report.engine || data.engine || "")} · ${escapeHtml(formatLeadDate(report.completedAt || data.completedAt || ""))}</small>
        </div>
        <p>${escapeHtml(report.summary || "")}</p>
        <div class="inline-actions">
          <button class="btn tiny primary" type="button" id="leadDrawerViewResearchButton">审阅完整报告 / 调整写回</button>
        </div>
      </div>`;
    qs<HTMLButtonElement>("#leadDrawerRefreshResearchButton", box)?.addEventListener("click", () => void openLead(lead.id));
    qs<HTMLButtonElement>("#leadDrawerViewResearchButton", box)?.addEventListener("click", () => {
      openBackgroundResearch("lead", lead.id, lead.company, "leads", { forceRun: false });
    });
  } catch {
    if (!box.isConnected || state.selectedLeadId !== lead.id) return;
    box.innerHTML = `<div class="lead-dev-email-empty">选择调查方式后点「开始调查」发起背景调查。</div>`;
  }
}

// ── 线索抽屉里的「开发信历史」：与客户详情同一口径（/api/outreach-journey）──
interface LeadDevEmailLite {
  subject: string;
  sentAt: string;
  openCount: number;
  clickCount: number;
  repliedAt: string;
  bouncedAt: string;
  dispatchStatus: string;
}
interface LeadDevEmailView {
  emails: LeadDevEmailLite[];
  stats: { outboundCount: number; replyCount: number; openCount: number; clickCount: number; bounceCount: number };
}

async function loadLeadDevEmailHistory(lead: Lead) {
  const box = qs<HTMLElement>("#leadDevEmailSection");
  if (!box) return;
  if (!lead.email) {
    box.innerHTML = `<div class="lead-section-head"><h3>开发信历史</h3><span>补齐邮箱后就能发开发信</span></div>
      <div class="lead-dev-email-empty">这条线索还没有邮箱，发出第一封后打开与回复会记在这里。</div>`;
    return;
  }
  try {
    const view = await api<LeadDevEmailView>(
      `/api/outreach-journey?entityType=lead&entityId=${encodeURIComponent(lead.id)}`
    );
    if (!box.isConnected || state.selectedLeadId !== lead.id) return;
    const stats = view.stats;
    const emails = (view.emails || []).slice().reverse();
    const hasTracked = (stats.outboundCount || 0) > 0;
    box.innerHTML = `<div class="lead-section-head"><h3>开发信历史</h3><span>发出去的每一封、打开与回复</span></div>
      ${hasTracked ? `<div class="lead-dev-email-summary">
        <span><small>已发</small><b>${stats.outboundCount} 封</b></span>
        <span class="is-open"><small>打开</small><b>${stats.openCount || 0} 次</b></span>
        <span class="is-reply"><small>回复</small><b>${stats.replyCount || 0} 条</b></span>
        <span><small>点击</small><b>${stats.clickCount || 0} 次</b></span>
        ${stats.bounceCount ? `<span class="is-bad"><small>退信</small><b>${stats.bounceCount} 封</b></span>` : ""}
      </div>` : ""}
      ${emails.length ? `<div class="lead-dev-email-list">${emails.slice(0, 6).map((email) => {
        const flags = [
          email.openCount ? badge(`打开 ${email.openCount}`, "blue") : "",
          email.clickCount ? badge(`点击 ${email.clickCount}`, "blue") : "",
          email.repliedAt ? badge("已回复", "green") : "",
          email.bouncedAt ? badge("已退信", "red") : "",
          email.dispatchStatus && email.dispatchStatus !== "sent" ? badge("结果待确认", "amber") : ""
        ].filter(Boolean).join("");
        return `<div class="lead-dev-email-row">
          <b>${escapeHtml(email.subject || "(无主题)")}</b>
          <small>${escapeHtml(formatLeadDate(email.sentAt))}</small>
          <span>${flags}</span>
        </div>`;
      }).join("")}</div>` : `<div class="lead-dev-email-empty">还没有发过开发信。点右上角「写开发信」发出第一封，打开与回复会记在这里。</div>`}`;
  } catch (error) {
    if (!box.isConnected || state.selectedLeadId !== lead.id) return;
    const message = error instanceof Error ? error.message : "开发信历史加载失败";
    box.innerHTML = `<div class="lead-section-head"><h3>开发信历史</h3></div>
      <div class="lead-dev-email-empty">${escapeHtml(message)}</div>`;
  }
}

export async function reloadLeads() {
  const [active, trash] = await Promise.all([
    api<{ leads: Lead[] }>("/api/leads"),
    api<{ leads: Lead[] }>("/api/leads?trash=true")
  ]);
  state.leads = active.leads;
  state.leadTrash = trash.leads;
  renderLeads();
  await refreshDashboardOnly();
}

// ── 线索指派（上级 → 员工） ────────────────────────────────────────────────

const LEAD_ROLE_LABEL: Record<string, string> = {
  sales: "业务员",
  manager: "主管",
  admin: "管理员",
  super_admin: "平台管理员"
};

/**
 * 当前账号能否指派线索。
 * legacy 角色走 role 判断，IAM 走能力快照——两条路后端都是同一个 `lead.assign` 权限码。
 */
export function canAssignLeads() {
  const user = state.user;
  if (!user) return false;
  if (state.iamCapabilities) return Boolean(state.iamCapabilities.permissions["lead.assign"]?.length);
  if (user.iamPermissions) return Boolean(user.iamPermissions["lead.assign"]?.length);
  return user.role === "admin" || user.role === "manager";
}

/**
 * 是否属于「上级」口径（能指派本团队任意线索）。
 * 与后端 `isSupervisorAssigner` 同口径：legacy admin/manager，或 IAM 授权范围不是 self。
 */
export function canAssignAnyTeamLead() {
  const user = state.user;
  if (!user || !canAssignLeads()) return false;
  const scopes = state.iamCapabilities?.permissions["lead.assign"] || user.iamPermissions?.["lead.assign"];
  if (scopes?.length) return scopes.some((scope) => scope !== "self");
  return user.role === "admin" || user.role === "manager";
}

interface LeadAssignMember {
  id: string;
  name: string;
  role: string;
}

interface LeadAssignmentRow {
  leadId: string;
  company: string;
  country: string;
  stage: string;
  status: string;
  ownerId: string;
  ownerName: string;
  fromOwnerName: string;
  assignedByName: string;
  assignedAt: string;
  note: string;
}

function assignmentTimeText(value: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

/** 打开指派弹窗；leadIds 多条时走批量接口 */
export async function openLeadAssignModal(leadIds: string[], presetAssignee = "") {
  if (!canAssignLeads()) {
    toast("没有指派线索的权限", "error");
    return;
  }
  if (!leadIds.length) {
    toast("先勾选要指派的线索", "error");
    return;
  }
  let members: LeadAssignMember[] = [];
  try {
    const result = await api<{ members: LeadAssignMember[] }>("/api/leads/assignable-members");
    members = result.members;
  } catch (error) {
    toast(error instanceof Error ? error.message : "可指派员工读取失败", "error");
    return;
  }
  if (!members.length) {
    toast("团队里没有可指派的在职员工", "error");
    return;
  }
  const bulk = leadIds.length > 1;
  openModal(bulk ? `指派 ${leadIds.length} 条线索` : "指派线索", `
    <div class="form-grid">
      <div class="form-field full"><label>指派给</label><select id="leadAssignTarget">${members.map((item) => `<option value="${item.id}" ${item.id === presetAssignee ? "selected" : ""}>${escapeHtml(item.name)} · ${escapeHtml(LEAD_ROLE_LABEL[item.role] || item.role)}</option>`).join("")}<option value="${escapeHtml(state.user?.id || "")}" ${presetAssignee === state.user?.id ? "selected" : ""}>我自己 · 收回名下</option></select><small class="form-hint">接收人须为本团队在职员工；确认后线索负责人立即变更，原负责人可在跟进记录里看到指派留痕。</small></div>
      <div class="form-field full"><label>备注（可选）</label><input id="leadAssignNote" maxlength="500" placeholder="例如：德国区优先跟进 / 展会名单"></div>
    </div>
  `, `<button class="btn" data-modal-close>取消</button><button class="btn primary" id="leadAssignConfirm">确认指派</button>`);
  qsa("[data-modal-close]").forEach((node) => node.addEventListener("click", closeModal));
  qs<HTMLButtonElement>("#leadAssignConfirm")?.addEventListener("click", async () => {
    const button = qs<HTMLButtonElement>("#leadAssignConfirm");
    if (button?.disabled) return;
    const toOwnerId = qs<HTMLSelectElement>("#leadAssignTarget")?.value || "";
    const note = qs<HTMLInputElement>("#leadAssignNote")?.value.trim() || "";
    if (!toOwnerId) {
      toast("请选择接收人", "error");
      return;
    }
    if (button) {
      button.disabled = true;
      button.textContent = "指派中…";
    }
    try {
      if (bulk) {
        const result = await api<{ assigned: string[]; skipped: Array<{ leadId: string; reason: string }> }>("/api/leads/bulk-assign", {
          method: "POST",
          body: JSON.stringify({ ids: leadIds, toOwnerId, note })
        });
        toast(
          result.skipped.length
            ? `已指派 ${result.assigned.length} 条，${result.skipped.length} 条未处理：${result.skipped[0].reason}`
            : `已指派 ${result.assigned.length} 条线索`,
          result.skipped.length ? "warn" : "ok"
        );
      } else {
        const result = await api<{ message: string }>(`/api/leads/${encodeURIComponent(leadIds[0])}/assign`, {
          method: "POST",
          body: JSON.stringify({ toOwnerId, note })
        });
        toast(result.message);
      }
      closeModal();
      state.selectedLeadIds = [];
      await reloadLeads();
    } catch (error) {
      toast(error instanceof Error ? error.message : "指派失败", "error");
      if (button) {
        button.disabled = false;
        button.textContent = "确认指派";
      }
    }
  });
}

/** 指派一览：当前账号有权看到的指派记录，支持逐条改派 */
export async function openLeadAssignmentsModal() {
  if (!canAssignLeads()) {
    toast("没有查看线索指派的权限", "error");
    return;
  }
  let rows: LeadAssignmentRow[] = [];
  try {
    const result = await api<{ assignments: LeadAssignmentRow[] }>("/api/leads/assignments");
    rows = result.assignments;
  } catch (error) {
    toast(error instanceof Error ? error.message : "指派记录读取失败", "error");
    return;
  }
  openModal("线索指派一览", `
    <div class="lead-assignment-summary">共 ${rows.length} 条指派记录 · 改派会保留历史留痕</div>
    <div class="table-wrap lead-assignment-table-wrap">
      <table style="min-width:0">
        <thead><tr><th>线索</th><th>原负责人</th><th>现负责人</th><th>指派人</th><th>指派时间</th><th>备注</th><th>操作</th></tr></thead>
        <tbody>${rows.length ? rows.map((row) => `<tr>
          <td><button class="lead-name" data-open-assigned-lead="${escapeHtml(row.leadId)}">${escapeHtml(row.company)}</button><small>${escapeHtml(row.country || "国家待补充")} · ${escapeHtml(row.stage || "阶段待定")}</small></td>
          <td>${escapeHtml(row.fromOwnerName || "未分配")}</td>
          <td><b>${escapeHtml(row.ownerName)}</b></td>
          <td>${escapeHtml(row.assignedByName || "—")}</td>
          <td>${escapeHtml(assignmentTimeText(row.assignedAt))}</td>
          <td>${escapeHtml(row.note || "—")}</td>
          <td><button class="btn tiny" type="button" data-reassign-lead="${escapeHtml(row.leadId)}" data-reassign-owner="${escapeHtml(row.ownerId)}">改派</button></td>
        </tr>`).join("") : `<tr><td colspan="7" class="empty-cell">还没有指派记录。在线索列表里勾选线索后点「指派」即可。</td></tr>`}</tbody>
      </table>
    </div>
  `, `<button class="btn" data-modal-close>关闭</button>`);
  qs("#appModal .modal")?.classList.add("lead-assignment-modal");
  qsa("[data-modal-close]").forEach((node) => node.addEventListener("click", closeModal));
  qsa<HTMLButtonElement>("[data-reassign-lead]").forEach((button) => button.addEventListener("click", () => {
    void openLeadAssignModal([button.dataset.reassignLead || ""], button.dataset.reassignOwner || "");
  }));
  qsa<HTMLButtonElement>("[data-open-assigned-lead]").forEach((button) => button.addEventListener("click", () => {
    closeModal();
    void openLead(button.dataset.openAssignedLead || "");
  }));
}

function openLeadTrashModal(lead: Lead) {
  openModal("移入垃圾箱", `
    <p class="modal-note">线索将退出日常跟进列表，并保留 30 天来源与删除审计。${lead.convertedCustomerId ? "已生成的客户和商机不会被删除，仍可在对应模块继续使用。" : "需要时可从垃圾箱恢复。"}</p>
    <div class="form-field full"><label>删除原因</label><textarea id="leadDeleteReason" rows="3" placeholder="例如：联系方式无效、非目标市场、重复询盘"></textarea></div>
  `, `<button class="btn" data-modal-close>取消</button><button class="btn danger" id="confirmLeadTrashButton">确认移入</button>`);
  qs<HTMLButtonElement>("#confirmLeadTrashButton")?.addEventListener("click", () => void trashLead(lead.id));
}

async function trashLead(id: string) {
  const reason = qs<HTMLTextAreaElement>("#leadDeleteReason")?.value.trim() || "";
  if (!reason) { toast("请填写删除原因", "error"); return; }
  try {
    await api(`/api/leads/${id}`, { method: "DELETE", body: JSON.stringify({ reason }) });
    closeModal();
    closeLeadDrawer();
    state.selectedLeadId = null;
    await reloadLeads();
    toast("线索已移入垃圾箱");
  } catch (error) {
    toast(error instanceof Error ? error.message : "移入垃圾箱失败", "error");
  }
}

async function restoreLead(id: string) {
  try {
    await api(`/api/leads/${id}/restore`, { method: "POST" });
    closeLeadDrawer();
    state.selectedLeadId = null;
    await reloadLeads();
    toast("线索已恢复到处理中");
  } catch (error) {
    toast(error instanceof Error ? error.message : "恢复失败", "error");
  }
}

function openLeadPermanentModal(lead: Lead) {
  openModal("永久删除线索", `
    <div class="delete-warning"><b>${escapeHtml(lead.company)}</b><span>此操作会同时删除来源事件和全部跟进记录，且无法恢复。</span></div>
    <div class="form-field full"><label>输入“永久删除”进行二次确认</label><input id="leadPermanentConfirmInput" autocomplete="off"></div>
  `, `<button class="btn" data-modal-close>取消</button><button class="btn danger" id="confirmLeadPermanentButton">永久删除</button>`);
  qs<HTMLButtonElement>("#confirmLeadPermanentButton")?.addEventListener("click", () => void permanentlyDeleteLead(lead.id));
}

async function permanentlyDeleteLead(id: string) {
  if (qs<HTMLInputElement>("#leadPermanentConfirmInput")?.value.trim() !== "永久删除") {
    toast("请输入“永久删除”完成二次确认", "error");
    return;
  }
  try {
    await api(`/api/leads/${id}/permanent`, { method: "DELETE" });
    closeModal();
    closeLeadDrawer();
    state.selectedLeadId = null;
    await reloadLeads();
    toast("线索及来源记录已永久删除");
  } catch (error) {
    toast(error instanceof Error ? error.message : "永久删除失败", "error");
  }
}

async function changeLeadStage(id: string, stage: string) {
  try {
    await api(`/api/leads/${id}`, { method: "PATCH", body: JSON.stringify({ stage }) });
    await reloadLeads();
    await openLead(id);
    toast("阶段已更新");
  } catch (error) {
    toast(error instanceof Error ? error.message : "更新失败", "error");
  }
}

async function addLeadActivity(id: string) {
  const type = qs<HTMLSelectElement>("#leadNoteType")?.value || "note";
  const content = qs<HTMLInputElement>("#leadNoteInput")?.value.trim() || "";
  const nextFollowAt = qs<HTMLInputElement>("#leadNoteNext")?.value.trim() || "";
  if (!content) { toast("请填写跟进内容", "error"); return; }
  try {
    await api(`/api/leads/${id}/activities`, { method: "POST", body: JSON.stringify({ type, content, nextFollowAt }) });
    await reloadLeads();
    await openLead(id);
    toast("跟进已记录");
  } catch (error) {
    toast(error instanceof Error ? error.message : "记录失败", "error");
  }
}

function openLeadWhatsAppModal(lead: Lead) {
  const rawSource = lead.whatsapp || lead.phone || "";
  const normalized = normalizeWhatsAppPhone(rawSource, lead.country || "");
  const inferred = Boolean(
    rawSource
    && normalized
    && !rawSource.trim().startsWith("+")
    && !rawSource.replace(/\D/gu, "").startsWith("00")
  );
  openModal(`WhatsApp 联系 · ${lead.company}`, `
    <div class="form-grid">
      <label class="form-field full">WhatsApp 号码（E.164）
        <input id="leadWaPhoneInput" type="tel" value="${escapeHtml(normalized || rawSource)}" placeholder="例如 +201220922228">
        ${inferred ? `<small style="color:#16866f">已根据国家「${escapeHtml(lead.country)}」自动补全国际区号（原号码：${escapeHtml(rawSource)}）</small>` : ""}
      </label>
      <label class="form-field full">破冰 / 跟进话术（英文，可编辑后预填到即刻沟通或网页版）
        <textarea id="leadWaMessageInput" rows="5" placeholder="点击下方「AI 生成破冰话术」，或直接输入英文消息…"></textarea>
        <small id="leadWaIcebreakerMeta" style="color:var(--text-2,#666)">点「预填到即刻沟通」会直接打开站内对话并填入发送框，由你确认后发送；若未连接站内账号，也可点「直接打开网页版」。</small>
      </label>
    </div>
  `, `
    <button class="btn" type="button" id="leadWaOpenWorkbenchBtn">进入即刻沟通</button>
    <button class="btn" type="button" id="leadWaOpenDirectBtn">直接打开网页版</button>
    <button class="btn" type="button" id="leadWaGenerateBtn">AI 生成破冰话术</button>
    <button class="btn primary" type="button" id="leadWaSendAndLogBtn">预填到即刻沟通</button>
  `);

  const resolvePhone = () => {
    const raw = qs<HTMLInputElement>("#leadWaPhoneInput")?.value.trim() || "";
    return normalizeWhatsAppPhone(raw, lead.country || "");
  };

  qs<HTMLButtonElement>("#leadWaOpenDirectBtn")?.addEventListener("click", () => {
    const phone = resolvePhone();
    const url = phone ? whatsAppWebLink(phone, qs<HTMLTextAreaElement>("#leadWaMessageInput")?.value.trim() || "") : "";
    if (!phone || !url) {
      toast("请填写包含国家码的有效 WhatsApp 号码", "error");
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  });

  qs<HTMLButtonElement>("#leadWaOpenWorkbenchBtn")?.addEventListener("click", async () => {
    const button = qs<HTMLButtonElement>("#leadWaOpenWorkbenchBtn");
    const phone = resolvePhone();
    if (!phone) {
      toast("请填写包含国家码的有效 WhatsApp 号码", "error");
      return;
    }
    const draftText = qs<HTMLTextAreaElement>("#leadWaMessageInput")?.value.trim() || "";
    if (button) button.disabled = true;
    try {
      const result = await openInstantCommunicationConversation({
        phone,
        displayName: lead.contact || lead.company,
        draftText
      });
      if (!result.ok) {
        toast(result.message, "error");
        return;
      }
      await api(`/api/whatsapp/entities/lead/${encodeURIComponent(lead.id)}/binding`, {
        method: "POST",
        body: JSON.stringify({ phoneNumber: phone, waProfileName: lead.contact || "" })
      }).catch(() => null);
      closeModal();
      closeLeadDrawer();
      toast("已在即刻沟通打开该联系人对话");
    } finally {
      if (button) button.disabled = false;
    }
  });

  qs<HTMLButtonElement>("#leadWaGenerateBtn")?.addEventListener("click", async () => {
    const button = qs<HTMLButtonElement>("#leadWaGenerateBtn");
    const textarea = qs<HTMLTextAreaElement>("#leadWaMessageInput");
    const meta = qs<HTMLElement>("#leadWaIcebreakerMeta");
    const phoneInput = qs<HTMLInputElement>("#leadWaPhoneInput");
    if (button) button.disabled = true;
    try {
      const result = await api<{ message: string; phone: string; researchUsed: boolean; engine: string }>(
        `/api/whatsapp/entities/lead/${encodeURIComponent(lead.id)}/icebreaker`,
        { method: "POST", body: "{}" }
      );
      if (textarea) textarea.value = result.message;
      if (phoneInput && !phoneInput.value.trim() && result.phone) phoneInput.value = result.phone;
      if (meta) {
        meta.textContent = `${result.researchUsed ? "已结合最新背调" : "通用破冰模板"} · 来源：${result.engine}`;
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : "破冰话术生成失败", "error");
    } finally {
      if (button) button.disabled = false;
    }
  });

  qs<HTMLButtonElement>("#leadWaSendAndLogBtn")?.addEventListener("click", async () => {
    const button = qs<HTMLButtonElement>("#leadWaSendAndLogBtn");
    const phone = resolvePhone();
    const text = qs<HTMLTextAreaElement>("#leadWaMessageInput")?.value.trim() || "";
    if (!phone) {
      toast("请填写包含国家码的有效 WhatsApp 号码", "error");
      return;
    }
    if (text.length < 5) {
      toast("请先生成或输入要发送的 WhatsApp 消息", "error");
      return;
    }
    if (button) button.disabled = true;
    try {
      const result = await openInstantCommunicationConversation({
        phone,
        displayName: lead.contact || lead.company,
        draftText: text
      });
      if (!result.ok) {
        toast(result.message, "error");
        return;
      }
      await api(`/api/whatsapp/entities/lead/${encodeURIComponent(lead.id)}/binding`, {
        method: "POST",
        body: JSON.stringify({ phoneNumber: phone, waProfileName: lead.contact || "" })
      }).catch(() => null);
      closeModal();
      closeLeadDrawer();
      toast(
        result.provider === "meta"
          ? "已在即刻沟通打开对话并预填（官方 API 首次触达请用右下角模板按钮发送）"
          : "已在即刻沟通打开对话并预填话术，确认后点击发送即可"
      );
    } finally {
      if (button) button.disabled = false;
    }
  });
}

function openLeadContactModal(lead: Lead, resolvedWebsite = "") {
  const existingExtras = (lead.extraEmails || []).map((item) => item.email).join("\n");
  openModal("编辑基础与联系方式", `
    <form id="leadEditContactForm" class="form-grid">
      <label class="form-field full">客户/公司名<input name="company" value="${escapeHtml(lead.company || "")}" required></label>
      <label class="form-field full">公司官网<input name="website" placeholder="https://example.com" value="${escapeHtml(resolvedWebsite || lead.sourceUrl || "")}"></label>
      <label class="form-field">国家/地区<input name="country" value="${escapeHtml(lead.country || "")}"></label>
      <label class="form-field">联系人<input name="contact" value="${escapeHtml(lead.contact || "")}"></label>
      <label class="form-field">主邮箱<input name="email" type="email" value="${escapeHtml(lead.email || "")}"></label>
      <label class="form-field">电话<input name="phone" type="tel" value="${escapeHtml(lead.phone || "")}"></label>
      <label class="form-field">WhatsApp<input name="whatsapp" type="tel" placeholder="例如 +201220922228" value="${escapeHtml(lead.whatsapp || "")}"></label>
      <label class="form-field">微信<input name="wechat" value="${escapeHtml(lead.wechat || "")}"></label>
      <label class="form-field full">备用邮箱（每行一个，可同时保存多个）<textarea name="extraEmailsText" rows="3" placeholder="例如 info@company.com&#10;sales@company.com">${escapeHtml(existingExtras)}</textarea></label>
      <label class="form-field full">需求备注<textarea name="remark" rows="2">${escapeHtml(lead.remark || "")}</textarea></label>
    </form>`, `<button class="btn" data-modal-close>取消</button><button class="btn primary" type="submit" form="leadEditContactForm">保存信息</button>`);
  const form = qs<HTMLFormElement>("#leadEditContactForm")!;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = qs<HTMLButtonElement>('button[form="leadEditContactForm"]')!;
    if (button.disabled) return;
    button.disabled = true;
    const raw = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, String(value).trim()]));
    const { extraEmailsText, ...rest } = raw;
    const prevMeta = new Map((lead.extraEmails || []).map((item) => [item.email.toLowerCase(), item]));
    const extraEmails = (extraEmailsText || "")
      .split(/[\n,;]+/)
      .map((item) => item.trim())
      .filter((item) => item.includes("@"))
      .map((email) => prevMeta.get(email.toLowerCase()) || { email, source: "手动添加" });
    try {
      await api(`/api/leads/${encodeURIComponent(lead.id)}`, { method: "PATCH", body: JSON.stringify({ ...rest, extraEmails }) });
      if (form.isConnected && qs("#appModal")?.classList.contains("active")) closeModal();
      await reloadLeads();
      if (state.selectedLeadId === lead.id && qs("#leadDrawer")?.classList.contains("open")) await openLead(lead.id);
      toast("线索信息已保存");
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存失败", "error");
    } finally {
      button.disabled = false;
    }
  });
}

async function saveLeadInquiryContent(id: string) {
  const content = qs<HTMLTextAreaElement>("#leadInquiryContentInput")?.value || "";
  try {
    await api(`/api/leads/${id}`, { method: "PATCH", body: JSON.stringify({ inquiryContent: content }) });
    await reloadLeads();
    await openLead(id);
    toast("询盘内容已保存");
  } catch (error) {
    toast(error instanceof Error ? error.message : "询盘内容保存失败", "error");
  }
}

function renderLeadConversionDealFields(visible: boolean) {
  const fields = qs<HTMLElement>("#leadConversionDealFields");
  if (fields) fields.classList.toggle("is-hidden", !visible);
}

export async function openLeadConversion(
  id: string,
  recommendation?: DealRecommendation
) {
  try {
    const { lead, customerMatches, conversion } = await api<{
      lead: Lead;
      customerMatches: LeadConversionMatch[];
      conversion: { mode: "lead" | "unresolved" } | { mode: "prospect"; prospectId: string };
    }>(`/api/leads/${id}/conversion-preview`);
    if (conversion.mode === "unresolved") {
      toast("线索的获客来源关联缺失，暂时无法转为客户", "error");
      return;
    }
    const conversionRequestId = prospectRequestId("prospect-customer");
    const suggestedQuantity = Number(recommendation?.suggestedQuantity || 0);
    const suggestedUnitPrice = Number(recommendation?.suggestedUnitPrice || 0);
    const suggestedAmount = Number(
      recommendation?.suggestedAmount
      || suggestedQuantity * suggestedUnitPrice
      || lead.estimatedAmount
      || 0
    );
    const matchRows = customerMatches.map((match, index) => `
      <label class="conversion-customer-option">
        <input type="radio" name="leadCustomerMode" value="existing:${escapeHtml(match.customer.id)}" ${index === 0 ? "checked" : ""}>
        <span><b>${escapeHtml(match.customer.company)}</b><small>${escapeHtml(match.customer.country)} · ${escapeHtml(match.customer.contact)} · ${match.activeDealCount} 个活跃商机</small><em>${escapeHtml(match.reasons.join("、"))} · 匹配 ${match.score} 分</em></span>
      </label>
    `).join("");
    openModal("转为客户", `
      <input id="leadConversionRequestId" type="hidden" value="${escapeHtml(conversionRequestId)}">
      <input id="leadConversionRecommendationId" type="hidden" value="${escapeHtml(recommendation?.id || "")}">
      <input id="leadConversionDealQuantity" type="hidden" value="${suggestedQuantity}">
      <input id="leadConversionDealUnitPrice" type="hidden" value="${suggestedUnitPrice}">
      <input id="leadConversionDealCurrency" type="hidden" value="${escapeHtml(recommendation?.currency || "USD")}">
      <input id="leadConversionDealNextActionAt" type="hidden" value="${escapeHtml(recommendation?.nextActionAt || defaultFutureDate(2))}">
      <input id="leadConversionDealExpectedCloseAt" type="hidden" value="${escapeHtml(recommendation?.expectedCloseAt || defaultFutureDate(21))}">
      <div class="conversion-lead-summary">
        <b>${escapeHtml(lead.company)}</b>
        <span>${escapeHtml(lead.contact || "联系人待补充")} · ${escapeHtml(lead.country || "国家待补充")} · ${escapeHtml(lead.sourceChannel || lead.source || "来源待确认")}</span>
        ${recommendation ? `<em>已带入采购信号建议，商机仍由你自主决定是否创建。</em>` : ""}
      </div>
      <div class="form-field full">
        <label>客户归属</label>
        <div class="conversion-customer-list" id="leadConversionCustomerList">
          ${matchRows || `<div class="conversion-no-match">未发现明显重复客户，可新建客户。</div>`}
          <label class="conversion-customer-option">
            <input type="radio" name="leadCustomerMode" value="create" ${customerMatches.length ? "" : "checked"}>
            <span><b>新建客户</b><small>以当前线索资料建立一条客户档案</small></span>
          </label>
        </div>
      </div>
      <label class="conversion-deal-toggle"><input id="leadCreateDealInput" type="checkbox" ${recommendation ? "checked" : ""}>同时创建商机</label>
      <div class="form-grid ${recommendation ? "" : "is-hidden"}" id="leadConversionDealFields">
        <div class="form-field full"><label>商机标题</label><input id="leadDealTitleInput" value="${escapeHtml(recommendation?.suggestedTitle || `${lead.company} 采购需求`)}"></div>
        <div class="form-field"><label>产品/需求</label><input id="leadDealProductInput" value="${escapeHtml(recommendation?.suggestedProduct || "")}" placeholder="请输入产品、数量或规格需求"></div>
        <div class="form-field"><label>预计金额</label><input id="leadDealAmountInput" type="number" min="0" value="${suggestedAmount}"></div>
        <div class="form-field full"><label>下一步动作</label><input id="leadDealNextActionInput" value="${escapeHtml(recommendation?.nextAction || lead.nextFollowAt || "确认产品、数量与报价要求")}"></div>
      </div>
    `, `<button class="btn" data-modal-close>取消</button><button class="btn primary" id="confirmLeadConversionButton" data-lead-id="${escapeHtml(id)}">确认转为客户</button>`);
    qs<HTMLInputElement>("#leadCreateDealInput")?.addEventListener("change", (event) => {
      renderLeadConversionDealFields((event.currentTarget as HTMLInputElement).checked);
    });
    const prospectId = conversion.mode === "prospect" ? conversion.prospectId : "";
    qs<HTMLButtonElement>("#confirmLeadConversionButton")?.addEventListener("click", () => void confirmLeadConversion(lead, prospectId));
  } catch (error) {
    toast(error instanceof Error ? error.message : "加载入库信息失败", "error");
  }
}

async function confirmLeadConversion(lead: Lead, prospectId: string) {
  const id = lead.id;
  const selected = qs<HTMLInputElement>('input[name="leadCustomerMode"]:checked')?.value || "create";
  const createDeal = Boolean(qs<HTMLInputElement>("#leadCreateDealInput")?.checked);
  const button = qs<HTMLButtonElement>("#confirmLeadConversionButton");
  const customerMode = selected.startsWith("existing:") ? "existing" : "create";
  const recommendationId = qs<HTMLInputElement>("#leadConversionRecommendationId")?.value.trim() || "";
  const dealTitle = qs<HTMLInputElement>("#leadDealTitleInput")?.value.trim() || "";
  const dealProduct = qs<HTMLInputElement>("#leadDealProductInput")?.value.trim() || "";
  const dealAmount = Number(qs<HTMLInputElement>("#leadDealAmountInput")?.value || 0);
  const dealNextAction = qs<HTMLInputElement>("#leadDealNextActionInput")?.value.trim() || "";
  const payload = {
    customerMode,
    customerId: customerMode === "existing" ? selected.slice("existing:".length) : "",
    createDeal,
    deal: createDeal ? {
      title: dealTitle,
      product: dealProduct,
      amount: dealAmount,
      nextAction: dealNextAction
    } : undefined
  };
  if (createDeal && (!dealTitle || !dealProduct || !dealNextAction)) {
    toast("请补齐商机标题、产品需求和下一步动作", "error");
    return;
  }
  try {
    if (button) {
      button.disabled = true;
      button.textContent = "入库中";
    }
    let result: { customer: Customer; deal?: Deal };
    if (prospectId) {
      const conversionRequestId = qs<HTMLInputElement>("#leadConversionRequestId")?.value.trim()
        || prospectRequestId("prospect-customer");
      const conversion = await api<{ customer: Customer }>(
        `/api/prospects/${encodeURIComponent(prospectId)}/convert-to-customer`,
        {
          method: "POST",
          headers: { "Idempotency-Key": conversionRequestId },
          body: JSON.stringify({
            operationCode: "convert_prospect_to_customer_v1",
            leadId: id,
            mode: customerMode === "existing" ? "link_existing" : "create_new",
            existingCustomerId: customerMode === "existing"
              ? selected.slice("existing:".length)
              : undefined,
            company: customerMode === "create" ? lead.company : undefined,
            contact: customerMode === "create" ? lead.contact : undefined,
            country: customerMode === "create" ? lead.country : undefined,
            nextReminder: customerMode === "create" ? lead.nextFollowAt : undefined
          })
        }
      );
      const sourceProspect = state.websiteOpportunities.find((item) =>
        item.leadId === id && item.tenantProspectId === prospectId
      );
      if (sourceProspect) sourceProspect.customerId = conversion.customer.id;
      result = { customer: conversion.customer };
      if (createDeal) {
        const suggestedQuantity = Number(qs<HTMLInputElement>("#leadConversionDealQuantity")?.value || 0);
        const suggestedUnitPrice = Number(qs<HTMLInputElement>("#leadConversionDealUnitPrice")?.value || 0);
        const quantity = suggestedQuantity > 0 ? suggestedQuantity : dealAmount > 0 ? 1 : 0;
        const unitPrice = suggestedUnitPrice > 0 ? suggestedUnitPrice : quantity > 0 ? dealAmount / quantity : 0;
        const dealResult = await api<{ deal: Deal }>("/api/deals", {
          method: "POST",
          body: JSON.stringify({
            customerId: conversion.customer.id,
            title: dealTitle,
            product: dealProduct,
            quantity,
            unitPrice,
            amount: dealAmount,
            currency: qs<HTMLInputElement>("#leadConversionDealCurrency")?.value || "USD",
            nextAction: dealNextAction,
            nextActionAt: qs<HTMLInputElement>("#leadConversionDealNextActionAt")?.value || defaultFutureDate(2),
            expectedCloseAt: qs<HTMLInputElement>("#leadConversionDealExpectedCloseAt")?.value || defaultFutureDate(21),
            recommendationId
          })
        });
        result.deal = dealResult.deal;
      }
    } else {
      result = await api<{ customer: Customer; deal?: Deal }>(`/api/leads/${id}/convert`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
    }
    const [leads, customers, deals] = await Promise.all([
      api<{ leads: Lead[] }>("/api/leads"),
      api<{ customers: Customer[] }>("/api/customers"),
      api<{ deals: Deal[] }>("/api/deals")
    ]);
    state.leads = leads.leads;
    state.customers = customers.customers;
    state.deals = deals.deals;
    renderLeads();
    renderCustomers(state.customers);
    renderPipeline(state.deals);
    closeModal();
    await openLead(id);
    void refreshDashboardOnly();
    toast(result.deal ? `已入客户并创建商机：${result.customer.company}` : `已入客户：${result.customer.company}`);
  } catch (error) {
    toast(error instanceof Error ? error.message : "入库失败", "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "确认转为客户";
    }
  }
}

export async function createLead(form: HTMLFormElement) {
  const data = new FormData(form);
  const rawWebsite = String(data.get("website") || "").trim();
  const normalizedWebsite = rawWebsite
    ? (/^https?:\/\//iu.test(rawWebsite) ? rawWebsite : `https://${rawWebsite}`)
    : "";
  let company = String(data.get("company") || "").trim();
  if (!company && normalizedWebsite) {
    try {
      company = new URL(normalizedWebsite).hostname.replace(/^www\./iu, "");
    } catch {
      company = rawWebsite;
    }
  }
  if (!company) { toast("请填写客户/公司名或公司官网", "error"); return; }
  const sourceUrl = String(data.get("sourceUrl") || "").trim() || normalizedWebsite;
  const payload = {
    company,
    website: normalizedWebsite,
    contact: String(data.get("contact") || ""),
    country: String(data.get("country") || ""),
    email: String(data.get("email") || ""),
    phone: String(data.get("phone") || ""),
    wechat: String(data.get("wechat") || ""),
    source: String(data.get("source") || "手动录入"),
    sourceType: String(data.get("sourceType") || "outbound"),
    sourceChannel: String(data.get("sourceChannel") || "manual"),
    sourceCampaign: String(data.get("sourceCampaign") || ""),
    externalId: String(data.get("externalId") || ""),
    sourceUrl,
    intent: String(data.get("intent") || "中"),
    estimatedAmount: Number(data.get("estimatedAmount") || 0),
    nextFollowAt: String(data.get("nextFollowAt") || ""),
    remark: String(data.get("remark") || ""),
    inquiryContent: String(data.get("inquiryContent") || "")
  };
  try {
    await api<{ lead: Lead }>("/api/leads", { method: "POST", body: JSON.stringify(payload) });
    form.reset();
    qs<HTMLElement>("#leadCreateForm")?.classList.add("is-hidden");
    state.selectedLeadId = null;
    closeLeadDrawer();
    await reloadLeads();
    toast("线索已创建");
  } catch (error) {
    toast(error instanceof Error ? error.message : "创建失败", "error");
  }
}

export function customerGradeValue(customer: Customer) {
  if (customer.grade && ["A", "B", "C", "D"].includes(customer.grade)) return customer.grade;
  if (customer.health >= 85) return "A";
  if (customer.health >= 70) return "B";
  if (customer.health >= 55) return "C";
  return "D";
}

export function customerDocumentName(customer: Customer) {
  return customer.companyFullName?.trim() || customer.billingName?.trim() || customer.company;
}

export function customerGradeLabel(grade: string) {
  return ({ A: "核心", B: "重点", C: "常规", D: "低优先" } as Record<string, string>)[grade] || "常规";
}

export function customerGradeHtml(customer: Customer) {
  const grade = customerGradeValue(customer);
  return `<span class="customer-grade customer-grade-${grade.toLowerCase()}"><b>${grade}</b><small>${customerGradeLabel(grade)}</small></span>`;
}

export function filteredCustomers(customers: Customer[]) {
  const query = state.customerSearch.trim().toLowerCase();
  return customers.filter((customer) => {
    const matchesQuery = !query || [customer.company, customer.companyFullName, customer.contact, customer.whatsapp, customer.country, customer.ownerName, customer.source, customer.id].some((value) => (value || "").toLowerCase().includes(query));
    const matchesOutcome = state.customerOutcomeFilter === "won" ? customer.hasWonDeal === true : customer.hasWonDeal !== true;
    const matchesQueue = state.customerQueueFilter === "all"
      || (state.customerQueueFilter === "overdue" && customer.nextReminder.includes("逾期"))
      || (state.customerQueueFilter === "no-activity" && !customer.lastActivityAt)
      || (state.customerQueueFilter === "no-deal" && !customer.activeDealCount);
    return matchesQuery && matchesOutcome && matchesQueue;
  });
}
