import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import type { AppConfig } from "../src/server/config";
import { loadConfig } from "../src/server/config";
import { requireCrmAuth } from "../src/server/crm-auth";
import { createDatabase, type Database } from "../src/server/db/database";
import { migrate } from "../src/server/db/migrate";
import { Repository } from "../src/server/db/repository";
import { seed } from "../src/server/db/seed";
import { crmIdentityToken, normalizePhone } from "../src/server/services/crm-client";
import { isPrivateAddress } from "../src/server/services/translation";
import { IN_MEMORY_PGLITE } from "./helpers/test-database";

const databases: Database[] = [];

async function createRepo(): Promise<Repository> {
  const config: AppConfig = {
    nodeEnv: "test",
    port: 0,
    webOrigin: "http://localhost:5173",
    databaseClient: "pglite",
    pglitePath: IN_MEMORY_PGLITE,
    sessionMasterKey: randomBytes(32).toString("base64"),
    seedDemo: false,
    allowPrivateAiEndpoints: false
  };
  const database = await createDatabase(config);
  databases.push(database);
  await migrate(database);
  const repository = new Repository(database);
  await seed(database, repository, config);
  return repository;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

describe("Phase 2 security and transport hardening", () => {
  it("blocks IPv4-mapped IPv6, link-local, CGNAT, and loopback addresses against SSRF", () => {
    for (const blocked of [
      "127.0.0.1",
      "0.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "100.100.100.200",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "fe80::1",
      "FC00::1",
      "fd12:3456::1",
      "localhost"
    ]) {
      expect(isPrivateAddress(blocked), blocked).toBe(true);
    }
    for (const allowed of ["1.1.1.1", "8.8.8.8", "104.18.12.34", "2606:4700:4700::1111"]) {
      expect(isPrivateAddress(allowed), allowed).toBe(false);
    }
  });

  it("issues internal-service JWT claim in crmIdentityToken and normalizes 00 international prefixes", () => {
    const secret = "x".repeat(48);
    const token = crmIdentityToken(secret, "user_123");
    const decoded = jwt.verify(token, secret, {
      issuer: "goodjob-crm",
      audience: "goodjob-crm-web",
      algorithms: ["HS256"]
    }) as { sub: string; svc?: string };
    expect(decoded.sub).toBe("user_123");
    expect(decoded.svc).toBe("whatsapp-plugin");
    expect(normalizePhone("0049 170-123456")).toBe("+49170123456");
    expect(normalizePhone("+86 138-0013-8000")).toBe("+8613800138000");
  });

  it("handles malformed percent-encoded cookies as 401 instead of crashing with 500", () => {
    const middleware = requireCrmAuth("s".repeat(48));
    const status = vi.fn().mockReturnThis();
    const json = vi.fn();
    const next = vi.fn();
    const req = {
      header: (name: string) => (name.toLowerCase() === "cookie" ? "gj_session=%E0%A4%A" : undefined)
    } as unknown as Request;
    const res = { status, json } as unknown as Response;

    middleware(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(401);
  });

  it("defaults cliWarm to false in production unless explicitly opted in", () => {
    const prodEnv = {
      NODE_ENV: "production",
      DATABASE_CLIENT: "mysql",
      DATABASE_URL: "mysql://app:password@db.example.test:3306/goodjob_crm",
      SESSION_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
      WEB_ORIGIN: "https://crm.example.test"
    };
    expect(loadConfig(prodEnv).cliWarm).toBe(false);
    expect(loadConfig({ ...prodEnv, GOODJOB_CLI_WARM: "true" }).cliWarm).toBe(true);
  });

  it("batch-reads and transactionally writes/deletes Baileys signal session keys", async () => {
    const repo = await createRepo();
    const account = await repo.createAccount({
      name: "Batch Keys",
      provider: "baileys",
      purposeLabel: "test",
      riskAccepted: true
    });

    await repo.setSessionValues(account.id, [
      { keyType: "session", keyId: "k1", cipherText: "enc-1" },
      { keyType: "session", keyId: "k2", cipherText: "enc-2" }
    ]);
    const loaded = await repo.getSessionValues(account.id, "session", ["k1", "k2", "missing"]);
    expect(loaded.get("k1")).toBe("enc-1");
    expect(loaded.get("k2")).toBe("enc-2");
    expect(loaded.has("missing")).toBe(false);

    await repo.setSessionValues(account.id, [
      { keyType: "session", keyId: "k1", cipherText: "enc-1-updated" },
      { keyType: "session", keyId: "k2", cipherText: null }
    ]);
    const after = await repo.getSessionValues(account.id, "session", ["k1", "k2"]);
    expect(after.get("k1")).toBe("enc-1-updated");
    expect(after.has("k2")).toBe(false);
  });
});
