import assert from "node:assert/strict";
import { normalizeInternationalPhone } from "./phone-normalization.js";
import { app } from "./server.js";
import { createLeadFromSource } from "./server-core.js";
import { getStore } from "./store.js";
import type { SessionUser } from "./types.js";

// ---------------------------------------------------------------------------
// 线索 × WhatsApp 贯通自测：
// 1. 国家感知号码归一化（埃及本地号 01220922228 → +201220922228）与入库自动补全
// 2. 线索绑定 WhatsApp、发送/记录消息、即刻沟通线程列表返回 entityType=lead
// 3. 一键生成 WhatsApp 破冰话术（支持离线/无 AI 模板兜底）
// 4. 线索转为客户时，自动带入 customer.whatsapp 并无缝迁移绑定与历史消息
// ---------------------------------------------------------------------------

assert.equal(normalizeInternationalPhone("01220922228", "Egypt"), "+201220922228");
assert.equal(normalizeInternationalPhone("01220922228", "埃及"), "+201220922228");
assert.equal(normalizeInternationalPhone("+20 122 092 2228", "Egypt"), "+201220922228");
assert.equal(normalizeInternationalPhone("0049 151 12345678", "Germany"), "+4915112345678");

const server = app.listen(0);
const address = server.address();
if (!address || typeof address === "string") throw new Error("Cannot start lead-whatsapp test server");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  return { response, json: await response.json() };
}

const store = getStore();
const originalLeads = [...store.leads];
const originalCustomers = [...store.customers];
const originalEvents = [...store.leadSourceEvents];
const originalActivities = [...store.leadActivities];
const originalCustomerActivities = [...store.customerActivities];
const originalBindings = [...store.whatsappBindings];
const originalMessages = [...store.whatsappMessages];
const originalInternalMessages = [...store.internalMessages];
const originalTodos = [...store.todos];
const originalCompanyProfiles = structuredClone(store.companyProfiles);
const shirley = store.users.find((u) => u.id === "u_sales_shirley") as SessionUser;
assert.ok(shirley);
const originalShirleyName = shirley.name;
const originalShirleyEmailSenderName = shirley.emailSenderName;

