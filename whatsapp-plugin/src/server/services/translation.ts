import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import type { ChatMessage, Translation } from "../../shared/types.js";
import type { AppConfig } from "../config.js";
import { Repository } from "../db/repository.js";
import { DomainError } from "../errors.js";
import { RealtimeHub } from "../realtime.js";
import { EncryptionService } from "../security/encryption.js";

/**
 * 翻译用的系统提示词。
 *
 * **与扩展侧 `whatsapp-web-translator/src/provider.js` 的 `TRANSLATOR_SYSTEM_PROMPT`
 * 逐字相同** —— `whatsapp-web-translator/tests/parity.test.mjs` 会把两份抠出来比对，
 * 改一处必须同步另一处，否则 CRM 里的翻译和浏览器里的翻译会出两套译风。
 *
 * ⚠️ 每一句都是踩坑换来的，别删：
 * - `Output the translation only … no original text` —— 少了它，部分模型会回
 *   「Here is the translation: …」，而这句会**原样显示在界面上**。
 * - `Do not think step by step` —— 翻译不需要推理。推理型模型（gpt-5.x / o 系列）
 *   会把绝大部分时间花在内部推理上，这正是「翻译超时」的头号原因。
 * - 保住数字/型号/换行 —— 外贸场景里错一个字就是事故。
 */
export const TRANSLATOR_SYSTEM_PROMPT = [
  "You are a professional B2B trade translator. Translate the user's text into the target language.",
  "Output the translation only: no preamble, no explanation, no notes, no quotes, no original text.",
  "Do not think step by step, do not deliberate, do not restate the request. Translate directly.",
  "Keep names, numbers, currencies, dates, model numbers, URLs and line breaks exactly as they are, and keep the original tone."
].join("\n");

const mockTranslations = new Map<string, string>([
  ["Hola, nos interesan 500 unidades. ¿Podrían compartir el precio FOB?", "您好，我们对 500 件产品感兴趣。可以提供 FOB 报价吗？"],
  ["Necesitamos muestras antes de confirmar el pedido.", "我们需要先收到样品，再确认订单。"],
  ["Could you confirm the lead time for the custom packaging?", "可以确认定制包装的交货周期吗？"],
  ["Can you send the latest catalog?", "可以发送最新的产品目录吗？"],
  ["¿Cuál es la cantidad mínima de pedido?", "最小起订量是多少？"]
]);

function normalizeLanguage(language: string): string {
  return language.toLowerCase().split("-")[0];
}

export function detectLanguage(text: string): string {
  // Check Japanese kana, Korean hangul, and Arabic before Han so Japanese kanji aren't misclassified as Chinese.
  if (/[\u3040-\u309F\u30A0-\u30FF]/u.test(text)) return "ja";
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/u.test(text)) return "ko";
  if (/[\u0600-\u06FF]/u.test(text)) return "ar";
  const hanMatches = text.match(/[\u4E00-\u9FFF]/gu);
  if (hanMatches) {
    const letterMatches = text.match(/\p{L}/gu) ?? hanMatches;
    if (hanMatches.length / Math.max(1, letterMatches.length) >= 0.25) return "zh";
  }
  if (/[а-яё]/iu.test(text)) return "ru";
  if (/\b(hola|gracias|pedido|precio|muestras|necesitamos|cuál|pueden|podrían)\b/iu.test(text)) return "es";
  if (/\b(olá|obrigado|preço|pedido|amostras|vocês)\b/iu.test(text)) return "pt";
  if (/\b(bonjour|merci|prix|commande|échantillon)\b/iu.test(text)) return "fr";
  if (/\b(hallo|danke|preis|angebot|muster|lieferzeit|bestellung)\b/iu.test(text)) return "de";
  if (/\b(the|and|for|with|please|hello|price|sample|order|quote|could|would|can|send|need|thanks)\b/iu.test(text)) return "en";
  return "auto";
}

