import assert from "node:assert/strict";
import {
  addEmailVerifierKey,
  assertEmailVerifiedForSend,
  autoPrecheckEmails,
  candidateEmailAddresses,
  classifyVerifierError,
  emailVerificationBlockReason,
  emailVerificationPolicy,
  emailVerificationPolicyView,
  getEmailVerification,
  mapProviderStatus,
  mapReoonStatus,
  precheckEmail,
  removeEmailVerifierKey,
  resetEmailVerificationForTest,
  resetEmailVerifierKey,
  serializeEmailVerificationPolicy,
  setEmailVerificationPolicyRuntime,
  setEmailVerifierDepsForTest,
  verifyEmail
} from "./email-verifier.js";

const team = "team_a";
const noRecord = Object.assign(new Error("nx"), { code: "ENOTFOUND" });
let mxCalls = 0;
const dns = {
  async mx(domain: string) {
    mxCalls++;
    if (domain === "good.com") return [{ exchange: "mx.good.com" }];
    if (domain === "nullmx.com") return [{ exchange: "." }];
    if (domain === "flaky.com") throw Object.assign(new Error("t"), { code: "ETIMEOUT" });
    throw noRecord;
  },
  async hasAddress(domain: string) { return domain === "aonly.com"; }
};
let apiBody: Record<string, unknown> = { status: "valid" };
let apiCalls = 0;
const fakeFetch = (async () => {
  apiCalls++;
  return new Response(JSON.stringify(apiBody), { status: 200 });
}) as unknown as typeof fetch;

resetEmailVerificationForTest();
setEmailVerifierDepsForTest({ dns, fetch: fakeFetch });

// 预筛
assert.equal((await precheckEmail("not-an-email")).status, "INVALID");
assert.equal((await precheckEmail("a@mailinator.com")).status, "DISPOSABLE");
assert.equal((await precheckEmail("a@nullmx.com")).status, "INVALID");
assert.equal((await precheckEmail("a@missing.com")).status, "INVALID");
assert.equal((await precheckEmail("a@aonly.com")).status, "DOMAIN_VALID");
assert.equal((await precheckEmail("a@flaky.com")).status, "UNKNOWN", "DNS 临时故障不应判无效");
const role = await precheckEmail("Sales@good.com");
assert.equal(role.status, "DOMAIN_VALID");
assert.equal(role.isRole, true);

// 状态映射
assert.equal(mapProviderStatus("valid", false), "DELIVERABLE");
assert.equal(mapProviderStatus("invalid", false), "INVALID");
assert.equal(mapProviderStatus("catch-all", false), "CATCH_ALL");
assert.equal(mapProviderStatus("do_not_mail", false), "INVALID");
assert.equal(mapProviderStatus("whatever", false), "UNKNOWN");

// 默认策略：无记录放行；写入无效记录后拦截；有效放行
assert.equal(emailVerificationPolicy().requireVerified, false);
await assertEmailVerifiedForSend(team, "x@good.com");
await verifyEmail(team, "bad@missing.com");
await assert.rejects(() => assertEmailVerifiedForSend(team, "bad@missing.com"), /发信保护/);
await verifyEmail(team, "ok@good.com");
await assertEmailVerifiedForSend(team, "ok@good.com");
assert.equal(emailVerificationBlockReason("team_b", "bad@missing.com"), null, "按团队隔离");

// 缓存：未过期不重复查询
const before = mxCalls;
await verifyEmail(team, "ok@good.com");
assert.equal(mxCalls, before);
await verifyEmail(team, "ok@good.com", { force: true });
assert.equal(mxCalls, before + 1);

assert.equal(mapReoonStatus("safe"), "DELIVERABLE");
assert.equal(mapReoonStatus("disabled"), "INVALID");
assert.equal(mapReoonStatus("spamtrap"), "INVALID");
assert.equal(mapReoonStatus("catch_all"), "CATCH_ALL");
assert.equal(mapReoonStatus("role_account"), "ROLE");
assert.equal(mapReoonStatus("inbox_full"), "UNKNOWN");

