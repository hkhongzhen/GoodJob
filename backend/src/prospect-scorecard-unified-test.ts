import assert from "node:assert/strict";
import { buildProspectScorecard } from "./prospect-scorecard.js";
import type { CrmStore } from "./store.js";
import type { WebsiteOpportunity } from "./types.js";

function makeStore(): CrmStore {
  return {
    teamId: "team_1",
    users: [],
    leads: [],
    customers: [],
    deals: [],
    activities: [],
    leadActivities: [],
    customerActivities: [],
    websiteOpportunities: [],
    companyVerificationSnapshots: [],
    prospectIcpAssessmentSnapshots: [],
    prospectContactabilityDecisions: [],
    prospectContactVerificationSnapshots: [],
    prospectCandidateQualificationRevisions: [],
    prospectSuppressionEvents: [],
    tenantProspects: [],
    outboundEmailLogs: [],
    prospectTouchpoints: []
  } as unknown as CrmStore;
}

function makeCandidate(overrides: Partial<WebsiteOpportunity> = {}): WebsiteOpportunity {
  return {
    id: "web_colorama",
    company: "Colorama Coatings",
    business: "Electrostatic powder coatings manufacturer",
    country: "Egypt",
    website: "https://colorama-coatings.com",
    contact: "",
    contactInfo: "",
    description: "",
    ownerId: "u_1",
    teamId: "team_1",
    status: "preview",
    createdAt: "2026-11-28T00:00:00.000Z",
    sourceEvidence: [{
      id: "ev_1",
      providerId: "serper",
      sourceLevel: "discovery",
      sourceUrl: "https://colorama-coatings.com",
      officialWebsite: "https://colorama-coatings.com",
      fetchedAt: "2026-11-28T00:00:00.000Z",
      matchedFields: ["company", "officialWebsite"],
      evidenceSummary: "Serper result"
    }],
    ...overrides
  };
}

const store = makeStore();

// 1. 刚搜出来（无邮箱、无背调）→ 25*0.25 = 6 分
const raw = makeCandidate();
const s1 = buildProspectScorecard(store, raw);
assert.equal(s1.actionPriority.score, 6, `生线索应为 6 分，实际 ${s1.actionPriority.score}`);

// 2. 挖出具名企业邮箱 → 联系就绪 70 → 25*0.25 + 70*0.25 = 24 分
const withNamedEmail = makeCandidate({
  contact: "Amr Hassan",
  contactInfo: "amr.hassan@colorama-coatings.com"
});
const s2 = buildProspectScorecard(store, withNamedEmail);
assert.equal(s2.contactReadiness.score, 70, "具名企业邮箱联系就绪应为 70");
assert.equal(s2.actionPriority.score, 24, `有具名邮箱未背调应为 24 分，实际 ${s2.actionPriority.score}`);

// 3. 做完联网 AI/CLI 背调（背调 62 分，2 条公开来源）→ 75*0.25 + 62*0.35 + 70*0.25 = 58 分
const s3 = buildProspectScorecard(store, withNamedEmail, "2026-11-28T01:00:00.000Z", {
  score: 62,
  verdict: "建议核实后推进",
  engine: "Codex CLI 0.171.0",
  sourcesCount: 3,
  crmOnly: false,
  completedAt: "2026-11-28T01:00:00.000Z"
});
assert.equal(s3.enterpriseConfidence.score, 75, "联网背调 2+ 来源企业可信度应为 75");
assert.equal(s3.icpMatch.score, 62, "背调/ICP 匹配度应采纳背调评分 62");
assert.equal(s3.actionPriority.score, 58, `背调 62 + 具名邮箱应为 58 分，实际 ${s3.actionPriority.score}`);
assert.equal(s3.vqa.qualified, false, "未走正式企业四关审批流时 vqa.qualified 仍保持 false，不影响门禁测试");

// 4. 发完开发信后（已发信 awaiting_reply）→ + 55*0.15 = 66 分
const afterSend = makeCandidate({
  contact: "Amr Hassan",
  contactInfo: "amr.hassan@colorama-coatings.com",
  status: "contacted",
  outreachState: "awaiting_reply",
  lastDevelopmentEmailAt: "2026-11-28T02:00:00.000Z",
  scorecard: s3
});
const s4 = buildProspectScorecard(store, afterSend);
assert.equal(s4.purchaseSignal?.score, 55, "已发开发信等待回复信号分应为 55");
assert.equal(s4.actionPriority.score, 66, `背调 62 + 具名邮箱 + 已发信应为 66 分，实际 ${s4.actionPriority.score}`);

// 5. 高分背调（82 分）+ 具名邮箱 + 客户已回复 → 进入「高匹配」（>= 76）
const highMatch = makeCandidate({
  contact: "Amr Hassan",
  contactInfo: "amr.hassan@colorama-coatings.com",
  status: "contacted",
  outreachState: "replied",
  scorecard: {
    ...s3,
    researchSnapshot: {
      score: 82,
      verdict: "可优先推进",
      engine: "Codex CLI 0.171.0",
      sourcesCount: 4,
      crmOnly: false,
      completedAt: "2026-11-28T01:00:00.000Z"
    }
  }
});
const s5 = buildProspectScorecard(store, highMatch);
assert.ok(s5.actionPriority.score >= 76, `高分背调 + 具名邮箱 + 回复应进入高匹配(>=76)，实际 ${s5.actionPriority.score}`);

// 6. 退信后联系就绪自动跌回 0（blocked）
store.outboundEmailLogs.push({
  id: "oel_1",
  teamId: "team_1",
  to: "amr.hassan@colorama-coatings.com",
  bouncedAt: "2026-11-28T03:00:00.000Z"
} as unknown as CrmStore["outboundEmailLogs"][number]);
const s6 = buildProspectScorecard(store, afterSend);
assert.equal(s6.contactReadiness.score, 0, "全部邮箱退信后联系就绪分必须归零");
assert.equal(s6.contactReadiness.status, "blocked");
assert.ok(s6.actionPriority.score < s4.actionPriority.score, "退信后总分应同步下降");

console.log(JSON.stringify({
  ok: true,
  rawScore: s1.actionPriority.score,
  withEmailScore: s2.actionPriority.score,
  afterResearchScore: s3.actionPriority.score,
  afterSendScore: s4.actionPriority.score,
  highMatchRepliedScore: s5.actionPriority.score,
  afterBounceScore: s6.actionPriority.score
}));
