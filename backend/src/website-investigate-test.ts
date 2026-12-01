import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "./server.js";
import { applyResearchEnginePatch } from "./ai-engine-prompts.js";
import { InboundMailWatcher } from "./inbound-mail-watcher.js";
import { setDecisionMakerLookupFetchForTest } from "./lead-providers.js";
import { getBackgroundResearchRepository, setBackgroundResearchRepository } from "./outreach-journey.js";
import { serializeEmailVerificationPolicy, setEmailVerificationPolicyRuntime } from "./email-verifier.js";
import { getStore } from "./store.js";

async function run() {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init.headers || {})
      }
    });
    const text = await response.text();
    return {
      status: response.status,
      ok: response.ok,
      json: text ? JSON.parse(text) as Record<string, unknown> : {}
    };
  };

  try {
    // 1) Pure patch test: structured companyName / country / website / business / keyPeople
    const patched = applyResearchEnginePatch({
      company: "https://alarabia-alu.com/en/",
      country: "待核实",
      score: 49,
      verdict: "待核实",
      summary: "旧摘要",
      scoreReason: "",
      nextAction: "",
      crmOnly: true,
      facts: [],
      contacts: [],
      keyPeople: [],
      opportunities: [],
      talkTracks: [],
      risks: [],
      sources: []
    }, {
      companyName: "Al Arabia Aluminum Co.",
      country: "Saudi Arabia",
      website: "https://alarabia-alu.com/en/",
      business: "Architectural aluminum extrusion & profiles",
      summary: "沙特建筑铝型材制造商",
      verdict: "值得跟进",
      score: 82,
      keyPeople: [
        { name: "Ahmed Al-Harbi", title: "Purchasing Manager", email: "ahmed@alarabia-alu.com", phone: "+966-50-1234567", sourceUrl: "https://alarabia-alu.com/en/contact" }
      ],
      sources: [{ title: "Al Arabia Official", url: "https://alarabia-alu.com/en/" }]
    });
    assert.equal(patched.research.company, "Al Arabia Aluminum Co.");
    assert.equal(patched.research.country, "Saudi Arabia");
    assert.equal(patched.research.crmOnly, false);
    assert.equal(patched.research.keyPeople?.length, 1);
    assert.ok(patched.research.contacts?.some((c) => c.value === "ahmed@alarabia-alu.com"));
    assert.ok(patched.research.facts.some((f) => f.label === "核实公司名" && f.value === "Al Arabia Aluminum Co."));

    // 2) Login as seeded demo user in memory mode
    const store = getStore();
    const salesUser = store.users.find((u) => u.status === "active");
    assert.ok(salesUser, "expected at least one active user in store");
    const login = await request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: salesUser.email, password: "goodjob123" })
    });
    const token = String(login.json.token || "");
    assert.ok(token, `login failed: ${JSON.stringify(login.json)}`);
    const auth = { authorization: `Bearer ${token}` };

    // 3) Create lead with explicit website field -> populates sourceUrl
    const createdLead = await request("/api/leads", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        company: "Al Arabia Test",
        website: "alarabia-test.example/en/"
      })
    });
    assert.equal(createdLead.status, 200);
    const leadObj = createdLead.json.lead as { id: string; sourceUrl: string };
    assert.equal(leadObj.sourceUrl, "https://alarabia-test.example/en/");

    // 4) Website investigate blocks China domain
    const blocked = await request("/api/website-investigate", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: "https://example.cn", target: "lead", source: "crm" })
    });
    assert.equal(blocked.status, 403);

    // 5) Website investigate registers candidate + lead + runs research + saves history
    const investigated = await request("/api/website-investigate", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: "https://gulf-aluminum.sa/en/", target: "lead", source: "crm" })
    });
    assert.equal(investigated.status, 200, `expected 200, got ${investigated.status}: ${JSON.stringify(investigated.json)}`);
    assert.equal(investigated.json.entityType, "lead");
    const invLead = investigated.json.lead as { id: string; country: string; sourceUrl: string };
    assert.equal(invLead.country, "Saudi Arabia");
    assert.ok(invLead.sourceUrl.includes("gulf-aluminum.sa"));
    assert.ok(investigated.json.research, "expected research report returned");

    // 6) Saved research history is readable via GET /api/ai-background-research/lead/:id
    const history = await request(`/api/ai-background-research/lead/${encodeURIComponent(invLead.id)}`, {
      method: "GET",
      headers: auth
    });
    assert.equal(history.status, 200);
    assert.ok(history.json.research, "expected saved research returned");
    assert.ok(Array.isArray(history.json.history) && history.json.history.length >= 1);

    // 7) Apply research results back to lead (including WhatsApp normalization) and log activity
    const applied = await request(`/api/ai-background-research/lead/${encodeURIComponent(invLead.id)}/apply`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        company: "Gulf Aluminum Industries LLC",
        country: "Saudi Arabia",
        website: "https://gulf-aluminum.sa/en/",
        contact: "Khalid Mansoor",
        email: "khalid@gulf-aluminum.sa",
        phone: "+966-11-5550199",
        whatsapp: "050-1234567",
        business: "Aluminum extrusion & powder coating",
        summary: "沙特大型铝型材挤压和喷涂厂",
        verdict: "可优先推进",
        score: 85,
        recordNote: true
      })
    });
    assert.equal(applied.status, 200);
    const updatedLead = applied.json.lead as { company: string; email: string; contact: string; remark: string; phone: string; whatsapp: string };
    const updatedFields = (applied.json.updatedFields || []) as string[];
    assert.equal(updatedLead.company, "Gulf Aluminum Industries LLC");
    assert.equal(updatedLead.email, "khalid@gulf-aluminum.sa");
    assert.equal(updatedLead.contact, "Khalid Mansoor");
    assert.equal(updatedLead.phone, "+966115550199");
    assert.equal(updatedLead.whatsapp, "+966501234567");
    assert.ok(updatedFields.includes("WhatsApp"), `expected WhatsApp in updatedFields: ${JSON.stringify(updatedFields)}`);
    assert.ok(updatedLead.remark.includes("Aluminum extrusion"));

    // 7b) GET research aligns stale copied prospect entityType/entityId to requested lead
    const previousResearchRepo = getBackgroundResearchRepository();
    try {
      setBackgroundResearchRepository({
        list: async () => [{
          id: "bgr_copied_stale",
          teamId: salesUser.teamId,
          ownerId: salesUser.id,
          entityType: "lead",
          entityId: invLead.id,
          company: "Gulf Aluminum Industries LLC",
          country: "Saudi Arabia",
          score: 85,
          verdict: "可优先推进",
          summary: "inherited research",
          engine: "cli",
          crmOnly: false,
          payloadJson: JSON.stringify({
            entityType: "prospect",
            entityId: "lf_stale_cand_id",
            company: "Gulf Aluminum Industries LLC",
            score: 85,
            contacts: [],
            facts: [],
            opportunities: [],
            risks: [],
            sources: []
          }),
          createdAt: new Date().toISOString(),
          createdBy: salesUser.id
        }]
      } as never);
      const alignedHistory = await request(`/api/ai-background-research/lead/${encodeURIComponent(invLead.id)}`, {
        method: "GET",
        headers: auth
      });
      assert.equal(alignedHistory.status, 200);
      const alignedResearch = alignedHistory.json.research as { entityType: string; entityId: string };
      assert.equal(alignedResearch.entityType, "lead");
      assert.equal(alignedResearch.entityId, invLead.id);
    } finally {
      setBackgroundResearchRepository(previousResearchRepo);
    }

    // 8) Verify activity note was recorded
    const detail = await request(`/api/leads/${encodeURIComponent(invLead.id)}`, { method: "GET", headers: auth });
    const activities = (detail.json.activities || []) as Array<{ content: string }>;
    assert.ok(activities.some((a) => a.content.includes("背调结论")), "expected research note activity");

    // 9) Multi-email save + bounce fallback + send to backup email + reply auto-promotion
    const patchedMulti = await request(`/api/leads/${encodeURIComponent(invLead.id)}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({
        email: "sales@gulf-aluminum.sa",
        extraEmails: [
          { email: "info@gulf-aluminum.sa", source: "官网探测" },
          { email: "purchasing@gulf-aluminum.sa", name: "Omar", title: "Purchasing Manager", source: "Hunter.io" }
        ]
      })
    });
    assert.equal(patchedMulti.status, 200);
    const multiLead = patchedMulti.json.lead as { email: string; extraEmails?: Array<{ email: string }> };
    assert.equal(multiLead.email, "sales@gulf-aluminum.sa");
    assert.equal(multiLead.extraEmails?.length, 2);

    // Ensure sender & company readiness for development email tests
    salesUser.outboundEmail = "sender@goodjob-test.com";
    salesUser.emailSenderName = "Bob";
    salesUser.emailSignature = "Best regards, Bob";
    salesUser.smtpHost = "smtp.goodjob-test.com";
    salesUser.smtpUser = "sender@goodjob-test.com";
    salesUser.smtpPassword = "test-password";
    const profile = store.companyProfiles.find((p) => p.teamId === salesUser.teamId);
    if (profile) {
      profile.companyName = "GoodJob Test Co.";
      profile.productSummary = "Aluminum coating line";
      profile.website = "https://goodjob-test.com";
    } else {
      store.companyProfiles.push({
        teamId: salesUser.teamId,
        companyName: "GoodJob Test Co.",
        productSummary: "Aluminum coating line",
        website: "https://goodjob-test.com",
        address: "",
        phone: "",
        email: "sender@goodjob-test.com",
        updatedBy: salesUser.id,
        updatedAt: new Date().toISOString()
      });
    }

    // Mark primary email as bounced in outbound logs -> draft should auto-fallback to backup email!
    store.outboundEmailLogs.unshift({
      id: "log_bounced_primary",
      teamId: salesUser.teamId,
      ownerId: salesUser.id,
      messageId: "<msg-bounced-primary@goodjob-test.com>",
      entityType: "lead",
      entityId: invLead.id,
      to: "sales@gulf-aluminum.sa",
      subject: "Hello Gulf Aluminum",
      source: "development_email_send",
      sentAt: new Date().toISOString(),
      bouncedAt: new Date().toISOString(),
      createdAt: new Date().toISOString()
    });
    const draftRes = await request("/api/development-email/draft", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        entityType: "lead",
        entityId: invLead.id,
        source: "template",
        useAi: false
      })
    });
    assert.equal(draftRes.status, 200, `draft failed: ${JSON.stringify(draftRes.json)}`);
    const draftObj = draftRes.json.draft as { to: string; candidateEmails?: Array<{ email: string }> };
    assert.equal(draftObj.to, "info@gulf-aluminum.sa", "expected draft.to to auto-fallback to healthy backup email");
    assert.equal(draftObj.candidateEmails?.length, 3, "expected all 3 emails in candidateEmails");

    // Sending to backup email should be allowed by outreach eligibility
    const sendBackupRes = await request("/api/development-email/send", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        entityType: "lead",
        entityId: invLead.id,
        to: "info@gulf-aluminum.sa",
        subject: "Aluminum coating inquiry",
        body: "Hello Gulf Aluminum team, we supply aluminum coating lines and would love to connect.",
        requestId: "test_send_backup_email_1"
      })
    });
    assert.equal(sendBackupRes.status, 200, `send backup failed: ${JSON.stringify(sendBackupRes.json)}`);

    // Colleague on the same domain replies -> auto-associates & promotes replying email to primary!
    const watcher = new InboundMailWatcher(store);
    const rawReply = [
      "From: Khalid Director <director@gulf-aluminum.sa>",
      "To: sender@goodjob-test.com",
      "Subject: Re: Aluminum coating inquiry",
      "Message-ID: <reply-colleague-1@gulf-aluminum.sa>",
      "Date: Fri, 27 Nov 2026 12:00:00 +0000",
      "",
      "Hi Bob, I am the Procurement Director. Please send us your catalog and pricing."
    ].join("\r\n");
    const watchOutcome = await watcher.applyMessage(salesUser, rawReply);
    assert.equal(watchOutcome, "reply");
    const leadAfterReply = store.leads.find((item) => item.id === invLead.id)!;
    assert.equal(leadAfterReply.email, "director@gulf-aluminum.sa", "expected replying email promoted to primary");
    assert.ok(leadAfterReply.extraEmails?.some((item) => item.email.toLowerCase() === "sales@gulf-aluminum.sa"), "expected previous primary preserved in extraEmails");

    // 10) Manual decision-maker lookup (Hunter / Clearout mocked)
    setEmailVerificationPolicyRuntime(serializeEmailVerificationPolicy({
      enabled: true,
      provider: "hunter",
      apiKey: "mock-hunter-key",
      staleDays: 30,
      blockStatuses: ["INVALID"],
      requireVerified: false
    }));
    setDecisionMakerLookupFetchForTest((async (url: string | URL) => {
      const target = String(url);
      if (target.includes("domain-search")) {
        return new Response(JSON.stringify({
          data: {
            domain: "gulf-aluminum.sa",
            emails: [
              { value: "ceo@gulf-aluminum.sa", first_name: "Faisal", last_name: "Al-Saud", position: "CEO", confidence: 95, verification: { status: "valid" } }
            ]
          }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }) as unknown as typeof fetch);
    try {
      const enrichRes = await request("/api/contacts/enrich-lookup", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          entityType: "lead",
          entityId: invLead.id,
          providers: ["hunter", "apollo", "clearout"],
          domain: "gulf-aluminum.sa"
        })
      });
      assert.equal(enrichRes.status, 200, `enrich lookup failed: ${JSON.stringify(enrichRes.json)}`);
      const enrichResults = enrichRes.json.results as Array<{ email: string; name: string; title: string; source: string }>;
      assert.ok(enrichResults.some((item) => item.email === "ceo@gulf-aluminum.sa" && item.source === "hunter"), "expected Hunter CEO email returned");
    } finally {
      setDecisionMakerLookupFetchForTest(null);
    }

    // 11) Async background website investigate: immediate 202 -> auto-saves report + activity + review notification
    const asyncSubmit = await request("/api/website-investigate", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        urls: ["https://nile-profiles.eg/en/"],
        target: "lead",
        source: "crm",
        async: true
      })
    });
    assert.equal(asyncSubmit.status, 202, `expected 202 for async submit, got ${asyncSubmit.status}: ${JSON.stringify(asyncSubmit.json)}`);
    assert.equal(asyncSubmit.json.accepted, true);
    const asyncTasks = asyncSubmit.json.tasks as Array<{ id: string; entityId: string; status: string }>;
    assert.equal(asyncTasks.length, 1);
    const asyncLeadId = asyncTasks[0].entityId;
    let finalTaskStatus = "";
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const poll = await request(`/api/website-investigate/tasks?entityType=lead&entityId=${encodeURIComponent(asyncLeadId)}`, {
        method: "GET",
        headers: auth
      });
      const hit = ((poll.json.tasks || []) as Array<{ id: string; status: string }>).find((t) => t.id === asyncTasks[0].id);
      if (hit && ["completed", "failed"].includes(hit.status)) {
        finalTaskStatus = hit.status;
        break;
      }
    }
    assert.equal(finalTaskStatus, "completed", "expected async website investigate task to complete in background");
    const asyncHistory = await request(`/api/ai-background-research/lead/${encodeURIComponent(asyncLeadId)}`, {
      method: "GET",
      headers: auth
    });
    assert.ok(asyncHistory.json.research, "expected background research auto-saved for review");
    assert.ok(
      store.internalMessages.some((m) => m.relatedType === "lead" && m.relatedId === asyncLeadId && m.subject.includes("请审阅")),
      "expected review notification created on background completion"
    );

    console.log(JSON.stringify({
      ok: true,
      patchVerified: true,
      leadWebsiteMapped: true,
      chinaDomainBlocked: true,
      websiteInvestigateEndToEnd: true,
      historyPersistedAndRead: true,
      applyBackAndActivityLogged: true,
      multiEmailAndBounceFallback: true,
      replyAutoPromotion: true,
      manualDecisionMakerLookup: true,
      asyncBackgroundAutoSaveAndNotify: true
    }, null, 2));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