// 第三方 API：Key 加密落库、视图不泄露、预筛失败不调 API
const raw = serializeEmailVerificationPolicy({
  enabled: true, provider: "zerobounce", apiKey: "secret-key-123", staleDays: 10,
  blockStatuses: ["INVALID", "DISPOSABLE", "CATCH_ALL"], requireVerified: true
});
assert.ok(!raw.includes("secret-key-123"));
setEmailVerificationPolicyRuntime(raw);
assert.equal(emailVerificationPolicy().apiKey, "secret-key-123");
assert.equal(JSON.stringify(emailVerificationPolicyView()).includes("secret-key-123"), false);
assert.equal(emailVerificationPolicyView().apiKeyConfigured, true);

apiBody = { status: "valid" };
assert.equal((await verifyEmail(team, "api1@good.com")).status, "DELIVERABLE");
assert.equal(apiCalls, 1);
await verifyEmail(team, "api2@missing.com");
assert.equal(apiCalls, 1, "预筛无效不应花钱调 API");
apiBody = { status: "catch-all" };
assert.equal((await verifyEmail(team, "api3@good.com")).status, "CATCH_ALL");
await assert.rejects(() => assertEmailVerifiedForSend(team, "api3@good.com"), /发信保护/);

// Reoon
setEmailVerificationPolicyRuntime(serializeEmailVerificationPolicy({
  enabled: true, provider: "reoon", apiKey: "reoon-key", staleDays: 10, blockStatuses: ["INVALID"], requireVerified: false
}));
apiBody = { status: "invalid", is_disposable: false, overall_score: 3 };
const reoonBad = await verifyEmail(team, "r1@good.com");
assert.equal(reoonBad.status, "INVALID");
assert.match(reoonBad.reason, /Reoon/);
apiBody = { status: "safe", overall_score: 98 };
assert.equal((await verifyEmail(team, "r2@good.com")).status, "DELIVERABLE");

// Clearout.io
setEmailVerificationPolicyRuntime(serializeEmailVerificationPolicy({
  enabled: true, provider: "clearout", apiKey: "clearout-key", staleDays: 10, blockStatuses: ["INVALID", "DISPOSABLE"], requireVerified: false
}));
apiBody = { status: "success", data: { status: "valid", safe_to_send: "yes", catch_all: "no", disposable: "no", role: "no" } };
const clearoutOk = await verifyEmail(team, "c1@good.com");
assert.equal(clearoutOk.status, "DELIVERABLE");
assert.equal(clearoutOk.provider, "clearout");
assert.match(clearoutOk.reason, /Clearout/);
apiBody = { status: "success", data: { status: "valid", catch_all: "yes", disposable: "no", role: "yes" } };
const clearoutCatch = await verifyEmail(team, "c2@good.com");
assert.equal(clearoutCatch.status, "CATCH_ALL");
assert.equal(clearoutCatch.isCatchAll, true);

// Hunter.io Verifier
setEmailVerificationPolicyRuntime(serializeEmailVerificationPolicy({
  enabled: true, provider: "hunter", apiKey: "hunter-key", staleDays: 10, blockStatuses: ["INVALID", "DISPOSABLE"], requireVerified: false
}));
apiBody = { data: { status: "valid", score: 94, accept_all: false, disposable: false, role: false } };
const hunterOk = await verifyEmail(team, "h1@good.com");
assert.equal(hunterOk.status, "DELIVERABLE");
assert.equal(hunterOk.provider, "hunter");
assert.match(hunterOk.reason, /Hunter/);
apiBody = { data: { status: "invalid", score: 12, accept_all: false, disposable: false, role: false } };
assert.equal((await verifyEmail(team, "h2@good.com")).status, "INVALID");

// Truelist.io + 多 Key 顺序轮询 + 用量计数 + 配额/限流自动切换 + 重置/移除
setEmailVerificationPolicyRuntime(serializeEmailVerificationPolicy({
  enabled: true, provider: "truelist", staleDays: 10, blockStatuses: ["INVALID", "DISPOSABLE"], requireVerified: false
}));
const withTl1 = addEmailVerifierKey("truelist", "truelist-key-aaaa-0001");
setEmailVerificationPolicyRuntime(withTl1);
const withTl2 = addEmailVerifierKey("truelist", "truelist-key-bbbb-0002");
assert.ok(!withTl2.includes("truelist-key-aaaa-0001") && !withTl2.includes("truelist-key-bbbb-0002"), "所有多 Key 必须加密存储");
setEmailVerificationPolicyRuntime(withTl2);
const tlView0 = emailVerificationPolicyView();
assert.equal(tlView0.keys.length, 2);
assert.equal(tlView0.keys[0].suffix, "0001");
assert.equal(tlView0.keys[1].suffix, "0002");
assert.equal(tlView0.keys[0].usedCount, 0);
assert.throws(() => addEmailVerifierKey("truelist", "truelist-key-aaaa-0001"), /已添加/);