function isTranslatable(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /^\d+([.,]\d+)?$/u.test(trimmed)) return false;
  if (/^(https?:\/\/|www\.)\S+$/iu.test(trimmed)) return false;
  if (/^[\p{Emoji}\p{Emoji_Presentation}\s]+$/u.test(trimmed)) return false;
  return /\p{L}/u.test(trimmed);
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / cloud metadata range
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/gu, "").split("%")[0];
  if (!normalized || normalized === "::" || normalized === "::1" || normalized === "localhost") return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (mapped.includes(".")) return isPrivateIpv4(mapped);
    const hexParts = mapped.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
    }
    return true;
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:/u.test(normalized) || /^fe[89ab][0-9a-f]:/u.test(normalized)) return true;
  return isPrivateIpv4(normalized);
}

export class TranslationService {
  constructor(
    private readonly repository: Repository,
    private readonly encryption: EncryptionService,
    private readonly realtime: RealtimeHub,
    private readonly config: AppConfig
  ) {}

  async processIncoming(message: ChatMessage): Promise<Translation | null> {
    if (message.direction !== "inbound" || message.messageType === "system") return null;
    const ownerUserId = await this.repository.getMessageOwnerUserId(message.id);
    const preference = await this.repository.getTranslationPreference(ownerUserId ?? undefined);
    if (!preference.autoTranslate) return null;
    return this.translate(message.id, "automatic");
  }

  async translate(messageId: string, trigger: "automatic" | "manual"): Promise<Translation | null> {
    const message = await this.repository.getMessage(messageId);
    if (!message || !isTranslatable(message.body)) return null;

    const ownerUserId = await this.repository.getMessageOwnerUserId(message.id);
    const preference = await this.repository.getTranslationPreference(ownerUserId ?? undefined);
    const sourceLanguage = message.sourceLanguage ?? detectLanguage(message.body);
    if (sourceLanguage !== "auto" && normalizeLanguage(sourceLanguage) === normalizeLanguage(preference.targetLanguage)) return null;
    if (trigger === "automatic" && !preference.autoTranslate) return null;
    if (!preference.providerId) {
      if (trigger === "automatic") return null;
      throw new DomainError("AI_PROVIDER_NOT_CONFIGURED", 409, "Configure an AI Provider before translating messages");
    }

    const profile = await this.repository.getAiProfile(preference.providerId, ownerUserId ?? undefined);
    if (!profile || !profile.enabled) throw new Error("AI Provider is unavailable");

    const pending = await this.repository.createPendingTranslation({
      messageId: message.id,
      sourceLanguage,
      targetLanguage: preference.targetLanguage,
      profileId: profile.id,
      model: profile.model,
      trigger
    });
    if (pending.status === "translated") return pending;

    this.realtime.publish("translation.started", message.accountId, pending);
    try {
      const result =
        profile.kind === "mock"
          ? this.mockTranslate(message.body, preference.targetLanguage)
          : await this.openAiTranslate(
              profile.baseUrl,
              profile.apiKeyCipher,
              profile.model,
              message.body,
              sourceLanguage,
              preference.targetLanguage
            );
      const completed = await this.repository.completeTranslation(pending.id, result.text, result.tokenUsage);
      this.realtime.publish("translation.completed", message.accountId, completed);
      return completed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown translation error";
      const failed = await this.repository.failTranslation(pending.id, reason);
      this.realtime.publish("translation.failed", message.accountId, failed);
      return failed;
    }
  }

  async testProvider(profileId: string, ownerUserId?: string): Promise<{ ok: boolean; text?: string; error?: string }> {
    const profile = await this.repository.getAiProfile(profileId, ownerUserId);
    if (!profile) return { ok: false, error: "AI Provider not found" };
    try {
      const result =
        profile.kind === "mock"
          ? this.mockTranslate("Can you send the latest catalog?", "zh-CN")
          : await this.openAiTranslate(profile.baseUrl, profile.apiKeyCipher, profile.model, "Hello", "en", "zh-CN");
      await this.repository.updateAiProfileTest(profile.id, "success", null);
      return { ok: true, text: result.text };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown provider error";
      await this.repository.updateAiProfileTest(profile.id, "failed", reason);
      return { ok: false, error: reason };
    }
  }

