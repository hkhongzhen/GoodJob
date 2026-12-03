import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getContentType,
  jidNormalizedUser,
  makeWASocket,
  normalizeMessageContent,
  type AnyMessageContent,
  type Contact as BaileysContact,
  type WAMessage,
  type WASocket
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { HttpsProxyAgent } from "https-proxy-agent";
import { ProxyAgent } from "undici";
import { isE164PhoneNumber, type ChatMessage, type MessageStatus } from "../../shared/types.js";
import type { AppConfig } from "../config.js";
import { Repository } from "../db/repository.js";
import { RealtimeHub } from "../realtime.js";
import { EncryptionService } from "../security/encryption.js";
import type { MediaStorageService } from "../services/media-storage.js";
import { TranslationService, detectLanguage } from "../services/translation.js";
import { createEncryptedAuthState } from "./baileys-auth-store.js";
import type { ChannelProvider, SendMediaCommand, SendMessageCommand } from "./types.js";

const INBOUND_MEDIA_MAX_BYTES = 15 * 1024 * 1024;
const RECENT_MEDIA_DOWNLOAD_WINDOW_MS = 7 * 86_400_000;
const VERSION_CACHE_TTL_MS = 6 * 3_600_000;
const VERSION_FETCH_TIMEOUT_MS = 3_500;
const LOGOUT_TIMEOUT_MS = 2_500;
const FALLBACK_WA_VERSION: [number, number, number] = [2, 3000, 1056670190];
const MAX_RECONNECT_ATTEMPTS = 10;

const DISCONNECT_STATUS = {
  loggedOut: DisconnectReason.loggedOut ?? 401,
  forbidden: DisconnectReason.forbidden ?? 403,
  timedOut: DisconnectReason.timedOut ?? 408,
  multideviceMismatch: DisconnectReason.multideviceMismatch ?? 411,
  connectionReplaced: DisconnectReason.connectionReplaced ?? 440,
  badSession: DisconnectReason.badSession ?? 500,
  restartRequired: DisconnectReason.restartRequired ?? 515
};

function detachSocketListeners(socket: WASocket): void {
  const ev = socket.ev as unknown as {
    removeAllListeners?: (event?: string) => void;
  };
  if (typeof ev?.removeAllListeners !== "function") return;
  for (const event of [
    "creds.update",
    "connection.update",
    "contacts.upsert",
    "contacts.update",
    "lid-mapping.update",
    "messaging-history.set",
    "messages.upsert",
    "messages.update"
  ]) {
    try {
      ev.removeAllListeners(event);
    } catch {
      // Ignore cleanup errors on already-closed emitters.
    }
  }
}

function phoneFromJid(jid: string): string | null {
  if (!jid.endsWith("@s.whatsapp.net")) return null;
  const user = jid.split("@")[0].split(":")[0].replace(/\D/gu, "");
  const phone = user ? `+${user}` : "";
  return isE164PhoneNumber(phone) ? phone : null;
}

function normalizePhoneCandidateToJid(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("@c.us")) {
    const digits = trimmed.slice(0, -5).split(":")[0].replace(/\D/gu, "");
    const phone = digits ? `+${digits}` : "";
    return isE164PhoneNumber(phone) ? `${digits}@s.whatsapp.net` : null;
  }
  if (!trimmed.includes("@")) {
    const digits = trimmed.replace(/\D/gu, "").replace(/^00+/u, "");
    const phone = digits ? `+${digits}` : "";
    return isE164PhoneNumber(phone) ? `${digits}@s.whatsapp.net` : null;
  }
  const normalized = jidNormalizedUser(trimmed);
  return phoneFromJid(normalized) ? normalized : null;
}

function phoneJidFromCandidates(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const jid = normalizePhoneCandidateToJid(candidate);
    if (jid) return jid;
  }
  return null;
}

function normalizeLidJid(candidate: string | null | undefined): string | null {
  if (!candidate) return null;
  const trimmed = candidate.trim();
  if (!trimmed.endsWith("@lid")) return null;
  return jidNormalizedUser(trimmed);
}

function shouldIgnoreJid(jid: string): boolean {
  return jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@broadcast") || jid.endsWith("@newsletter");
}

function extensionFromMimeType(mimeType: string | null | undefined, fallback: string): string {
  const clean = (mimeType ?? "").toLowerCase().split(";")[0].trim();
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/3gpp": ".3gp",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/wav": ".wav",
    "audio/webm": ".webm",
    "application/pdf": ".pdf"
  };
  return map[clean] ?? fallback;
}