const seenAuthHeaders: string[] = [];
let key1Mode: "ok" | "quota" | "rate_limit" = "ok";
const truelistFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  assert.ok(url.startsWith("https://api.truelist.io/api/v1/verify_inline?email="));
  assert.equal(init?.method, "POST");
  const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
  seenAuthHeaders.push(auth);
  if (auth === "Bearer truelist-key-aaaa-0001" && key1Mode === "quota") {
    return new Response(JSON.stringify({ error: "Monthly quota exceeded" }), { status: 402 });
  }
  if (auth === "Bearer truelist-key-aaaa-0001" && key1Mode === "rate_limit") {
    return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429 });
  }
  if (url.includes("invalid%40good.com")) {
    return new Response(JSON.stringify({ emails: [{ address: "invalid@good.com", email_state: "email_invalid", email_sub_state: "failed_smtp_check" }] }), { status: 200 });
  }
  if (url.includes("catchall%40good.com")) {
    return new Response(JSON.stringify({ emails: [{ address: "catchall@good.com", email_state: "accept_all", email_sub_state: "accept_all" }] }), { status: 200 });
  }
  if (url.includes("disp%40good.com")) {
    return new Response(JSON.stringify({ emails: [{ address: "disp@good.com", email_state: "risky", email_sub_state: "disposable_address" }] }), { status: 200 });
  }
  if (url.includes("grey%40good.com")) {
    return new Response(JSON.stringify({ emails: [{ address: "grey@good.com", email_state: "unknown", email_sub_state: "failed_greylisted" }] }), { status: 200 });
  }
  if (url.includes("slow%40good.com")) {
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  }
  return new Response(JSON.stringify({ emails: [{ address: "tl@good.com", email_state: "ok", email_sub_state: "email_ok" }] }), { status: 200 });
}) as unknown as typeof fetch;
setEmailVerifierDepsForTest({ fetch: truelistFetch });

// 按添加顺序优先使用 Key #1，并累计用量
const tlOk = await verifyEmail(team, "tl1@good.com");
assert.equal(tlOk.status, "DELIVERABLE");
assert.equal(tlOk.provider, "truelist");
assert.match(tlOk.reason, /Truelist: ok\/email_ok/);
assert.equal(seenAuthHeaders[0], "Bearer truelist-key-aaaa-0001");
assert.equal(emailVerificationPolicyView().keys[0].usedCount, 1);
assert.equal(emailVerificationPolicyView().keys[1].usedCount, 0);

// Truelist 其他状态映射（含 greylisted 应为 UNKNOWN 而非 INVALID）
assert.equal((await verifyEmail(team, "invalid@good.com")).status, "INVALID");
assert.equal((await verifyEmail(team, "catchall@good.com")).status, "CATCH_ALL");
assert.equal((await verifyEmail(team, "disp@good.com")).status, "DISPOSABLE");
assert.equal((await verifyEmail(team, "grey@good.com")).status, "UNKNOWN");
assert.equal(emailVerificationPolicyView().keys[0].usedCount, 5);

// 目标邮局超时（AbortError）应抛出清晰中文提示，且不污染 Key 状态、不重复切备用 Key
const callsBeforeTimeout = seenAuthHeaders.length;
await assert.rejects(() => verifyEmail(team, "slow@good.com"), /验证请求超时（超过 90 秒）/);
assert.equal(seenAuthHeaders.length, callsBeforeTimeout + 1, "超时不应重复消耗备用 Key");
assert.equal(emailVerificationPolicyView().keys[0].lastStatus, "ok", "超时不应把正常 Key 标红异常");

// Key #1 命中 402 配额耗尽 -> 自动切换到 Key #2 并成功，Key #1 进入冷却
key1Mode = "quota";
const failoverRes = await verifyEmail(team, "tl-failover@good.com");
assert.equal(failoverRes.status, "DELIVERABLE");
const afterFailover = emailVerificationPolicyView();
assert.equal(afterFailover.keys[0].lastStatus, "quota_exceeded");
assert.equal(afterFailover.keys[0].inCooldown, true);
assert.equal(afterFailover.keys[1].lastStatus, "ok");
assert.equal(afterFailover.keys[1].usedCount, 1);

