import assert from "node:assert/strict";
import { app } from "./server.js";
import { getStore } from "./store.js";

const server = app.listen(0);
const address = server.address();
if (!address || typeof address === "string") throw new Error("Cannot start development email test server");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  return { response, json: await response.json() };
}

const store = getStore();
const config = store.aiModelConfigs.find((item) => item.ownerId === "u_sales_shirley");
const originalConfig = config ? structuredClone(config) : null;
const originalLeadsCount = store.leads.length;
const originalLogsCount = store.outboundEmailLogs.length;
const originalTouchpointsCount = store.prospectTouchpoints.length;

try {
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ email: "shirley@goodjob.com", password: "goodjob123" }) });
  assert.equal(login.response.ok, true);
  const authorization = `Bearer ${String(login.json.token || "")}`;
  assert.ok(config);
  Object.assign(config, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "configured-but-unreachable-test-key", enabled: true, useEmailDraft: true });

  const scenarios = ["first_touch", "daily_contact", "holiday_greeting", "new_product", "custom_goal"] as const;
  const stageSubjects = new Set<string>();
  const scenarioSubjects = new Set<string>();
  for (const scenario of scenarios) {
    const draft = await request("/api/development-email/draft", { method: "POST", headers: { authorization }, body: JSON.stringify({ entityType: "lead", entityId: "l1", scenario, requireAi: false }) });
    assert.equal(draft.response.ok, true, `${scenario} base template must not call the configured AI model`);
    assert.equal(draft.json.readiness.aiReady, true);
    assert.equal(draft.json.readiness.aiGenerated, false);
    // 「首触 / 日常跟进」走的是阶段型写作（阶段来自 outreach-journey），其余三个是场景型。
    // 两者的来源标识本来就不同，断言必须分开写，否则这条测试会一直红（历史遗留）。
    const stageDriven = scenario === "first_touch" || scenario === "daily_contact";
    if (stageDriven) {
      assert.match(String(draft.json.draft.engine), /^固定模板 · 按阶段「/u, "阶段型草稿必须写明依据来源");
      assert.ok(draft.json.brief?.personalization, "阶段型草稿必须带千人千面依据");
      assert.equal(typeof draft.json.brief.personalization.personalized, "boolean");
      assert.ok(Array.isArray(draft.json.brief.personalization.trace) && draft.json.brief.personalization.trace.length > 0, "依据必须能解释这封怎么来的");
      stageSubjects.add(String(draft.json.draft.subject || ""));
    } else {
      assert.equal(draft.json.draft.engine, "基础模板");
      scenarioSubjects.add(String(draft.json.draft.subject || ""));
    }
    assert.ok(String(draft.json.draft.body || "").length >= 10);
  }
  assert.equal(scenarioSubjects.size, 3, "三个场景型写作必须给出不同主题");
  assert.equal(stageSubjects.size, 1, "首触与日常跟进都按当前阶段写，主题应一致（同阶段同一封信）");
  const explicitAi = await request("/api/development-email/draft", { method: "POST", headers: { authorization }, body: JSON.stringify({ entityType: "lead", entityId: "l1", scenario: "custom_goal", goal: "Invite the customer to a short video meeting", requireAi: true }) });
  assert.equal(explicitAi.response.status, 400, "only an explicit AI request may reach the configured model");

  // 退信线索新增有效邮箱后，应能正常生成草稿并自动切换到新邮箱
  const bouncedLeadId = "l_bounce_recovery_test";
  const now = new Date().toISOString();
  store.leads.push({
    id: bouncedLeadId,
    company: "Aluminum Extruded Shapes",
    contact: "Jordan",
    country: "United States",
    email: "bounced@aluminum-shapes.example",
    phone: "",
    wechat: "",
    source: "手工录入",
    sourceType: "manual",
    sourceChannel: "manual",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "",
    intent: "高",
    stage: "已联系",
    status: "following",
    ownerId: "u_sales_shirley",
    teamId: "europe",
    estimatedAmount: 10000,
    nextFollowAt: "",
    lastActivityAt: now,
    remark: "Test bounced lead recovery",
    convertedCustomerId: "",
    convertedDealId: "",
    createdAt: now
  });
  store.outboundEmailLogs.push({
    id: "oel_bounce_recovery_test",
    teamId: "europe",
    ownerId: "u_sales_shirley",
    messageId: "<bounce_recovery_test@goodjob>",
    entityType: "lead",
    entityId: bouncedLeadId,
    to: "bounced@aluminum-shapes.example",
    subject: "Aluminum extrusion inquiry",
    source: "development_email_send",
    dispatchStatus: "sent",
    sentAt: now,
    bouncedAt: now,
    openCount: 0,
    clickCount: 0,
    createdAt: now
  });
  store.prospectTouchpoints.push({
    id: "ptp_bounce_recovery_test",
    teamId: "europe",
    ownerId: "u_sales_shirley",
    prospectCandidateId: "",
    leadId: bouncedLeadId,
    channel: "email",
    direction: "inbound",
    contactValue: "mailer-daemon@example.com",
    subject: "Delivery Status Notification (Failure)",
    content: "550 5.1.1 User unknown",
    requestId: "req_bounce_recovery_test",
    occurredAt: now,
    createdAt: now,
    eventType: "bounce",
    replyClassification: "bounced"
  });

  const blockedDraft = await request("/api/development-email/draft", {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ entityType: "lead", entityId: bouncedLeadId, scenario: "first_touch", requireAi: false })
  });
  assert.equal(blockedDraft.response.status, 400, "未新增有效邮箱前，退信线索仍应拒绝生成草稿");
  assert.match(String(blockedDraft.json.message || ""), /联系方式退信/u);

  const patchLead = await request(`/api/leads/${bouncedLeadId}`, {
    method: "PATCH",
    headers: { authorization },
    body: JSON.stringify({ extraEmails: [{ email: "valid@aluminum-shapes.example", source: "人工补充" }] })
  });
  assert.equal(patchLead.response.ok, true, "补充备用邮箱应成功");

  const recoveredDraft = await request("/api/development-email/draft", {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ entityType: "lead", entityId: bouncedLeadId, scenario: "first_touch", requireAi: false })
  });
  assert.equal(recoveredDraft.response.ok, true, "退信线索新增有效邮箱后应能正常生成草稿");
  assert.equal(recoveredDraft.json.draft.to, "valid@aluminum-shapes.example", "草稿收件人应自动切换为新添加的未退信邮箱");

  console.log(JSON.stringify({ ok: true, scenarios: scenarios.length, bounceRecoveryVerified: true }));
} finally {
  store.leads.length = originalLeadsCount;
  store.outboundEmailLogs.length = originalLogsCount;
  store.prospectTouchpoints.length = originalTouchpointsCount;
  if (config && originalConfig) Object.assign(config, originalConfig);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