function toNumericLength(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "bigint") return Number(value);
  if (value && typeof value === "object" && "toNumber" in value && typeof (value as { toNumber(): number }).toNumber === "function") {
    const num = (value as { toNumber(): number }).toNumber();
    return Number.isFinite(num) && num >= 0 ? num : 0;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

interface ExtractedMessageContent {
  body: string;
  type: ChatMessage["messageType"];
  media?: { fileName: string; mimeType: string; sizeBytes: number };
  downloadableMedia?: boolean;
}

function textFromMessage(message: WAMessage): ExtractedMessageContent | null {
  const content = normalizeMessageContent(message.message);
  const contentType = getContentType(content);
  if (!content || !contentType) return null;
  if (content.conversation) return { body: content.conversation, type: "text" };
  if (content.extendedTextMessage?.text) return { body: content.extendedTextMessage.text, type: "text" };
  if (content.imageMessage) {
    const mimeType = content.imageMessage.mimetype || "image/jpeg";
    const fileName = `image${extensionFromMimeType(mimeType, ".jpg")}`;
    return {
      body: content.imageMessage.caption?.trim() || "[图片]",
      type: "image",
      media: { fileName, mimeType, sizeBytes: toNumericLength(content.imageMessage.fileLength) },
      downloadableMedia: true
    };
  }
  if (content.videoMessage) {
    const mimeType = content.videoMessage.mimetype || "video/mp4";
    const fileName = `video${extensionFromMimeType(mimeType, ".mp4")}`;
    return {
      body: content.videoMessage.caption?.trim() || "[视频]",
      type: "video",
      media: { fileName, mimeType, sizeBytes: toNumericLength(content.videoMessage.fileLength) },
      downloadableMedia: true
    };
  }
  if (content.documentMessage) {
    const mimeType = content.documentMessage.mimetype || "application/octet-stream";
    const fileName = content.documentMessage.fileName?.trim() || `document${extensionFromMimeType(mimeType, ".bin")}`;
    return {
      body: content.documentMessage.caption?.trim() || fileName,
      type: "file",
      media: { fileName, mimeType, sizeBytes: toNumericLength(content.documentMessage.fileLength) },
      downloadableMedia: true
    };
  }
  if (content.audioMessage) {
    const mimeType = content.audioMessage.mimetype || "audio/ogg";
    const fileName = `voice${extensionFromMimeType(mimeType, ".ogg")}`;
    return {
      body: "[语音消息]",
      type: "audio",
      media: { fileName, mimeType, sizeBytes: toNumericLength(content.audioMessage.fileLength) },
      downloadableMedia: true
    };
  }
  if (content.stickerMessage) {
    const mimeType = content.stickerMessage.mimetype || "image/webp";
    return {
      body: "[贴纸]",
      type: "image",
      media: { fileName: `sticker${extensionFromMimeType(mimeType, ".webp")}`, mimeType, sizeBytes: toNumericLength(content.stickerMessage.fileLength) },
      downloadableMedia: true
    };
  }
  if (content.buttonsResponseMessage?.selectedDisplayText) {
    return { body: content.buttonsResponseMessage.selectedDisplayText, type: "text" };
  }
  if (content.listResponseMessage?.title) return { body: content.listResponseMessage.title, type: "text" };
  return null;
}

function statusFromBaileys(value: number | null | undefined): MessageStatus {
  if (value === undefined || value === null) return "unknown";
  if (value >= 4) return "read";
  if (value === 3) return "delivered";
  if (value === 2 || value === 1) return "accepted";
  return "unknown";
}

class ConnectionCancelledError extends Error {
  constructor(message = "Baileys connection was cancelled") {
    super(message);
    this.name = "ConnectionCancelledError";
  }
}

export class BaileysProvider implements ChannelProvider {
  private readonly sockets = new Map<string, WASocket>();
  private readonly connected = new Set<string>();
  private readonly connecting = new Set<string>();
  private readonly inFlightConnections = new Map<string, Promise<void>>();
  private readonly cancelledConnections = new Set<string>();
  private readonly connectionUpdateQueues = new Map<string, Promise<void>>();
  private readonly pendingCredsSaves = new Map<string, Promise<void>>();
  private readonly pendingSends = new Map<string, Promise<ChatMessage>>();
  private readonly lidToPhoneJid = new Map<string, Map<string, string>>();
  private readonly qrPendingAccounts = new Set<string>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly logger = pino({ level: "silent" });
  private readonly lifecycleLogger = pino({
    name: "baileys-provider",
    level: process.env.NODE_ENV === "test" ? "silent" : "info"
  });
  private readonly proxyAgent?: HttpsProxyAgent<string>;
  private readonly fetchDispatcher?: ProxyAgent;
  private cachedVersion?: { version: [number, number, number]; expiresAt: number };
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;

  constructor(
    private readonly repository: Repository,
    private readonly encryption: EncryptionService,
    private readonly realtime: RealtimeHub,
    private readonly translation: TranslationService,
    config: AppConfig,
    private readonly mediaStorage?: MediaStorageService,
    private readonly onInbound?: (message: ChatMessage) => void
  ) {
    if (config.baileysProxyUrl) {
      this.proxyAgent = new HttpsProxyAgent(config.baileysProxyUrl);
      this.fetchDispatcher = new ProxyAgent(config.baileysProxyUrl);
    }
  }

  connect(accountId: string): Promise<void> {
    if (this.shuttingDown) {
      return Promise.reject(new ConnectionCancelledError("Baileys provider is shutting down"));
    }
    const pending = this.inFlightConnections.get(accountId);
    if (pending) return pending;
    if (this.sockets.has(accountId)) return Promise.resolve();

    this.cancelledConnections.delete(accountId);
    this.connecting.add(accountId);
    let tracked: Promise<void>;
    tracked = this.connectOnce(accountId).finally(() => {
      this.connecting.delete(accountId);
      if (this.inFlightConnections.get(accountId) === tracked) {
        this.inFlightConnections.delete(accountId);
      }
    });
    this.inFlightConnections.set(accountId, tracked);
    return tracked;
  }

  private async connectOnce(accountId: string): Promise<void> {
    const account = await this.repository.getAccount(accountId);
    this.throwIfConnectionCancelled(accountId);
    if (!account || account.provider !== "baileys") throw new Error("Baileys account not found");
    if (!account.riskAccepted) throw new Error("Non-official channel risk must be accepted before connecting");

    const connecting = await this.repository.updateAccountStatus(accountId, "connecting");
    this.throwIfConnectionCancelled(accountId);
    this.realtime.publish("account.connection.changed", accountId, connecting);
    let socket: WASocket | undefined;
    try {
      const { state, saveCreds } = await createEncryptedAuthState(accountId, this.repository, this.encryption);
      this.throwIfConnectionCancelled(accountId);
      const requestOptions = this.fetchDispatcher
        ? ({ dispatcher: this.fetchDispatcher } as RequestInit)
        : undefined;
      const version = await this.resolveBaileysVersion(requestOptions);
      this.throwIfConnectionCancelled(accountId);
      const currentAccount = await this.repository.getAccount(accountId);
      this.throwIfConnectionCancelled(accountId);
      if (!currentAccount) throw new ConnectionCancelledError("Baileys account was removed while connecting");

      socket = makeWASocket({
        auth: state,
        version,
        logger: this.logger,
        browser: Browsers.macOS("Chrome"),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        shouldIgnoreJid,
        ...(this.proxyAgent ? { agent: this.proxyAgent, fetchAgent: this.proxyAgent } : {}),
        ...(requestOptions ? { options: requestOptions } : {})
      });
      this.throwIfConnectionCancelled(accountId);
      const activeSocket = socket;
      this.sockets.set(accountId, activeSocket);
      const isCurrentSocket = () => !this.isConnectionCancelled(accountId) && this.sockets.get(accountId) === activeSocket;
      activeSocket.ev.on("creds.update", () => {
        if (!isCurrentSocket()) return;
        const saveTask = saveCreds().catch((error) => this.publishProviderError(accountId, "creds.update", error));
        this.pendingCredsSaves.set(accountId, saveTask);
        void saveTask.finally(() => {
          if (this.pendingCredsSaves.get(accountId) === saveTask) this.pendingCredsSaves.delete(accountId);
        });
      });
      activeSocket.ev.on("connection.update", (update) => this.enqueueConnectionUpdate(accountId, activeSocket, update));
      activeSocket.ev.on("contacts.upsert", (contacts) => {
        if (!isCurrentSocket()) return;
        this.runProviderEvent(accountId, "contacts.upsert", () => this.handleContacts(accountId, contacts));
      });
      activeSocket.ev.on("contacts.update", (contacts) => {
        if (!isCurrentSocket()) return;
        this.runProviderEvent(accountId, "contacts.update", () => this.handleContacts(accountId, contacts));
      });
      activeSocket.ev.on("lid-mapping.update" as never, ((mapping: { lid?: string; pn?: string } | Array<{ lid?: string; pn?: string }>) => {
        if (!isCurrentSocket()) return;
        const items = Array.isArray(mapping) ? mapping : [mapping];
        for (const entry of items) {
          this.rememberLidMapping(accountId, entry?.lid, entry?.pn);
        }
      }) as never);
      activeSocket.ev.on("messaging-history.set", (history) => {
        if (!isCurrentSocket()) return;
        this.runProviderEvent(accountId, "messaging-history.contacts", () => this.handleContacts(accountId, history.contacts));
        this.runProviderEvent(accountId, "messaging-history.messages", () => this.handleMessages(accountId, history.messages, { isHistorySync: true }));
      });
      activeSocket.ev.on("messages.upsert", ({ messages, type }) => {
        if (!isCurrentSocket()) return;
        this.runProviderEvent(accountId, "messages.upsert", () => this.handleMessages(accountId, messages, { isHistorySync: type !== "notify" }));
      });
      activeSocket.ev.on("messages.update", (updates) => {
        if (!isCurrentSocket()) return;
        this.runProviderEvent(accountId, "messages.update", () => Promise.all(
          updates.map(async (update) => {
            if (!update.key.id || update.update.status === undefined) return;
            const existing = await this.repository.findMessageByIdempotency(accountId, update.key.id);
            if (!existing) return;
            const message = await this.repository.updateMessageStatusMonotonic(existing.id, statusFromBaileys(update.update.status));
            this.realtime.publish("message.status.changed", accountId, message);
          })
        ).then(() => undefined));
      });
    } catch (error) {
      if (socket) {
        detachSocketListeners(socket);
        if (this.sockets.get(accountId) === socket) this.sockets.delete(accountId);
        socket.end(new Error("Connection cancelled before initialization completed"));
      }
      if (error instanceof ConnectionCancelledError || this.isConnectionCancelled(accountId)) throw error;

      const reason = error instanceof Error ? error.message : "Unable to connect";
      const failed = await this.repository.updateAccountStatus(accountId, "degraded", { error: reason });
      this.throwIfConnectionCancelled(accountId);
      this.realtime.publish("account.connection.changed", accountId, failed);
      this.sockets.delete(accountId);
      throw error;
    }
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label)), ms);
          timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Preload the latest WhatsApp Web protocol version in the background so QR generation starts immediately. */
  warmVersionCache(): void {
    if (process.env.NODE_ENV === "test") return;
    const requestOptions = this.fetchDispatcher
      ? ({ dispatcher: this.fetchDispatcher } as RequestInit)
      : undefined;
    void this.resolveBaileysVersion(requestOptions).catch(() => undefined);
  }

  private async resolveBaileysVersion(requestOptions?: RequestInit): Promise<[number, number, number]> {
    const isTest = process.env.NODE_ENV === "test";
    if (!isTest && this.cachedVersion && this.cachedVersion.expiresAt > Date.now()) {
      return this.cachedVersion.version;
    }
    let lastError: unknown;

    if (typeof fetchLatestWaWebVersion === "function") {
      try {
        const result = await this.withTimeout(
          fetchLatestWaWebVersion(requestOptions),
          VERSION_FETCH_TIMEOUT_MS,
          "fetchLatestWaWebVersion timed out"
        );
        if (result.isLatest && Array.isArray(result.version) && result.version.length === 3) {
          if (!isTest) {
            this.cachedVersion = { version: result.version, expiresAt: Date.now() + VERSION_CACHE_TTL_MS };
          }
          this.lifecycleLogger.info({ source: "wa_web", version: result.version }, "resolved whatsapp web version");
          return result.version;
        }
      } catch (error) {
        lastError = error;
      }
    }

    try {
      const result = await this.withTimeout(
        fetchLatestBaileysVersion(requestOptions),
        VERSION_FETCH_TIMEOUT_MS,
        "fetchLatestBaileysVersion timed out"
      );
      if (Array.isArray(result.version) && result.version.length === 3) {
        if (!isTest) {
          this.cachedVersion = { version: result.version, expiresAt: Date.now() + VERSION_CACHE_TTL_MS };
        }
        this.lifecycleLogger.info({ source: "baileys", version: result.version }, "resolved whatsapp web version");
        return result.version;
      }
    } catch (error) {
      lastError = error;
    }

    if (isTest && lastError !== undefined) throw lastError;
    const fallback = this.cachedVersion?.version ?? FALLBACK_WA_VERSION;
    this.lifecycleLogger.warn({ source: "fallback", version: fallback }, "using fallback whatsapp web version");
    return fallback;
  }

  async disconnect(accountId: string, logout: boolean): Promise<void> {
    this.cancelledConnections.add(accountId);
    const timer = this.retryTimers.get(accountId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(accountId);
    this.retryAttempts.delete(accountId);
    this.qrPendingAccounts.delete(accountId);
    const inFlight = this.inFlightConnections.get(accountId);
    const socket = this.sockets.get(accountId);
    this.sockets.delete(accountId);
    this.connected.delete(accountId);
    let logoutError: string | null = null;
    if (socket) {
      detachSocketListeners(socket);
      try {
        if (logout) await this.withTimeout(socket.logout(), LOGOUT_TIMEOUT_MS, "Remote logout timed out");
        else socket.end(new Error("Disconnected by operator"));
      } catch (error) {
        logoutError = error instanceof Error ? error.message : "Remote logout failed";
        socket.end(new Error("Local session closed after remote logout failure"));
        this.publishProviderError(accountId, "logout", error);
      }
    }
    await Promise.allSettled([
      inFlight,
      this.connectionUpdateQueues.get(accountId),
      this.pendingCredsSaves.get(accountId)
    ]);
    if (logout) await this.repository.deleteSessionValue(accountId);
    const updated = await this.repository.updateAccountStatus(accountId, "logged_out", { error: logoutError });
    this.realtime.publish("account.connection.changed", accountId, updated);
  }

  async sendMessage(command: SendMessageCommand): Promise<ChatMessage> {
    const sendKey = `${command.accountId}:${command.clientMessageId}`;
    const pending = this.pendingSends.get(sendKey);
    if (pending) return pending;
    const task = this.sendMessageOnce(command);
    this.pendingSends.set(sendKey, task);
    try {
      return await task;
    } finally {
      if (this.pendingSends.get(sendKey) === task) this.pendingSends.delete(sendKey);
    }
  }

  async sendMedia(command: SendMediaCommand): Promise<ChatMessage> {
    const sendKey = `${command.accountId}:${command.clientMessageId}`;
    const pending = this.pendingSends.get(sendKey);
    if (pending) return pending;
    const task = this.sendMediaOnce(command);
    this.pendingSends.set(sendKey, task);
    try {
      return await task;
    } finally {
      if (this.pendingSends.get(sendKey) === task) this.pendingSends.delete(sendKey);
    }
  }

  private async sendMediaOnce(command: SendMediaCommand): Promise<ChatMessage> {
    const account = await this.repository.getAccount(command.accountId);
    const conversation = await this.repository.getConversation(command.conversationId);
    const socket = this.sockets.get(command.accountId);
    if (!account || account.status !== "connected" || !socket) throw new Error("Selected account is not connected");
    if (!conversation || conversation.accountId !== command.accountId) throw new Error("Account and conversation do not match");
    const existing = await this.repository.findMessageByIdempotency(command.accountId, undefined, command.clientMessageId);
    if (existing) return existing;

    const body = command.caption || command.fileName;
    const message = await this.repository.createMessage({
      accountId: command.accountId,
      conversationId: command.conversationId,
      clientMessageId: command.clientMessageId,
      direction: "outbound",
      messageType: command.kind,
      body,
      status: "sending",
      sourceLanguage: command.caption ? detectLanguage(command.caption) : null,
      media: { fileName: command.fileName, mimeType: command.mimeType, sizeBytes: command.buffer.byteLength }
    });
    this.realtime.publish("message.accepted", command.accountId, message);
    const content: AnyMessageContent = command.kind === "image"
      ? { image: command.buffer, caption: command.caption || undefined, mimetype: command.mimeType }
      : command.kind === "video"
        ? { video: command.buffer, caption: command.caption || undefined, mimetype: command.mimeType, fileName: command.fileName }
        : { document: command.buffer, caption: command.caption || undefined, mimetype: command.mimeType, fileName: command.fileName };
    try {
      const result = await socket.sendMessage(conversation.providerConversationId, content);
      const accepted = await this.repository.updateMessageStatus(message.id, "accepted", result?.key.id ?? undefined);
      this.realtime.publish("message.status.changed", command.accountId, accepted);
      return accepted;
    } catch (error) {
      const failed = await this.repository.updateMessageStatus(message.id, "failed");
      this.realtime.publish("message.status.changed", command.accountId, failed);
      throw error;
    }
  }

  async revokeMessage(accountId: string, messageId: string): Promise<ChatMessage> {
    const account = await this.repository.getAccount(accountId);
    const message = await this.repository.getMessage(messageId);
    const conversation = message ? await this.repository.getConversation(message.conversationId) : null;
    const socket = this.sockets.get(accountId);
    if (!account || account.status !== "connected" || !socket) throw new Error("Selected account is not connected");
    if (!message || !conversation || message.accountId !== accountId || conversation.accountId !== accountId) throw new Error("Message not found");
    if (message.direction !== "outbound" || !message.providerMessageId) throw new Error("Only sent messages can be revoked");
    if (message.revokedAt) return message;
    await socket.sendMessage(conversation.providerConversationId, {
      delete: {
        remoteJid: conversation.providerConversationId,
        fromMe: true,
        id: message.providerMessageId
      }
    });
    const revoked = await this.repository.markMessageRevoked(message.id);
    this.realtime.publish("message.revoked", accountId, revoked);
    return revoked;
  }

  private async sendMessageOnce(command: SendMessageCommand): Promise<ChatMessage> {
    const account = await this.repository.getAccount(command.accountId);
    const conversation = await this.repository.getConversation(command.conversationId);
    const socket = this.sockets.get(command.accountId);
    if (!account || account.status !== "connected" || !socket) throw new Error("Selected account is not connected");
    if (!conversation || conversation.accountId !== command.accountId) throw new Error("Account and conversation do not match");
    const existing = await this.repository.findMessageByIdempotency(command.accountId, undefined, command.clientMessageId);
    if (existing) return existing;

    const message = await this.repository.createMessage({
      accountId: command.accountId,
      conversationId: command.conversationId,
      clientMessageId: command.clientMessageId,
      direction: "outbound",
      body: command.body,
      status: "sending",
      sourceLanguage: detectLanguage(command.body)
    });
    this.realtime.publish("message.accepted", command.accountId, message);
    try {
      const result = await socket.sendMessage(conversation.providerConversationId, { text: command.body });
      const accepted = await this.repository.updateMessageStatus(message.id, "accepted", result?.key.id ?? undefined);
      this.realtime.publish("message.status.changed", command.accountId, accepted);
      return accepted;
    } catch (error) {
      const failed = await this.repository.updateMessageStatus(message.id, "failed");
      this.realtime.publish("message.status.changed", command.accountId, failed);
      throw error;
    }
  }

  async syncContacts(accountId: string): Promise<{ count: number }> {
    if (!this.connected.has(accountId)) throw new Error("Account is not connected");
    const contacts = await this.repository.listContacts(accountId);
    this.realtime.publish("contact.sync.progress", accountId, {
      status: "completed",
      count: contacts.length,
      note: "Baileys contacts are synchronized from WhatsApp history and contact events"
    });
    return { count: contacts.length };
  }

  async resolveContactAddress(accountId: string, phone: string): Promise<string | null> {
    const account = await this.repository.getAccount(accountId);
    const socket = this.sockets.get(accountId);
    if (!account || account.provider !== "baileys") throw new Error("Baileys account not found");
    if (account.status !== "connected" || !socket) throw new Error("Selected account is not connected");
    if (!isE164PhoneNumber(phone)) return null;
    const matches = await socket.onWhatsApp(phone);
    const match = matches?.find((item) => item.exists);
    if (!match) return null;
    return phoneJidFromCandidates(match.jid) ?? `${phone.slice(1)}@s.whatsapp.net`;
  }

  activeConnectionCount(): number {
    return this.connected.size;
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.shutdownOnce();
    return this.shutdownPromise;
  }

  private async shutdownOnce(): Promise<void> {
    this.shuttingDown = true;
    for (const accountId of this.connecting) this.cancelledConnections.add(accountId);
    for (const accountId of this.sockets.keys()) this.cancelledConnections.add(accountId);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();

    await Promise.allSettled([...this.inFlightConnections.values()]);
    for (const socket of this.sockets.values()) {
      detachSocketListeners(socket);
      socket.end(new Error("Service shutdown"));
    }
    await Promise.allSettled([...this.connectionUpdateQueues.values(), ...this.pendingCredsSaves.values()]);
    this.sockets.clear();
    this.connected.clear();
    this.qrPendingAccounts.clear();
    this.connectionUpdateQueues.clear();
    this.pendingCredsSaves.clear();
    this.pendingSends.clear();
    this.proxyAgent?.destroy();
    await this.fetchDispatcher?.close();
    this.cancelledConnections.clear();
  }

  private enqueueConnectionUpdate(
    accountId: string,
    socket: WASocket,
    update: { connection?: string; qr?: string; lastDisconnect?: { error?: unknown } }
  ): void {
    const previous = this.connectionUpdateQueues.get(accountId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.handleConnectionUpdate(accountId, socket, update))
      .catch((error) => this.publishProviderError(accountId, "connection.update", error));
    this.connectionUpdateQueues.set(accountId, next);
    void next.finally(() => {
      if (this.connectionUpdateQueues.get(accountId) === next) this.connectionUpdateQueues.delete(accountId);
    });
  }

  private runProviderEvent(accountId: string, event: string, handler: () => Promise<void>): void {
    void handler().catch((error) => this.publishProviderError(accountId, event, error));
  }

  private publishProviderError(accountId: string, event: string, error: unknown): void {
    const message = error instanceof Error ? error.message : "Unknown provider event error";
    this.realtime.publish("provider.event.failed", accountId, { provider: "baileys", event, error: message });
  }

  private isConnectionCancelled(accountId: string): boolean {
    return this.shuttingDown || this.cancelledConnections.has(accountId);
  }

  private throwIfConnectionCancelled(accountId: string): void {
    if (this.isConnectionCancelled(accountId)) throw new ConnectionCancelledError();
  }

  private processTranslation(accountId: string, message: ChatMessage): void {
    void this.translation
      .processIncoming(message)
      .catch(() => this.realtime.publish("provider.event.failed", accountId, {
        provider: "baileys",
        event: "translation.processIncoming",
        error: "Automatic translation failed"
      }));
  }

  private async handleConnectionUpdate(
    accountId: string,
    socket: WASocket,
    update: { connection?: string; qr?: string; lastDisconnect?: { error?: unknown } }
  ): Promise<void> {
    if (this.shuttingDown || this.cancelledConnections.has(accountId) || this.sockets.get(accountId) !== socket) return;
    if (update.qr) {
      this.qrPendingAccounts.add(accountId);
      const qrDataUrl = await QRCode.toDataURL(update.qr, { width: 320, margin: 1 });
      if (this.isConnectionCancelled(accountId) || this.sockets.get(accountId) !== socket) return;
      const waiting = await this.repository.updateAccountStatus(accountId, "waiting_qr", { qrDataUrl });
      if (this.isConnectionCancelled(accountId) || this.sockets.get(accountId) !== socket) return;
      this.realtime.publish("account.qr.updated", accountId, waiting);
      this.lifecycleLogger.info({ accountId }, "baileys qr generated");
    }
    if (update.connection === "open") {
      this.retryAttempts.delete(accountId);
      this.qrPendingAccounts.delete(accountId);
      const phone = socket.user?.id ? phoneFromJid(jidNormalizedUser(socket.user.id)) : null;
      if (phone) {
        const [activeConflict, currentAccount] = await Promise.all([
          this.repository.findActiveAccountByPhone(phone, accountId),
          this.repository.getAccount(accountId)
        ]);
        if (this.isConnectionCancelled(accountId) || this.sockets.get(accountId) !== socket) return;
        if (activeConflict) {
          detachSocketListeners(socket);
          this.sockets.delete(accountId);
          this.connected.delete(accountId);
          socket.end(new Error("WhatsApp number is active on another channel account"));
          const sameOwner = Boolean(currentAccount?.ownerUserId && currentAccount.ownerUserId === activeConflict.ownerUserId);
          const conflictTarget = sameOwner ? `account “${activeConflict.name}”` : "another active account";
          const blocked = await this.repository.updateAccountStatus(accountId, "degraded", {
            phone,
            error: `This WhatsApp number is already active on ${conflictTarget}; pause that account before switching channels`
          });
          if (this.isConnectionCancelled(accountId)) return;
          this.realtime.publish("account.connection.changed", accountId, blocked);
          this.lifecycleLogger.warn({ accountId, action: "phone_conflict" }, "baileys connection blocked");
          return;
        }
      }
      this.connected.add(accountId);
      const connected = await this.repository.updateAccountStatus(accountId, "connected", { phone, qrDataUrl: null });
      if (this.isConnectionCancelled(accountId) || this.sockets.get(accountId) !== socket) return;
      this.realtime.publish("account.connection.changed", accountId, connected);
      this.lifecycleLogger.info({ accountId, hasPhone: Boolean(phone) }, "baileys connected");
      return;
    }
    if (update.connection !== "close") return;

    const wasWaitingQr = this.qrPendingAccounts.has(accountId) && !this.connected.has(accountId);
    detachSocketListeners(socket);
    this.sockets.delete(accountId);
    this.connected.delete(accountId);
    this.qrPendingAccounts.delete(accountId);
    if (this.shuttingDown) return;
    const statusCode = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    if (statusCode === 405) {
      this.cachedVersion = undefined;
    }
    if (statusCode === DISCONNECT_STATUS.loggedOut || statusCode === DISCONNECT_STATUS.badSession) {
      await this.repository.deleteSessionValue(accountId);
      const loggedOut = await this.repository.updateAccountStatus(accountId, "logged_out", {
        qrDataUrl: null,
        error: statusCode === DISCONNECT_STATUS.badSession
          ? "WhatsApp 会话状态已损坏（500），已清理本地会话，请重新扫码登录"
          : "WhatsApp logged out this linked device"
      });
      this.realtime.publish("account.connection.changed", accountId, loggedOut);
      this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, action: "logged_out" }, "baileys connection closed");
      return;
    }
    if (statusCode === DISCONNECT_STATUS.connectionReplaced) {
      const degraded = await this.repository.updateAccountStatus(accountId, "degraded", {
        qrDataUrl: null,
        error: "此 WhatsApp 账号已在其他实例/设备接管（440），已停止自动重连以避免冲突"
      });
      this.realtime.publish("account.connection.changed", accountId, degraded);
      this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, action: "connection_replaced" }, "baileys connection closed");
      return;
    }
    if (statusCode === DISCONNECT_STATUS.forbidden || statusCode === DISCONNECT_STATUS.multideviceMismatch) {
      const degraded = await this.repository.updateAccountStatus(accountId, "degraded", {
        qrDataUrl: null,
        error: `WhatsApp 拒绝了本次连接（${statusCode}），已停止自动重连，请检查账号状态后手动重连`
      });
      this.realtime.publish("account.connection.changed", accountId, degraded);
      this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, action: "forbidden_or_mismatch" }, "baileys connection closed");
      return;
    }
    if (wasWaitingQr && statusCode === DISCONNECT_STATUS.timedOut) {
      const timedOut = await this.repository.updateAccountStatus(accountId, "logged_out", {
        qrDataUrl: null,
        error: "扫码登录已超时（408），请点击重新生成二维码"
      });
      this.realtime.publish("account.connection.changed", accountId, timedOut);
      this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, action: "qr_timeout" }, "baileys connection closed");
      return;
    }
    if (statusCode === DISCONNECT_STATUS.restartRequired) {
      this.retryAttempts.delete(accountId);
      const reconnecting = await this.repository.updateAccountStatus(accountId, "reconnecting", {
        qrDataUrl: null,
        error: wasWaitingQr ? "扫码已确认，正在建立安全连接…" : "WhatsApp 要求重启连接流（515），正在立即重连"
      });
      this.realtime.publish("account.connection.changed", accountId, reconnecting);
      this.lifecycleLogger.info({ accountId, statusCode, wasWaitingQr, action: "immediate_restart_515" }, "baileys connection closed");
      const timer = setTimeout(() => {
        this.retryTimers.delete(accountId);
        if (this.isConnectionCancelled(accountId)) return;
        void this.connect(accountId).catch(() => this.scheduleReconnect(accountId));
      }, 150);
      timer.unref();
      this.retryTimers.set(accountId, timer);
      return;
    }

    const attempts = this.retryAttempts.get(accountId) ?? 0;
    if (attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.retryAttempts.delete(accountId);
      const degraded = await this.repository.updateAccountStatus(accountId, "degraded", {
        error: `连续重连失败已达 ${MAX_RECONNECT_ATTEMPTS} 次，已暂停自动重连，请检查网络或重新扫码`
      });
      this.realtime.publish("account.connection.changed", accountId, degraded);
      this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, attempts, action: "max_attempts_degraded" }, "baileys connection closed");
      return;
    }

    const reconnecting = await this.repository.updateAccountStatus(accountId, "reconnecting", {
      error: `Connection closed${statusCode ? ` (${statusCode})` : ""}`
    });
    this.realtime.publish("account.connection.changed", accountId, reconnecting);
    this.lifecycleLogger.warn({ accountId, statusCode, wasWaitingQr, attempt: attempts + 1, action: "schedule_reconnect" }, "baileys connection closed");
    this.scheduleReconnect(accountId);
  }

  private scheduleReconnect(accountId: string): void {
    if (this.shuttingDown || this.cancelledConnections.has(accountId) || this.retryTimers.has(accountId)) return;
    const attempt = (this.retryAttempts.get(accountId) ?? 0) + 1;
    if (attempt > MAX_RECONNECT_ATTEMPTS) {
      this.retryAttempts.delete(accountId);
      void this.repository.updateAccountStatus(accountId, "degraded", {
        error: `连续重连失败已达 ${MAX_RECONNECT_ATTEMPTS} 次，已暂停自动重连，请检查网络或重新扫码`
      }).then((degraded) => this.realtime.publish("account.connection.changed", accountId, degraded)).catch(() => undefined);
      return;
    }
    this.retryAttempts.set(accountId, attempt);
    const baseDelay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
    const jitteredDelay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    const timer = setTimeout(() => {
      this.retryTimers.delete(accountId);
      void this.connect(accountId).catch(() => this.scheduleReconnect(accountId));
    }, jitteredDelay);
    timer.unref();
    this.retryTimers.set(accountId, timer);
  }

  private rememberLidMapping(accountId: string, lidCandidate: string | null | undefined, phoneCandidate: string | null | undefined): void {
    const lid = normalizeLidJid(lidCandidate);
    const phoneJid = phoneJidFromCandidates(phoneCandidate);
    if (!lid || !phoneJid) return;
    let map = this.lidToPhoneJid.get(accountId);
    if (!map) {
      map = new Map<string, string>();
      this.lidToPhoneJid.set(accountId, map);
    }
    map.set(lid, phoneJid);
  }

  private async resolvePhoneJid(accountId: string, ...candidates: Array<string | null | undefined>): Promise<string | null> {
    const direct = phoneJidFromCandidates(...candidates);
    if (direct) {
      for (const candidate of candidates) {
        this.rememberLidMapping(accountId, candidate, direct);
      }
      return direct;
    }
    const accountMap = this.lidToPhoneJid.get(accountId);
    const socket = this.sockets.get(accountId);
    const lidMappingStore = (socket as unknown as {
      signalRepository?: { lidMapping?: { getPNForLID?(lid: string): Promise<string | null | undefined> } };
    })?.signalRepository?.lidMapping;

    for (const candidate of candidates) {
      const lid = normalizeLidJid(candidate);
      if (!lid) continue;
      const cached = accountMap?.get(lid);
      if (cached) return cached;
      if (lidMappingStore?.getPNForLID) {
        try {
          const pn = await lidMappingStore.getPNForLID(lid);
          const resolved = phoneJidFromCandidates(pn);
          if (resolved) {
            this.rememberLidMapping(accountId, lid, resolved);
            return resolved;
          }
        } catch {
          // Ignore transient LID lookup failures and continue checking other candidates.
        }
      }
    }
    return null;
  }

  private downloadAndStoreMedia(
    accountId: string,
    item: WAMessage,
    message: ChatMessage,
    mediaMeta: { fileName: string; mimeType: string; sizeBytes: number },
    retentionDays: number
  ): void {
    if (!this.mediaStorage || typeof downloadMediaMessage !== "function") return;
    const socket = this.sockets.get(accountId);
    if (!socket) return;
    const storage = this.mediaStorage;
    void (async () => {
      try {
        const downloaded = await downloadMediaMessage(
          item,
          "buffer",
          {},
          { logger: this.logger, reuploadRequest: socket.updateMediaMessage }
        );
        if (!Buffer.isBuffer(downloaded) || downloaded.byteLength === 0 || downloaded.byteLength > INBOUND_MEDIA_MAX_BYTES) {
          return;
        }
        const storageKey = await storage.save(downloaded, mediaMeta.fileName);
        const expiresAt = new Date(Date.now() + Math.max(1, retentionDays) * 86_400_000).toISOString();
        const updated = await this.repository.updateMessageMediaStorage(message.id, storageKey, expiresAt, {
          fileName: mediaMeta.fileName,
          mimeType: mediaMeta.mimeType,
          sizeBytes: downloaded.byteLength
        });
        this.realtime.publish("message.status.changed", accountId, updated);
      } catch {
        // Media may already be expired on WhatsApp CDN; keep message metadata intact without failing ingestion.
      }
    })();
  }

  private async handleContacts(accountId: string, contacts: Array<Partial<BaileysContact>>): Promise<void> {
    for (const item of contacts) {
      this.rememberLidMapping(accountId, item.lid, item.phoneNumber ?? item.id);
      const jid = await this.resolvePhoneJid(accountId, item.phoneNumber, item.id, item.lid);
      if (!jid || shouldIgnoreJid(jid)) continue;
      const phone = phoneFromJid(jid);
      if (!phone) continue;
      const savedAddressBookName = item.name?.trim() || undefined;
      const fallbackProfileName = item.notify?.trim() || item.verifiedName?.trim() || undefined;
      const contact = await this.repository.upsertContact({
        accountId,
        providerContactId: jid,
        displayName: savedAddressBookName ?? fallbackProfileName,
        phone,
        avatarUrl: item.imgUrl === "changed" ? undefined : item.imgUrl,
        source: "baileys",
        origin: "whatsapp_sync",
        preserveExistingName: !savedAddressBookName
      });
      this.realtime.publish("contact.upserted", accountId, contact);
    }
  }

  private async handleMessages(accountId: string, messages: WAMessage[], options: { isHistorySync?: boolean } = {}): Promise<void> {
    const isHistorySync = options.isHistorySync === true;
    const accountOwner = await this.repository.getAccount(accountId);
    const ownerUserId = accountOwner?.ownerUserId ?? undefined;
    const [preference, mediaPolicy] = await Promise.all([
      this.repository.getTranslationPreference(ownerUserId),
      this.mediaStorage ? this.repository.getMediaRetentionPolicy(ownerUserId) : Promise.resolve(null)
    ]);

    for (const item of messages) {
      if (!item.key.id) continue;
      const rawRemote = item.key.remoteJid ?? "";
      const rawAlt = (item.key as { remoteJidAlt?: string }).remoteJidAlt ?? "";
      if ((rawRemote && shouldIgnoreJid(rawRemote)) || (rawAlt && shouldIgnoreJid(rawAlt))) continue;
      const remoteJid = await this.resolvePhoneJid(accountId, rawAlt, rawRemote);
      if (!remoteJid || shouldIgnoreJid(remoteJid)) continue;
      const content = textFromMessage(item);
      if (!content) continue;
      const phone = phoneFromJid(remoteJid);
      if (!phone) continue;
      const isOutbound = Boolean(item.key.fromMe);
      const contact = await this.repository.upsertContact({
        accountId,
        providerContactId: remoteJid,
        // WAMessage.pushName on outbound (fromMe) messages is the operator's own WhatsApp name, never the remote contact's name.
        displayName: isOutbound ? undefined : item.pushName,
        phone,
        source: "baileys",
        origin: isOutbound ? "whatsapp_sync" : "inbound_message",
        preserveExistingName: true
      });
      const conversation = await this.repository.upsertConversation({
        accountId,
        contactId: contact.id,
        providerConversationId: remoteJid
      });
      const occurredAtMs = item.messageTimestamp ? Number(item.messageTimestamp) * 1000 : Date.now();
      const timestamp = new Date(occurredAtMs).toISOString();
      const message = await this.repository.createMessage({
        accountId,
        conversationId: conversation.id,
        providerMessageId: item.key.id,
        direction: isOutbound ? "outbound" : "inbound",
        messageType: content.type,
        body: content.body,
        status: isOutbound ? statusFromBaileys(item.status) : "delivered",
        sourceLanguage: detectLanguage(content.body),
        occurredAt: timestamp,
        isHistorySync,
        media: content.media ?? null
      });
      this.realtime.publish(isOutbound ? "message.accepted" : "message.received", accountId, message);

      if (
        content.downloadableMedia
        && content.media
        && mediaPolicy?.mode === "days"
        && !message.media?.available
        && (content.media.sizeBytes === 0 || content.media.sizeBytes <= INBOUND_MEDIA_MAX_BYTES)
        && (!isHistorySync || (Date.now() - occurredAtMs) <= RECENT_MEDIA_DOWNLOAD_WINDOW_MS)
      ) {
        this.downloadAndStoreMedia(accountId, item, message, content.media, mediaPolicy.days);
      }

      if (!isOutbound && preference.crmAutoCreate && !contact.crmContactId) {
        const crmContact = await this.repository.createCrmContact(contact.id);
        this.realtime.publish("crm.contact.created", accountId, crmContact);
      }
      if (!isHistorySync && !isOutbound) {
        this.processTranslation(accountId, message);
        this.onInbound?.(message);
      }
    }
  }
}