// 下一次调用直接跳过冷却中的 Key #1，直接使用 Key #2
const lenBefore = seenAuthHeaders.length;
await verifyEmail(team, "tl-next@good.com");
assert.equal(seenAuthHeaders.length, lenBefore + 1);
assert.equal(seenAuthHeaders[lenBefore], "Bearer truelist-key-bbbb-0002");
assert.equal(emailVerificationPolicyView().keys[1].usedCount, 2);

// 手动重置 Key #1 后，重新恢复优先顺序；再测 429 限流自动切换
setEmailVerificationPolicyRuntime(resetEmailVerifierKey(afterFailover.keys[0].id));
assert.equal(emailVerificationPolicyView().keys[0].inCooldown, false);
key1Mode = "rate_limit";
await verifyEmail(team, "tl-ratelimit@good.com");
assert.equal(emailVerificationPolicyView().keys[0].lastStatus, "rate_limited");
assert.equal(emailVerificationPolicyView().keys[0].inCooldown, true);
assert.equal(emailVerificationPolicyView().keys[1].usedCount, 3);

// 移除 Key #1 后仅剩 Key #2
setEmailVerificationPolicyRuntime(removeEmailVerifierKey(afterFailover.keys[0].id));
assert.equal(emailVerificationPolicyView().keys.length, 1);
assert.equal(emailVerificationPolicyView().keys[0].suffix, "0002");

// 错误分类单元测试
assert.equal(classifyVerifierError(402, "Payment required"), "quota_exceeded");
assert.equal(classifyVerifierError(200, "insufficient credits remaining"), "quota_exceeded");
assert.equal(classifyVerifierError(429, "Too Many Requests"), "rate_limited");
assert.equal(classifyVerifierError(401, "Invalid API key"), "auth_error");

// 恢复 fakeFetch 继续跑原有测试
setEmailVerifierDepsForTest({ fetch: fakeFetch });
setEmailVerificationPolicyRuntime(raw);

// 自动预筛：只做免费预筛，不调 API；手动验证再补调 API
assert.deepEqual(candidateEmailAddresses({ contactInfo: "Sales@Good.com, x", extractedContacts: [{ emails: ["a@good.com", "sales@good.com"] }] }), ["sales@good.com", "a@good.com"]);
apiBody = { status: "valid" };
const callsBefore = apiCalls;
await autoPrecheckEmails(team, ["pre1@good.com", "pre2@missing.com"]);
assert.equal(apiCalls, callsBefore, "自动预筛不应调用第三方 API");
assert.equal(getEmailVerification(team, "pre1@good.com")?.provider, "precheck");
assert.equal(getEmailVerification(team, "pre2@missing.com")?.status, "INVALID");
const manual = await verifyEmail(team, "pre1@good.com");
assert.equal(manual.status, "DELIVERABLE");
assert.equal(manual.provider, "zerobounce");
assert.equal(apiCalls, callsBefore + 1, "手动验证补调一次 API");
await verifyEmail(team, "pre1@good.com");
assert.equal(apiCalls, callsBefore + 1, "已用 API 验证过则走缓存");

// requireVerified：未验证邮箱发送时自动验证
apiBody = { status: "valid" };
assert.equal(getEmailVerification(team, "auto@good.com"), undefined);
await assertEmailVerifiedForSend(team, "auto@good.com");
assert.equal(getEmailVerification(team, "auto@good.com")?.status, "DELIVERABLE");

// 验证服务异常：requireVerified 下保守拒发
const failingFetch = (async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 })) as unknown as typeof fetch;
setEmailVerifierDepsForTest({ fetch: failingFetch });
await assert.rejects(() => assertEmailVerifiedForSend(team, "down@good.com"), /验证服务暂不可用/);

// 关闭后一律放行
setEmailVerificationPolicyRuntime(JSON.stringify({ enabled: false }));
await assertEmailVerifiedForSend(team, "bad@missing.com");

resetEmailVerificationForTest();
console.log("Email verifier tests passed");
process.exit(0);
