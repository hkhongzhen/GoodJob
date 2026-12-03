import assert from "node:assert/strict";
import { encryptAiModelApiKey } from "./credential-security.js";
import { setProviderHttpTestTransport } from "./provider-http-client.js";
import { app } from "./server.js";
import { getStore } from "./store.js";
import type { SessionUser } from "./types.js";

const server = app.listen(0);
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("Cannot start whatsapp-translate-test server");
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
const originalAiConfigs = [...store.aiModelConfigs];
const shirley = store.users.find((u) => u.id === "u_sales_shirley") as SessionUser;
assert.ok(shirley);

try {
  const login = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "shirley@goodjob.com", password: "goodjob123" })
  });
  assert.equal(login.response.ok, true);
  const authHeader = { authorization: `Bearer ${String(login.json.token || "")}` };

  // 1. Missing AI model config returns 400 with helpful Chinese message
  store.aiModelConfigs = store.aiModelConfigs.filter((item) => item.ownerId !== shirley.id && item.teamId !== shirley.teamId);
  const unconfigured = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "Hello, send quotation", direction: "inbound" })
  });
  assert.equal(unconfigured.response.status, 400);
  assert.match(String(unconfigured.json.message || ""), /AI 模型配置/);

  // 2. Configure active AI model and mock transport
  store.aiModelConfigs = [
    {
      id: "ai_wa_translate_test",
      name: "Test Translate Model",
      provider: "openai_compatible",
      baseUrl: "https://mock-translate.example/v1",
      model: "gpt-test",
      apiKey: encryptAiModelApiKey("ai_wa_translate_test", "sk-test-translate-key-123456"),
      temperature: 0.3,
      enabled: true,
      ownerId: shirley.id,
      teamId: shirley.teamId,
      updatedAt: new Date().toISOString()
    }
  ];

  // 3. Pure Chinese inbound message skips AI call
  let aiCallCount = 0;
  setProviderHttpTestTransport(async () => {
    aiCallCount += 1;
    return new Response("unexpected", { status: 500 });
  });
  const skipped = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "请问铝型材粉末涂料最低起订量是多少？", direction: "inbound" })
  });
  assert.equal(skipped.response.status, 200);
  assert.equal(skipped.json.skipped, true);
  assert.equal(skipped.json.sourceLang, "zh-CN");
  assert.equal(aiCallCount, 0);

  // 4. Inbound English -> Simplified Chinese via JSON contract
  setProviderHttpTestTransport(async () => {
    aiCallCount += 1;
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            translated: "请问户外建筑铝材用聚酯粉末涂料的单价是多少？",
            sourceLang: "en"
          })
        }
      }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const inbound = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "What is your unit price for outdoor polyester powder coating?", direction: "inbound" })
  });
  assert.equal(inbound.response.status, 200);
  assert.equal(inbound.json.skipped, false);
  assert.equal(inbound.json.sourceLang, "en");
  assert.equal(inbound.json.translated, "请问户外建筑铝材用聚酯粉末涂料的单价是多少？");

  // 5. Outbound Chinese -> English / target language
  setProviderHttpTestTransport(async () => {
    aiCallCount += 1;
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: "Hi, our MOQ is 500 kg per color, and we can ship samples this week."
        }
      }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const outbound = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({
      text: "你好，我们每个颜色起订量 500 公斤，本周就能安排寄样。",
      direction: "outbound",
      targetLang: "en"
    })
  });
  assert.equal(outbound.response.status, 200);
  assert.equal(outbound.json.targetLang, "en");
  assert.match(String(outbound.json.translated), /MOQ is 500 kg/i);
  assert.equal(aiCallCount, 2);

  // 6. CRM context fallback candidates lookup by name when phone not found
  const contextRes = await request("/api/whatsapp/crm-context?phone=&name=Al", {
    headers: authHeader
  });
  assert.equal(contextRes.response.status, 200);
  assert.equal(Array.isArray(contextRes.json.candidates), true);

  // 7. Dedicated qwen-mt-lite translation model coexists with general LLM without replacing it
  const createQwenMt = await request("/api/tools/ai-config", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({
      provider: "qwen_mt",
      protocol: "openai-compatible",
      name: "千问专职翻译 (qwen-mt-lite)",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen-mt-lite",
      apiKey: "sk-qwen-mt-test-key-123456",
      useLeadFinder: false,
      useScoring: false,
      useEmailDraft: false,
      useExam: false
    })
  });
  assert.equal(createQwenMt.response.status, 200);
  const createdMtConfig = createQwenMt.json.config as Record<string, unknown>;
  assert.equal(createdMtConfig.translationOnly, true);
  assert.equal(createdMtConfig.enabled, true);
  const listAfterMt = await request("/api/tools/ai-config", { headers: authHeader });
  assert.equal((listAfterMt.json.config as Record<string, unknown>)?.model, "gpt-test");

  // 8. Connection test for qwen-mt-lite sends only user role + translation_options (no system/temperature)
  const capturedPayloads: Array<Record<string, unknown>> = [];
  setProviderHttpTestTransport(async (_url, init) => {
    const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    capturedPayloads.push(parsed);
    const targetLang = String((parsed.translation_options as Record<string, unknown> | undefined)?.target_lang || "");
    const reply = targetLang === "Chinese"
      ? "您好，请发送你们最新的报价单。"
      : targetLang === "Spanish"
        ? "Hola, nuestro MOQ es de 500 kg por color."
        : "مرحبا، الحد الأدنى للطلب هو 500 كجم لكل لون.";
    return new Response(JSON.stringify({
      choices: [{ message: { content: reply } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  });

  const testMt = await request("/api/tools/ai-config/test", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ id: createdMtConfig.id })
  });
  assert.equal(testMt.response.status, 200);
  assert.equal(testMt.json.ok, true);
  assert.equal((testMt.json.config as Record<string, unknown>)?.webSearchStatus, "unsupported");
  assert.equal(capturedPayloads.length, 1);
  assert.equal((capturedPayloads[0].messages as Array<Record<string, unknown>>).length, 1);
  assert.equal((capturedPayloads[0].messages as Array<Record<string, unknown>>)[0].role, "user");
  assert.equal("temperature" in capturedPayloads[0], false);
  assert.deepEqual(capturedPayloads[0].translation_options, { source_lang: "auto", target_lang: "Chinese" });

  // 9. /api/whatsapp/translate-text prioritizes qwen-mt-lite and forwards target languages cleanly
  const mtInbound = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "Buenos días, ¿cuál es su precio?", direction: "inbound" })
  });
  assert.equal(mtInbound.response.status, 200);
  assert.equal(mtInbound.json.model, "qwen-mt-lite");
  assert.equal(mtInbound.json.sourceLang, "es");

  const mtSpanish = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "你好，起订量 500 公斤。", direction: "outbound", targetLang: "es" })
  });
  assert.equal(mtSpanish.response.status, 200);
  assert.equal(mtSpanish.json.model, "qwen-mt-lite");
  assert.deepEqual(capturedPayloads[2].translation_options, { source_lang: "auto", target_lang: "Spanish" });

  const mtArabicAuto = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({
      text: "你好，起订量 500 公斤。",
      direction: "outbound",
      targetLang: "auto",
      contextHint: "مرحبا بكم، كم الحد الأدنى للطلب؟"
    })
  });
  assert.equal(mtArabicAuto.response.status, 200);
  assert.equal(mtArabicAuto.json.model, "qwen-mt-lite");
  assert.equal(mtArabicAuto.json.targetLang, "ar");
  assert.deepEqual(capturedPayloads[3].translation_options, { source_lang: "auto", target_lang: "Arabic" });

  // 10. Disabling qwen-mt-lite keeps gpt-test enabled and falls back to gpt-test for translation
  const disableMt = await request(`/api/tools/ai-config/${encodeURIComponent(String(createdMtConfig.id))}/current`, {
    method: "PUT",
    headers: authHeader,
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(disableMt.response.status, 200);
  assert.equal((disableMt.json.currentConfig as Record<string, unknown>)?.model, "gpt-test");

  setProviderHttpTestTransport(async () => {
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Hi, MOQ is 500 kg." } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const fallbackOutbound = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "起订量 500 公斤", direction: "outbound", targetLang: "en" })
  });
  assert.equal(fallbackOutbound.response.status, 200);
  assert.equal(fallbackOutbound.json.model, "gpt-test");

  // 11. Standard non-qwen-mt model with useTranslation=true enters dedicated translation slot
  const createCustomTrans = await request("/api/tools/ai-config", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({
      provider: "openai_compatible",
      protocol: "openai-compatible",
      name: "DeepSeek 专职翻译",
      baseUrl: "https://mock-deepseek.example/v1",
      model: "deepseek-chat",
      apiKey: "sk-deepseek-trans-key-123456",
      useLeadFinder: false,
      useScoring: false,
      useEmailDraft: false,
      useExam: false,
      useTranslation: true
    })
  });
  assert.equal(createCustomTrans.response.status, 200);
  const customTransConfig = createCustomTrans.json.config as Record<string, unknown>;
  assert.equal(customTransConfig.useTranslation, true);
  assert.equal(customTransConfig.enabled, true);
  assert.equal((createCustomTrans.json.currentConfig as Record<string, unknown>)?.model, "gpt-test");

  const customTransOutbound = await request("/api/whatsapp/translate-text", {
    method: "POST",
    headers: authHeader,
    body: JSON.stringify({ text: "您好，发一下样品报价。", direction: "outbound", targetLang: "en" })
  });
  assert.equal(customTransOutbound.response.status, 200);
  assert.equal(customTransOutbound.json.model, "deepseek-chat");

  // 12. Chrome MV3 extension origin is allowed even if NODE_ENV=production
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const extOk = await request("/api/health", {
      headers: { origin: "chrome-extension://mfcnngeoclhdaiglofafkjogdpgkelfg" }
    });
    assert.equal(extOk.response.status, 200);
    const extBad = await request("/api/health", {
      headers: { origin: "chrome-extension://invalid-id!" }
    });
    assert.equal(extBad.response.status, 403);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
} finally {
  setProviderHttpTestTransport(null);
  store.aiModelConfigs = originalAiConfigs;
  await store.persist();
  server.close();
}

console.log("whatsapp-translate-test.ts passed");
