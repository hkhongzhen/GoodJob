import assert from "node:assert/strict";
import { encryptProviderConfiguration } from "./credential-security.js";
import { getProvider } from "./lead-providers.js";
import { ProviderContractError, type LeadProvider } from "./provider-contract.js";
import { setProviderHttpTestTransport } from "./provider-http-client.js";
import { providerApiKeys, providerKeyId } from "./provider-key-pool.js";
import {
  pruneProviderQuotaKeyUsage,
  recordProviderKeyQuotaUsage,
  resolveProviderQuotaGuard,
  summarizeProviderQuotaGuard,
  updateProviderQuotaGuardPolicy
} from "./provider-quota-guard.js";
import {
  createProviderExecutionContext,
  executeProviderHealth,
  executeProviderPreflight,
  executeProviderSearch
} from "./provider-runtime.js";
import type { ProviderCatalogItem, ProviderConnection } from "./types.js";

function catalogFor(provider: LeadProvider): ProviderCatalogItem {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    id: `provider_${provider.id}`,
    code: provider.id,
    name: provider.name,
    category: provider.category,
    sourceLevel: "identity",
    accessMode: provider.accessMode,
    baseUrl: provider.defaultBaseUrl || "",
    officialDocsUrl: provider.docsUrl,
    capabilities: [...provider.capabilities],
    allowedFields: [
      "company",
      "officialWebsite",
      "country",
      "business",
      "contact",
      "contactInfo",
      "description",
      "confidence",
      "sourceUrl",
      "evidenceSummary",
      "matchedFields"
    ],
    licensePolicy: { requiresKey: provider.requiresKey },
    defaultRatePolicy: {},
    retentionPolicy: { mode: "provider_terms" },
    status: "active",
    version: "policy-1",
    reviewedAt: now,
    createdAt: now,
    updatedAt: now
  };
}

function makeConnection(providerId: string, apiKeys: string[]): ProviderConnection {
  const now = "2026-12-01T00:00:00.000Z";
  const conn: ProviderConnection = {
    id: `pc_${providerId}_test`,
    providerId,
    scope: "personal",
    credentialRef: `cred_${providerId}_test_secret_ref`,
    configurationEncrypted: "",
    status: "active",
    quotaPolicy: {},
    budgetPolicy: {},
    lastHealthAt: now,
    lastHealthStatus: "passed",
    lastErrorCode: "",
    lastHealthMessage: "",
    usage: "",
    ownerId: "owner_quota",
    teamId: "team_quota",
    createdBy: "owner_quota",
    createdAt: now,
    updatedAt: now
  };
  conn.configurationEncrypted = encryptProviderConfiguration(conn, {
    apiKey: apiKeys[0] || "",
    baseUrl: "",
    backupApiKeys: apiKeys.slice(1)
  });
  return conn;
}

const sampleQuery = {
  goal: "Find powder coating buyers",
  productKeywords: "aluminum extrusion",
  countries: "Germany",
  industry: "manufacturing",
  customerType: "manufacturer",
  excludeKeywords: "",
  limit: 5
};

// 1. Default presets verification
const gpDefault = resolveProviderQuotaGuard("google_places", {});
assert.equal(gpDefault.maxCallsPerKey, 950);
assert.equal(gpDefault.freeTierReference, 1000);
assert.equal(gpDefault.period, "monthly");
assert.equal(gpDefault.allowOverQuota, false);

const serperDefault = resolveProviderQuotaGuard("serper", {});
assert.equal(serperDefault.maxCallsPerKey, 2450);
assert.equal(serperDefault.freeTierReference, 2500);
assert.equal(serperDefault.period, "total");
assert.equal(serperDefault.allowOverQuota, false);

// 2. Single-key enforcement + hard-stop + over-quota switch
const googlePlaces = getProvider("google_places")!;
const singleConn = makeConnection("google_places", ["gp-single-key-1"]);
const singleKeyId = providerKeyId(singleConn, "gp-single-key-1");
recordProviderKeyQuotaUsage(singleConn, "google_places", singleKeyId, 949);

