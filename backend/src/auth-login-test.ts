import assert from "node:assert/strict";
import express from "express";
import { hashPassword } from "./auth.js";
import { normalizePhone, registerAuthRoutes } from "./routes/auth.js";
import { getStore } from "./store.js";

// 1. Phone normalization unit checks
assert.equal(normalizePhone("13800138000"), "13800138000");
assert.equal(normalizePhone("+86 138-0013-8000"), "13800138000");
assert.equal(normalizePhone("008613800138000"), "13800138000");
assert.equal(normalizePhone("8613800138000"), "13800138000");
assert.equal(normalizePhone("+1 (415) 555-0101"), "+14155550101");

// 2. HTTP route tests for email/phone login + error codes
const store = getStore();
const passwordHash = await hashPassword("Passw0rd!2026");

store.users.push(
  {
    id: "u_phone_login_test",
    name: "Phone User",
    email: "phoneuser@example.com",
    phone: "+86 139-1234-5678",
    password: passwordHash,
    role: "sales",
    avatar: "P",
    teamId: "team_phone_test",
    status: "active",
    authVersion: 1
  },
  {
    id: "u_expired_login_test",
    name: "Expired User",
    email: "expired@example.com",
    phone: "13900001111",
    password: passwordHash,
    role: "sales",
    avatar: "E",
    teamId: "team_phone_test",
    expiresAt: "2020-01-01T00:00:00.000Z",
    status: "active",
    authVersion: 1
  }
);

const app = express();
app.use(express.json());
registerAuthRoutes(app);

const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const address = server.address();
if (!address || typeof address === "string") {
  throw new Error("Failed to bind auth-login-test server");
}
const baseUrl = `http://127.0.0.1:${address.port}`;

async function postLogin(account: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: account, password })
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

try {
  // Case-insensitive email login
  const emailRes = await postLogin("PhoneUser@Example.com", "Passw0rd!2026");
  assert.equal(emailRes.status, 200);
  assert.equal((emailRes.body.user as { id?: string })?.id, "u_phone_login_test");

  // Phone login with plain 11-digit number
  const phoneRes = await postLogin("13912345678", "Passw0rd!2026");
  assert.equal(phoneRes.status, 200);
  assert.equal((phoneRes.body.user as { id?: string })?.id, "u_phone_login_test");

  // Phone login with +86 prefix and spaces
  const prefixPhoneRes = await postLogin("+86 139 1234 5678", "Passw0rd!2026");
  assert.equal(prefixPhoneRes.status, 200);
  assert.equal((prefixPhoneRes.body.user as { id?: string })?.id, "u_phone_login_test");

  // Wrong password -> 401 INVALID_CREDENTIALS
  const badRes = await postLogin("13912345678", "wrong-password");
  assert.equal(badRes.status, 401);
  assert.equal(badRes.body.code, "INVALID_CREDENTIALS");

  // Expired account -> 403 TEAM_EXPIRED
  const expiredRes = await postLogin("13900001111", "Passw0rd!2026");
  assert.equal(expiredRes.status, 403);
  assert.equal(expiredRes.body.code, "TEAM_EXPIRED");
} finally {
  server.close();
}

console.log("auth-login-test.ts passed");
