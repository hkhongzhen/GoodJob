import assert from "node:assert/strict";
import { filterExistingCrmOpportunities } from "./routes/lead-finder.js";
import { app } from "./server.js";
import { getStore } from "./store.js";
import type { Customer, Lead, OutboundEmailLog, SessionUser, WebsiteOpportunity } from "./types.js";

const server = app.listen(0);
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("Cannot start test server");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { response, json };
}

const store = getStore();
const originalCustomers = [...store.customers];
const originalLeads = [...store.leads];
const originalOpps = [...store.websiteOpportunities];
const originalOutboundLogs = [...store.outboundEmailLogs];
const originalEvents = [...store.leadSourceEvents];

const shirley = store.users.find((u) => u.id === "u_sales_shirley") as SessionUser;
assert.ok(shirley);

function makeOpp(overrides: Partial<WebsiteOpportunity> = {}): WebsiteOpportunity {
  const now = new Date().toISOString();
  return {
    id: `opp_dedupe_${Math.random().toString(36).slice(2, 8)}`,
    company: "Sample Coating Co",
    website: "",
    officialWebsite: "",
    country: "Egypt",
    business: "Powder Coating",
    contact: "Ali",
    contactInfo: "",
    description: "",
    confidence: 80,
    source: "lfind",
    sourceLabel: "Lfind",
    sourceUrl: "https://example.com/source",
    matchedFields: ["company"],
    status: "new",
    ownerId: shirley.id,
    teamId: shirley.teamId,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

try {
  // 1. Unit assertions for filterExistingCrmOpportunities
  const testCustomer: Customer = {
    id: "cust_dedupe_wa",
    company: "Nile Aluminum Profiles",
    contact: "Tarek",
    country: "Egypt",
    grade: "B",
    stage: "跟进中",
    email: "tarek@nileprofiles.com",
    phone: "+201099887766",
    whatsapp: "+201099887766",
    wechat: "",
    website: "",
    product: "Polyester Powder",
    estimatedAmount: 50000,
    ownerId: shirley.id,
    teamId: shirley.teamId,
    lastFollowAt: new Date().toISOString(),
    nextFollowAt: new Date().toISOString(),
    createdAt: new Date().toISOString()
  };

  const testLead: Lead = {
    id: "lead_dedupe_extra",
    company: "Delemar Industrial Group (مجموعة دلمار الصناعية)",
    contact: "Mahmoud",
    country: "Egypt",
    email: "info@delemargroup.com",
    extraEmails: [{ email: "purchasing@delemargroup.com", source: "enrich" }],
    phone: "+201103111264",
    whatsapp: "+201103111264",
    wechat: "",
    source: "Lfind",
    sourceType: "outbound",
    sourceChannel: "lfind",
    sourceCampaign: "",
    externalId: "",
    sourceUrl: "",
    intent: "中",
    stage: "已联系",
    status: "new",
    ownerId: shirley.id,
    teamId: shirley.teamId,
    estimatedAmount: 0,
    nextFollowAt: "",
    lastActivityAt: "",
    remark: "",
    inquiryContent: "",
    createdAt: new Date().toISOString()
  };

  const testOutbound: OutboundEmailLog = {
    id: "oel_dedupe_1",
    teamId: shirley.teamId,
    ownerId: shirley.id,
    messageId: "msg_dedupe_1",
    entityType: "prospect_candidate",
    entityId: "opp_old_sent",
    to: "buyer@cairo-coatings.example",
    subject: "Powder coating inquiry",
    source: "auto-flow",
    dispatchStatus: "sent",
    sentAt: new Date().toISOString(),
    openCount: 0,
    clickCount: 0,
    createdAt: new Date().toISOString()
  };

  const syncedOpp = makeOpp({
    id: "opp_hist_synced",
    company: "Delta Powder Applicators",
    country: "Egypt",
    website: "https://deltapowder.example",
    status: "synced",
    leadId: "lead_missing_or_converted"
  });

  store.customers = [testCustomer, ...originalCustomers];
  store.leads = [testLead, ...originalLeads];
  store.outboundEmailLogs = [testOutbound, ...originalOutboundLogs];
  store.websiteOpportunities = [syncedOpp, ...originalOpps];

  const incoming = [
    // Match by phone/WhatsApp in extractedContacts even if company/email differ
    makeOpp({
      company: "Another Name Ltd",
      country: "Egypt",
      extractedContacts: [{
        kind: "company",
        name: "Sales",
        title: "",
        emails: [],
        phones: [],
        whatsapp: ["01099887766"],
        source: "lfind",
        evidenceUrl: "https://another.example"
      }]
    }),
    // Match by lead extraEmails & business email domain
    makeOpp({
      company: "Some Subsidiary",
      country: "Egypt",
      contactInfo: "purchasing@delemargroup.com"
    }),
    // Match by bilingual parenthetical alias stripping
    makeOpp({
      company: "Delemar Industrial Group",
      country: "Egypt",
      website: "https://fresh-mirror-site.example"
    }),
    // Match by historical outboundEmailLogs domain
    makeOpp({
      company: "Cairo Coatings LLC",
      country: "Egypt",
      website: "https://www.cairo-coatings.example"
    }),
    // Match by synced history candidate
    makeOpp({
      company: "Delta Powder Applicators",
      country: "Egypt",
      website: "https://deltapowder.example"
    }),
    // Truly fresh WhatsApp-only prospect (should NOT be filtered out!)
    makeOpp({
      id: "opp_fresh_whatsapp_only",
      company: "Fresh Metal Co",
      country: "Egypt",
      website: "https://freshmetal.example",
      extractedContacts: [{
        kind: "company",
        name: "Karim",
        title: "Purchasing Manager",
        emails: [],
        phones: ["+201223344556"],
        whatsapp: ["+201223344556"],
        source: "lfind",
        evidenceUrl: "https://freshmetal.example/contact"
      }]
    })
  ];

  const filtered = filterExistingCrmOpportunities(incoming, store, shirley.teamId);
  assert.equal(filtered.opportunities.length, 1);
  assert.equal(filtered.opportunities[0]!.id, "opp_fresh_whatsapp_only");
  assert.equal(filtered.skipped.length, 5);

  // 2. HTTP test for POST /api/auto-flow/convert-leads (preserving phone & WhatsApp without email)
  const freshOpp = incoming[5]!;
  store.websiteOpportunities = [freshOpp, ...store.websiteOpportunities];

  const login = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "shirley@goodjob.com", password: "goodjob123" })
  });
  assert.equal(login.response.ok, true);
  const authHeader = { authorization: `Bearer ${String(login.json.token || "")}` };

  const convert1 = await request("/api/auto-flow/convert-leads", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ prospectIds: [freshOpp.id] })
  });
  assert.equal(convert1.response.status, 200);
  assert.equal(convert1.json.convertedCount, 1);
  const leadId = String((convert1.json.leadIds as string[])[0] || "");
  const createdLead = store.leads.find((item) => item.id === leadId);
  assert.ok(createdLead);
  assert.equal(createdLead.whatsapp, "+201223344556");
  assert.equal(createdLead.phone, "+201223344556");
  assert.equal(createdLead.stage, "新线索");

  // Repeat call should reuse the same lead idempotently
  const convert2 = await request("/api/auto-flow/convert-leads", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ prospectIds: [freshOpp.id] })
  });
  assert.equal(convert2.response.status, 200);
  assert.equal((convert2.json.leadIds as string[])[0], leadId);
} finally {
  store.customers = originalCustomers;
  store.leads = originalLeads;
  store.websiteOpportunities = originalOpps;
  store.outboundEmailLogs = originalOutboundLogs;
  store.leadSourceEvents = originalEvents;
  await store.persist();
  server.close();
}

console.log("auto-flow-whatsapp-dedupe-test.ts passed");