const seenKeys: string[] = [];
let persistedCalls = 0;
setProviderHttpTestTransport(async (_url, init) => {
  const headers = new Headers(init?.headers);
  seenKeys.push(headers.get("x-goog-api-key") || headers.get("x-api-key") || "");
  return new Response(JSON.stringify({ places: [] }), { status: 200 });
});

try {
  // 949 -> 950: allowed once
  await executeProviderSearch({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_single_1",
      providerId: "google_places",
      operation: "search",
      purpose: "quota_test"
    }),
    connection: singleConn,
    query: sampleQuery,
    onLogs() {},
    onQuotaUsageUpdated() { persistedCalls += 1; }
  });
  assert.deepEqual(seenKeys, ["gp-single-key-1"]);
  assert.equal(persistedCalls, 1);

  // Now at 950/950 and allowOverQuota=false -> must reject before any HTTP request
  seenKeys.length = 0;
  await assert.rejects(
    executeProviderSearch({
      provider: googlePlaces,
      catalog: catalogFor(googlePlaces),
      context: createProviderExecutionContext({
        teamId: "team_quota",
        ownerId: "owner_quota",
        runId: "run_single_2",
        providerId: "google_places",
        operation: "search",
        purpose: "quota_test"
      }),
      connection: singleConn,
      query: sampleQuery,
      onLogs() {}
    }),
    (err) => err instanceof ProviderContractError && err.code === "PROVIDER_QUOTA_EXHAUSTED"
  );
  assert.deepEqual(seenKeys, []);

  // Health check must still succeed so user can test/add another key
  await executeProviderHealth({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_single_health",
      providerId: "google_places",
      operation: "health",
      purpose: "quota_test"
    }),
    connection: singleConn,
    onLogs() {}
  });
  assert.deepEqual(seenKeys, ["gp-single-key-1"]);

  // Toggle allowOverQuota=true -> search works past 950
  seenKeys.length = 0;
  updateProviderQuotaGuardPolicy(singleConn, "google_places", { allowOverQuota: true });
  await executeProviderSearch({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_single_3",
      providerId: "google_places",
      operation: "search",
      purpose: "quota_test"
    }),
    connection: singleConn,
    query: sampleQuery,
    onLogs() {}
  });
  assert.deepEqual(seenKeys, ["gp-single-key-1"]);
} finally {
  setProviderHttpTestTransport(null);
}

// 3. Multi-key rotation at 950 + hard stop when both reach 950 + preflight check
const dualConn = makeConnection("google_places", ["gp-key-1", "gp-key-2"]);
const dualKey1Id = providerKeyId(dualConn, "gp-key-1");
const dualKey2Id = providerKeyId(dualConn, "gp-key-2");
recordProviderKeyQuotaUsage(dualConn, "google_places", dualKey1Id, 949);

const dualSeenKeys: string[] = [];
setProviderHttpTestTransport(async (_url, init) => {
  dualSeenKeys.push(new Headers(init?.headers).get("x-goog-api-key") || "");
  return new Response(JSON.stringify({ places: [] }), { status: 200 });
});