  async completeStructuredJson(profileId: string, ownerUserId: string, system: string, user: string): Promise<{ content: string; model: string; tokenUsage: number }> {
    const profile = await this.repository.getAiProfile(profileId, ownerUserId);
    if (!profile || !profile.enabled) throw new Error("AI Provider is unavailable");
    if (profile.kind !== "openai") throw new Error("Mock Provider cannot run commercial customer analysis");
    const result = await this.openAiChat(profile.baseUrl, profile.apiKeyCipher, profile.model, [
      { role: "system", content: system },
      { role: "user", content: user }
    ]);
    return { ...result, model: profile.model };
  }

  private mockTranslate(text: string, targetLanguage: string): { text: string; tokenUsage: number } {
    const translated = mockTranslations.get(text) ?? `[${targetLanguage} 模拟译文] ${text}`;
    return { text: translated, tokenUsage: Math.ceil((text.length + translated.length) / 3) };
  }

  private async openAiTranslate(
    baseUrl: string | null,
    apiKeyCipher: string | null,
    model: string,
    text: string,
    sourceLanguage: string,
    targetLanguage: string
  ): Promise<{ text: string; tokenUsage: number }> {
    const result = await this.openAiChat(baseUrl, apiKeyCipher, model, [
      {
        role: "system",
        content: TRANSLATOR_SYSTEM_PROMPT
      },
      {
        role: "user",
        content: sourceLanguage === "auto"
          ? `Translate to ${targetLanguage}:\n\n${text}`
          : `Translate from ${sourceLanguage} to ${targetLanguage}:\n\n${text}`
      }
    ]);
    return { text: result.content, tokenUsage: result.tokenUsage };
  }

  private async openAiChat(
    baseUrl: string | null,
    apiKeyCipher: string | null,
    model: string,
    messages: Array<{ role: "system" | "user"; content: string }>
  ): Promise<{ content: string; tokenUsage: number }> {
    if (!baseUrl) throw new Error("AI Base URL is not configured");
    if (!apiKeyCipher) throw new Error("AI API Key is not configured");
    const endpoint = await this.validateEndpoint(baseUrl);
    const apiKey = this.encryption.decrypt(apiKeyCipher);
    const isReasoningModel = /^(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/iu.test(model.trim());
    const requestPayload: Record<string, unknown> = {
      model,
      messages
    };
    if (!isReasoningModel) requestPayload.temperature = 0;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(requestPayload),
      redirect: "error",
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) {
      const safeBody = (await response.text()).slice(0, 300);
      throw new Error(`AI request failed (${response.status}): ${safeBody}`);
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { total_tokens?: number };
    };
    const content = payload.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error("AI response did not contain message content");
    return { content, tokenUsage: payload.usage?.total_tokens ?? 0 };
  }

  validateBaseUrlSyntax(baseUrl: string): URL {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error("AI Base URL is not a valid URL");
    }
    if (url.protocol !== "https:" && !(this.config.allowPrivateAiEndpoints && url.protocol === "http:")) {
      throw new Error("AI Base URL must use HTTPS");
    }
    const hostname = url.hostname.toLowerCase();
    if (!this.config.allowPrivateAiEndpoints && (hostname === "localhost" || hostname.endsWith(".localhost") || isPrivateAddress(hostname))) {
      throw new Error("Private AI endpoints are disabled");
    }
    return url;
  }

  private async validateEndpoint(baseUrl: string): Promise<string> {
    const url = this.validateBaseUrlSyntax(baseUrl);
    const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
    if (!this.config.allowPrivateAiEndpoints && addresses.some((item) => isPrivateAddress(item.address))) {
      throw new Error("Private AI endpoints are disabled");
    }
    const normalized = url.toString().replace(/\/$/u, "");
    if (normalized.endsWith("/chat/completions")) return normalized;
    return normalized.endsWith("/v1") ? `${normalized}/chat/completions` : `${normalized}/v1/chat/completions`;
  }
}