try {
  const login = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "shirley@goodjob.com", password: "goodjob123" })
  });
  assert.equal(login.response.ok, true);
  const authorization = `Bearer ${String(login.json.token || "")}`;

  // 1. 挖掘/入库线索时自动按国家补全国际区号
  const created = createLeadFromSource(shirley, {
    company: "Al Dawlia 21 Test Co",
    contact: "Haitham El Maghrabi",
    country: "Egypt",
    email: "haitham@aldawlia21.example",
    phone: "01220922228",
    whatsapp: "",
    wechat: "",
    source: "官网询盘",
    intent: "高",
    stage: "新线索",
    estimatedAmount: 15000,
    nextFollowAt: "",
    remark: "Aluminum extruded profiles inquiry",
    inquiryContent: "",
    sourceType: "inbound",
    sourceChannel: "website",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "https://aldawlia21.example"
  });
  assert.equal(created.lead.phone, "+201220922228", "挖掘入库线索时应自动补全埃及区号");

  const leadId = created.lead.id;

  // 2. 线索绑定 WhatsApp + 记录消息 + 即刻沟通列表包含线索线程
  const bindRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(leadId)}/binding`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ phoneNumber: "01220922228", waProfileName: "Haitham" })
  });
  assert.equal(bindRes.response.ok, true, "线索绑定 WhatsApp 应成功");
  assert.equal(bindRes.json.binding.phoneNumber, "+201220922228");
  assert.equal(bindRes.json.binding.entityType, "lead");

  const msgRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(leadId)}/messages`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ direction: "outbound", content: "Hi Haitham, glad to connect on WhatsApp!" })
  });
  assert.equal(msgRes.response.ok, true, "线索记录 WhatsApp 消息应成功");
  assert.equal(msgRes.json.message.entityType, "lead");

  const threadsRes = await request("/api/whatsapp/threads", { headers: { authorization } });
  assert.equal(threadsRes.response.ok, true);
  const leadThread = (threadsRes.json.threads as Array<Record<string, unknown>>).find(
    (item) => item.entityType === "lead" && item.entityId === leadId
  );
  assert.ok(leadThread, "即刻沟通线程列表必须包含该线索会话");
  assert.equal(leadThread?.phoneNumber, "+201220922228");

  // 3. 一键生成破冰话术
  const iceRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(leadId)}/icebreaker`, {
    method: "POST",
    headers: { authorization },
    body: "{}"
  });
  assert.equal(iceRes.response.ok, true, "生成线索 WhatsApp 破冰话术应成功");
  assert.equal(iceRes.json.phone, "+201220922228");
  assert.ok(String(iceRes.json.message || "").length >= 20, "破冰话术不应为空");

  // 3b. 真实边界场景：emailSenderName 与公司名撞车、用户名含下划线、联系人是 General Enquiries、公司产品简介超长
  shirley.name = "Bob_Chen";
  shirley.emailSenderName = "FeiHong PowderCoating";
  const longProductSummary = "supplies electrostatic powder coating powders across four resin systems: epoxy-polyester (hybrid) for indoor applications, polyester for outdoor and agricultural/metal products, polyurethane for superior weatherability and UV resistance, and acrylic for high-end exterior finishes such as aluminum wheels with thousands of available colors and RoHS/ISO/CE compliance.";
  const existingProfile = store.companyProfiles.find((item) => item.teamId === shirley.teamId);
  if (existingProfile) {
    existingProfile.companyName = "FeiHong PowderCoating";
    existingProfile.productSummary = longProductSummary;
  } else {
    store.companyProfiles.push({
      teamId: shirley.teamId,
      companyName: "FeiHong PowderCoating",
      productSummary: longProductSummary,
      website: "https://feihong.example",
      address: "",
      phone: "",
      email: "bob@feihong.example",
      updatedBy: shirley.id,
      updatedAt: new Date().toISOString()
    });
  }
  const edgeLead = createLeadFromSource(shirley, {
    company: "Eurotal for Aluminium",
    contact: "General Enquiries",
    country: "Egypt",
    email: "info@eurotal-eg.com",
    phone: "",
    whatsapp: "+201061644444",
    wechat: "",
    source: "官网探测",
    intent: "中",
    stage: "新线索",
    estimatedAmount: 0,
    nextFollowAt: "",
    remark: "Architectural aluminum extrusion and powder coating plant in Obour City",
    inquiryContent: "",
    sourceType: "outbound",
    sourceChannel: "website",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "https://eurotal-eg.com"
  });
  const edgeIceRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(edgeLead.lead.id)}/icebreaker`, {
    method: "POST",
    headers: { authorization },
    body: "{}"
  });
  assert.equal(edgeIceRes.response.ok, true);
  const edgeMsg = String(edgeIceRes.json.message || "");
  assert.ok(edgeMsg.includes("Bob Chen"), `破冰话术应包含真实个人名 Bob Chen: ${edgeMsg}`);
  assert.ok(edgeMsg.includes("FeiHong PowderCoating"), `破冰话术应包含公司名 FeiHong PowderCoating: ${edgeMsg}`);
  assert.equal(edgeMsg.match(/FeiHong PowderCoating/g)?.length ?? 0, 1, `公司名不应重复出现两次: ${edgeMsg}`);
  assert.equal(edgeMsg.includes("Hi General"), false, `不应称呼为 Hi General: ${edgeMsg}`);
  assert.ok(edgeMsg.length <= 320, `破冰话术应足够简短（<=320 字符），实际 ${edgeMsg.length}: ${edgeMsg}`);
  assert.ok(edgeMsg.split(/\s+/u).filter(Boolean).length <= 55, `破冰话术词数应 <= 55: ${edgeMsg}`);

  // 3b-2. 阿拉伯语联系人姓名 + s 结尾公司名，避免非拉丁称呼或 profiles's 语法错
  const arabicLead = createLeadFromSource(shirley, {
    company: "Experts for the production of Aluminum profiles",
    contact: "أمين اسحق ايليا · Chairman",
    country: "Egypt",
    email: "chairman@experts-alu.example",
    phone: "",
    whatsapp: "+201282829009",
    wechat: "",
    source: "官网探测",
    intent: "高",
    stage: "新线索",
    estimatedAmount: 0,
    nextFollowAt: "",
    remark: "铝挤压、模具制造与表面处理",
    inquiryContent: "",
    sourceType: "outbound",
    sourceChannel: "website",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "https://experts-alu.example"
  });
  const arabicIceRes = await request(`/api/whatsapp/entities/lead/${encodeURIComponent(arabicLead.lead.id)}/icebreaker`, {
    method: "POST",
    headers: { authorization },
    body: "{}"
  });
  assert.equal(arabicIceRes.response.ok, true);
  const arabicMsg = String(arabicIceRes.json.message || "");
  assert.ok(arabicMsg.startsWith("Hi there,"), `非拉丁联系人姓名应回落为 Hi there, 称呼: ${arabicMsg}`);
  assert.equal(/[\u0600-\u06FF\u4e00-\u9fff]/u.test(arabicMsg), false, `英文破冰话术不应包含非拉丁字符: ${arabicMsg}`);
  assert.equal(/profiles's/i.test(arabicMsg), false, `不应出现 profiles's 语法错误: ${arabicMsg}`);
  assert.ok(arabicMsg.includes("Bob Chen"), `应包含个人名 Bob Chen: ${arabicMsg}`);
  assert.equal(arabicMsg.match(/FeiHong PowderCoating/g)?.length ?? 0, 1, `公司名应出现且仅出现一次: ${arabicMsg}`);
  assert.ok(arabicMsg.length <= 320 && arabicMsg.split(/\s+/u).filter(Boolean).length <= 55, `长度应保持简洁: ${arabicMsg}`);

  // 3c. 即刻沟通统一 CRM 上下文接口：严格匹配当前线索/客户，绝不串入无关待办
  store.todos.unshift({
    id: "todo_unrelated_prospect",
    title: "跟进候选：Unrelated Corp（邮件）",
    type: "customer",
    priority: "normal",
    dueAt: new Date(Date.now() + 86_400_000).toISOString(),
    ownerId: shirley.id,
    teamId: shirley.teamId,
    related: "unrelated",
    done: false
  });
  const leadCtxRes = await request(`/api/whatsapp/crm-context?phone=${encodeURIComponent("+201220922228")}`, {
    headers: { authorization }
  });
  assert.equal(leadCtxRes.response.ok, true);
  assert.equal(leadCtxRes.json.entityType, "lead", "未转客户前应返回线索实体");
  assert.equal(leadCtxRes.json.lead?.id, leadId);
  assert.equal(
    (leadCtxRes.json.todos as Array<{ id: string }>).some((t) => t.id === "todo_unrelated_prospect"),
    false,
    "不能把无关线索/候选待办串入当前会话右侧栏"
  );
  const unmatchedCtxRes = await request(`/api/whatsapp/crm-context?phone=${encodeURIComponent("+19995550101")}`, {
    headers: { authorization }
  });
  assert.equal(unmatchedCtxRes.response.ok, true);
  assert.equal(unmatchedCtxRes.json.entityType, null);
  assert.deepEqual(unmatchedCtxRes.json.todos, []);
  assert.deepEqual(unmatchedCtxRes.json.activities, []);

  // 4. 线索转为客户时，自动带入 customer.whatsapp 并无缝迁移绑定与消息
  const convertRes = await request(`/api/leads/${encodeURIComponent(leadId)}/convert`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ customerMode: "create", createDeal: false })
  });
  assert.equal(convertRes.response.ok, true, "线索转客户应成功");
  const newCustomerId = String(convertRes.json.customer?.id || "");
  assert.ok(newCustomerId);
  assert.equal(convertRes.json.customer.whatsapp, "+201220922228", "转客户后必须自动带入 WhatsApp 号码");

  const migratedMessagesRes = await request(`/api/whatsapp/entities/customer/${encodeURIComponent(newCustomerId)}/messages`, {
    headers: { authorization }
  });
  assert.equal(migratedMessagesRes.response.ok, true);
  assert.equal(migratedMessagesRes.json.binding?.phoneNumber, "+201220922228", "线索 WhatsApp 绑定应无缝迁移至客户");
  assert.equal(migratedMessagesRes.json.messages?.length, 1, "线索历史 WhatsApp 消息应无缝迁移至客户");

  const customerCtxRes = await request(`/api/whatsapp/crm-context?phone=${encodeURIComponent("+201220922228")}`, {
    headers: { authorization }
  });
  assert.equal(customerCtxRes.response.ok, true);
  assert.equal(customerCtxRes.json.entityType, "customer", "线索转客户后 crm-context 应自动切换为客户实体");
  assert.equal(customerCtxRes.json.customer?.id, newCustomerId);

  console.log(JSON.stringify({ ok: true, leadId, newCustomerId }));
} finally {
  store.leads = originalLeads;
  store.customers = originalCustomers;
  store.leadSourceEvents = originalEvents;
  store.leadActivities = originalActivities;
  store.customerActivities = originalCustomerActivities;
  store.whatsappBindings = originalBindings;
  store.whatsappMessages = originalMessages;
  store.internalMessages = originalInternalMessages;
  store.todos = originalTodos;
  store.companyProfiles = originalCompanyProfiles;
  shirley.name = originalShirleyName;
  shirley.emailSenderName = originalShirleyEmailSenderName;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