try {
  // Call 1: Key 1 is at 949 -> uses Key 1 and reaches 950
  await executeProviderSearch({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_dual_1",
      providerId: "google_places",
      operation: "search",
      purpose: "quota_test"
    }),
    connection: dualConn,
    query: sampleQuery,
    onLogs() {}
  });
  // Call 2: Key 1 is now 950 -> automatically rotates to Key 2!
  await executeProviderSearch({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_dual_2",
      providerId: "google_places",
      operation: "search",
      purpose: "quota_test"
    }),
    connection: dualConn,
    query: sampleQuery,
    onLogs() {}
  });
  assert.deepEqual(dualSeenKeys, ["gp-key-1", "gp-key-2"]);

  // Push Key 2 to 950 as well
  recordProviderKeyQuotaUsage(dualConn, "google_places", dualKey2Id, 949);
  const exhaustedSummary = summarizeProviderQuotaGuard("google_places", dualConn, ["gp-key-1", "gp-key-2"]);
  assert.equal(exhaustedSummary.quotaGuard.allKeysExhausted, true);
  assert.equal(exhaustedSummary.quotaGuard.blockedByQuota, true);
  assert.equal(exhaustedSummary.quotaGuard.availableKeyCount, 0);

  dualSeenKeys.length = 0;
  await assert.rejects(
    executeProviderSearch({
      provider: googlePlaces,
      catalog: catalogFor(googlePlaces),
      context: createProviderExecutionContext({
        teamId: "team_quota",
        ownerId: "owner_quota",
        runId: "run_dual_3",
        providerId: "google_places",
        operation: "search",
        purpose: "quota_test"
      }),
      connection: dualConn,
      query: sampleQuery,
      onLogs() {}
    }),
    (err) => err instanceof ProviderContractError && err.code === "PROVIDER_QUOTA_EXHAUSTED"
  );
  assert.deepEqual(dualSeenKeys, []);

  // Reset Key 1 only -> preflight does NOT burn a quota count, and next search uses Key 1
  updateProviderQuotaGuardPolicy(dualConn, "google_places", { resetKeyId: dualKey1Id });
  await executeProviderPreflight({
    provider: googlePlaces,
    catalog: catalogFor(googlePlaces),
    context: createProviderExecutionContext({
      teamId: "team_quota",
      ownerId: "owner_quota",
      runId: "run_dual_preflight",
      providerId: "google_places",
      operation: "search",
      purpose: "quota_test"
    }),
    connection: dualConn,
    onLogs() {}
  });
  const afterPreflight = summarizeProviderQuotaGuard("google_places", dualConn, ["gp-key-1", "gp-key-2"]);
  assert.equal(afterPreflight.keyStats[0]?.used, 0);
} finally {
  setProviderHttpTestTransport(null);
}

// 4. Monthly rollover vs cumulative total + prune deleted key
const serperConn = makeConnection("serper", ["sp-key-1"]);
const serperKey1Id = providerKeyId(serperConn, "sp-key-1");
const dec = new Date("2026-12-15T12:00:00.000Z");
const jan = new Date("2027-01-05T12:00:00.000Z");

const monthlyConn = makeConnection("google_places", ["gp-roll-1"]);
const monthlyKeyId = providerKeyId(monthlyConn, "gp-roll-1");
recordProviderKeyQuotaUsage(monthlyConn, "google_places", monthlyKeyId, 950, dec);
assert.equal(summarizeProviderQuotaGuard("google_places", monthlyConn, ["gp-roll-1"], dec).keyStats[0]?.used, 950);
assert.equal(summarizeProviderQuotaGuard("google_places", monthlyConn, ["gp-roll-1"], jan).keyStats[0]?.used, 0);

recordProviderKeyQuotaUsage(serperConn, "serper", serperKey1Id, 2450, dec);
const serperInJan = summarizeProviderQuotaGuard("serper", serperConn, ["sp-key-1"], jan);
assert.equal(serperInJan.keyStats[0]?.used, 2450);
assert.equal(serperInJan.quotaGuard.blockedByQuota, true);

// Pruning deleted key removes old usage record cleanly
pruneProviderQuotaKeyUsage(dualConn, dualKey2Id);
assert.equal(providerApiKeys({ apiKey: "gp-key-1", baseUrl: "", backupApiKeys: [] }).length, 1);
assert.equal(
  Boolean((dualConn.quotaPolicy.keyUsage as Record<string, unknown> | undefined)?.[dualKey2Id]),
  false
);

console.log("provider-quota-guard-test.ts passed");
