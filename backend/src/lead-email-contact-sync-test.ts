import assert from "node:assert/strict";
import {
  defaultLeadEmailNextFollowAt,
  hydrateConvertedLeadFromCandidate,
  markLeadContactedByEmail,
  syncLinkedLeadAfterProspectEmail
} from "./server-core.js";
import { getStore } from "./store.js";

// 1. 发信后默认推进：new -> following，新线索 -> 已联系，自动排 +3 天 10:00
const lead1: any = {
  id: "lead_sync_1",
  teamId: "team_test",
  company: "ACME",
  email: "buyer@acme.com",
  status: "new",
  stage: "新线索",
  nextFollowAt: "",
  lastActivityAt: "2 天前"
};
const sentAt = "2026-11-29T08:00:00.000Z";
assert.equal(markLeadContactedByEmail(lead1, { sentAt }), true);
assert.equal(lead1.status, "following");
assert.equal(lead1.stage, "已联系");
assert.equal(lead1.nextFollowAt, defaultLeadEmailNextFollowAt(sentAt, 3));
assert.match(lead1.nextFollowAt, /^\d{4}-\d{2}-\d{2} 10:00$/);
assert.equal(lead1.lastActivityAt, "刚刚");

// 2. 更靠后的阶段绝不倒退；已手动设置的下次跟进保留原值
const lead2: any = {
  id: "lead_sync_2",
  teamId: "team_test",
  company: "BETA",
  email: "ceo@beta.com",
  status: "following",
  stage: "已报价",
  nextFollowAt: "2026-12-05 15:00",
  lastActivityAt: "1 天前"
};
markLeadContactedByEmail(lead2, { sentAt });
assert.equal(lead2.stage, "已报价", "已有更靠后阶段不可倒退为已联系");
assert.equal(lead2.nextFollowAt, "2026-12-05 15:00", "已有手动安排的跟进时间不可覆盖");

// 3. 显式传入 nextFollowAt（如发信批次下一步计划时间）优先采用
markLeadContactedByEmail(lead2, { sentAt, nextFollowAt: "2026-12-03 09:30" });
assert.equal(lead2.nextFollowAt, "2026-12-03 09:30");

// 4. 候选发信后自动同步到关联线索（按 leadId 或同团队同邮箱）
const store = getStore();
const tempLead: any = {
  id: "lead_sync_linked",
  teamId: "team_sync_probe",
  ownerId: "u_probe",
  company: "Linked Co",
  email: "director@linked.example",
  extraEmails: [],
  status: "new",
  stage: "新线索",
  nextFollowAt: "",
  lastActivityAt: "昨天"
};
store.leads.push(tempLead);
try {
  const changed = syncLinkedLeadAfterProspectEmail(
    store,
    { id: "wo_probe", teamId: "team_sync_probe" } as any,
    "DIRECTOR@linked.example",
    sentAt
  );
  assert.equal(changed, true);
  assert.equal(tempLead.status, "following");
  assert.equal(tempLead.stage, "已联系");
  assert.equal(tempLead.nextFollowAt, defaultLeadEmailNextFollowAt(sentAt, 3));
} finally {
  const idx = store.leads.findIndex((item) => item.id === tempLead.id);
  if (idx >= 0) store.leads.splice(idx, 1);
}

// 5. 候选转线索资产继承：升级实际发信邮箱为主邮箱 + 保留备用邮箱 + 迁移发信历史（幂等去重）+ 状态推进
{
  const candidate: any = {
    id: "wo_hydrate_probe",
    teamId: "team_hydrate_probe",
    ownerId: "u_probe",
    company: "Hydrate Industrial Co.",
    contact: "Somchai · Purchasing Manager",
    contactInfo: "info@hydrate.co.th, somchai@hydrate.co.th",
    extractedContacts: [{ emails: ["sales@hydrate.co.th", "somchai@hydrate.co.th"] }],
    lastDevelopmentEmailAt: sentAt,
    lastDevelopmentEmailTo: "somchai@hydrate.co.th",
    lastDevelopmentEmailSubject: "Powder coating inquiry"
  };
  const lead: any = {
    id: "lead_hydrate_probe",
    teamId: "team_hydrate_probe",
    ownerId: "u_probe",
    company: "Hydrate Industrial Co.",
    email: "info@hydrate.co.th",
    extraEmails: [],
    status: "new",
    stage: "新线索",
    nextFollowAt: "",
    lastActivityAt: ""
  };
  const beforeActivities = store.leadActivities.length;
  try {
    const first = await hydrateConvertedLeadFromCandidate(store, candidate, lead, "u_probe");
    assert.equal(first.contacted, true);
    assert.equal(first.migratedActivities, 1);
    assert.equal(lead.email, "somchai@hydrate.co.th", "应优先使用实际发过信的决策者邮箱为主邮箱");
    const extras = (lead.extraEmails || []).map((e: any) => e.email.toLowerCase());
    assert.ok(extras.includes("info@hydrate.co.th"), "原角色邮箱应保留在备用邮箱中");
    assert.ok(extras.includes("sales@hydrate.co.th"), "搜客其余公开邮箱应迁入备用邮箱");
    assert.equal(lead.status, "following");
    assert.equal(lead.stage, "已联系");
    assert.equal(lead.nextFollowAt, defaultLeadEmailNextFollowAt(sentAt, 3));
    const migratedAct = store.leadActivities.find((a) => a.leadId === lead.id && a.type === "email");
    assert.ok(migratedAct && migratedAct.content.includes("Powder coating inquiry"));

    // 幂等：再次执行不应重复写入邮件活动或备用邮箱
    const second = await hydrateConvertedLeadFromCandidate(store, candidate, lead, "u_probe");
    assert.equal(second.migratedActivities, 0, "重复执行不可重复写入邮件活动");
    assert.equal(second.migratedEmails, 0, "重复执行不可重复追加备用邮箱");
  } finally {
    store.leadActivities = store.leadActivities.filter((a) => a.leadId !== lead.id);
    assert.equal(store.leadActivities.length, beforeActivities);
  }
}

console.log("Lead email contact sync tests passed");
process.exit(0);
