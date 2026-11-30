/**
 * 发信前邮箱验证路由：策略配置、单个/批量验证、缓存状态查询。
 * 验证结果按「团队 + 邮箱」存放；Key 只加密落库，接口永不回传明文。
 */
import type { Express } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { setAppSetting } from "../app-settings.js";
import {
  ACTIVE_EMAIL_VERIFICATION_PROVIDERS,
  EMAIL_VERIFICATION_POLICY_KEY,
  EMAIL_VERIFICATION_PROVIDERS,
  EMAIL_VERIFICATION_STATUSES,
  addEmailVerifierKey,
  emailVerificationPolicyView,
  getEmailVerification,
  removeEmailVerifierKey,
  resetEmailVerifierKey,
  serializeEmailVerificationPolicy,
  setEmailVerificationPolicyRuntime,
  verifyEmail,
  type ActiveEmailVerificationProvider,
  type EmailVerificationProvider,
  type EmailVerificationRecord
} from "../email-verifier.js";
import { asyncRoute } from "../server-core.js";
import { getStore } from "../store.js";

const MAX_BATCH = 50;
const CONCURRENCY = 4;

const recordView = (record: EmailVerificationRecord) => ({
  email: record.email,
  status: record.status,
  provider: record.provider,
  isRole: record.isRole,
  isCatchAll: record.isCatchAll,
  isDisposable: record.isDisposable,
  reason: record.reason,
  checkedAt: record.checkedAt
});

const emailsSchema = z.array(z.string().trim().min(1).max(254)).min(1).max(MAX_BATCH);

export function registerEmailVerificationRoutes(app: Express) {
  app.get("/api/email-delivery/verification", requireAuth, asyncRoute(async (_req, res) => {
    res.json({ config: emailVerificationPolicyView() });
  }));

  app.put("/api/email-delivery/verification", requireAuth, asyncRoute(async (req, res) => {
    const user = getStore().users.find((item) => item.id === req.user!.id);
    if (!user || !["admin", "super_admin"].includes(user.role)) {
      res.status(403).json({ message: "只有管理员可以调整邮箱验证设置" });
      return;
    }
    const body = z.object({
      enabled: z.boolean(),
      provider: z.enum(EMAIL_VERIFICATION_PROVIDERS as [EmailVerificationProvider, ...EmailVerificationProvider[]]),
      apiKey: z.string().trim().max(300).optional(),
      staleDays: z.number().int().min(1).max(365),
      blockStatuses: z.array(z.enum(EMAIL_VERIFICATION_STATUSES as [string, ...string[]])).max(EMAIL_VERIFICATION_STATUSES.length),
      requireVerified: z.boolean()
    }).parse(req.body || {});
    let raw: string;
    try {
      raw = serializeEmailVerificationPolicy({
        ...body,
        blockStatuses: body.blockStatuses as never,
        apiKey: body.provider === "none" ? undefined : body.apiKey || undefined
      });
    } catch (error) {
      res.status(400).json({ message: error instanceof Error ? error.message : "保存邮箱验证配置失败" });
      return;
    }
    await setAppSetting(EMAIL_VERIFICATION_POLICY_KEY, raw);
    setEmailVerificationPolicyRuntime(raw);
    res.json({ config: emailVerificationPolicyView() });
  }));

  app.post("/api/email-delivery/verification/keys", requireAuth, asyncRoute(async (req, res) => {
    const user = getStore().users.find((item) => item.id === req.user!.id);
    if (!user || !["admin", "super_admin"].includes(user.role)) {
      res.status(403).json({ message: "只有管理员可以管理邮箱验证密钥" });
      return;
    }
    const body = z.object({
      provider: z.enum(ACTIVE_EMAIL_VERIFICATION_PROVIDERS as [ActiveEmailVerificationProvider, ...ActiveEmailVerificationProvider[]]),
      apiKey: z.string().trim().min(1, "请填写 API Key").max(300)
    }).parse(req.body || {});
    let raw: string;
    try {
      raw = addEmailVerifierKey(body.provider, body.apiKey);
    } catch (error) {
      res.status(400).json({ message: error instanceof Error ? error.message : "添加 API Key 失败" });
      return;
    }
    await setAppSetting(EMAIL_VERIFICATION_POLICY_KEY, raw);
    setEmailVerificationPolicyRuntime(raw);
    res.json({ config: emailVerificationPolicyView() });
  }));

  app.delete("/api/email-delivery/verification/keys/:keyId", requireAuth, asyncRoute(async (req, res) => {
    const user = getStore().users.find((item) => item.id === req.user!.id);
    if (!user || !["admin", "super_admin"].includes(user.role)) {
      res.status(403).json({ message: "只有管理员可以管理邮箱验证密钥" });
      return;
    }
    let raw: string;
    try {
      raw = removeEmailVerifierKey(String(req.params.keyId || ""));
    } catch (error) {
      res.status(404).json({ message: error instanceof Error ? error.message : "未找到该 API Key" });
      return;
    }
    await setAppSetting(EMAIL_VERIFICATION_POLICY_KEY, raw);
    setEmailVerificationPolicyRuntime(raw);
    res.json({ config: emailVerificationPolicyView() });
  }));

  app.post("/api/email-delivery/verification/keys/:keyId/reset", requireAuth, asyncRoute(async (req, res) => {
    const user = getStore().users.find((item) => item.id === req.user!.id);
    if (!user || !["admin", "super_admin"].includes(user.role)) {
      res.status(403).json({ message: "只有管理员可以管理邮箱验证密钥" });
      return;
    }
    let raw: string;
    try {
      raw = resetEmailVerifierKey(String(req.params.keyId || ""));
    } catch (error) {
      res.status(404).json({ message: error instanceof Error ? error.message : "未找到该 API Key" });
      return;
    }
    await setAppSetting(EMAIL_VERIFICATION_POLICY_KEY, raw);
    setEmailVerificationPolicyRuntime(raw);
    res.json({ config: emailVerificationPolicyView() });
  }));

  app.post("/api/email-verifications/lookup", requireAuth, asyncRoute(async (req, res) => {
    const { emails } = z.object({ emails: emailsSchema }).parse(req.body || {});
    const results = emails.flatMap((email) => {
      const record = getEmailVerification(req.user!.teamId, email);
      return record ? [recordView(record)] : [];
    });
    res.json({ results });
  }));

  app.post("/api/email-verifications/verify", requireAuth, asyncRoute(async (req, res) => {
    const { emails, force } = z.object({ emails: emailsSchema, force: z.boolean().optional() }).parse(req.body || {});
    const unique = [...new Set(emails.map((item) => item.toLowerCase()))];
    const results: ReturnType<typeof recordView>[] = [];
    const errors: Array<{ email: string; message: string }> = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < unique.length) {
        const email = unique[cursor++];
        try {
          results.push(recordView(await verifyEmail(req.user!.teamId, email, { force })));
        } catch (error) {
          errors.push({ email, message: error instanceof Error ? error.message : "验证失败" });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, unique.length) }, worker));
    res.json({ results, errors });
  }));
}
