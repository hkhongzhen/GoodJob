import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelAccount, ChatMessage, Conversation } from "../src/shared/types";
import type { AppConfig } from "../src/server/config";
import type { Repository } from "../src/server/db/repository";
import { BaileysProvider } from "../src/server/providers/baileys-provider";
import type { RealtimeHub } from "../src/server/realtime";
import type { EncryptionService } from "../src/server/security/encryption";
import type { TranslationService } from "../src/server/services/translation";

const mocks = vi.hoisted(() => ({
  createEncryptedAuthState: vi.fn(),
  downloadMediaMessage: vi.fn(),
  fetchLatestBaileysVersion: vi.fn(),
  fetchLatestWaWebVersion: vi.fn(),
  makeWASocket: vi.fn()
}));

vi.mock("@whiskeysockets/baileys", () => ({
  Browsers: { macOS: vi.fn(() => ["Chrome", "macOS", "14.4.1"]) },
  DisconnectReason: {
    loggedOut: 401,
    forbidden: 403,
    timedOut: 408,
    multideviceMismatch: 411,
    connectionReplaced: 440,
    badSession: 500,
    restartRequired: 515
  },
  downloadMediaMessage: mocks.downloadMediaMessage,
  fetchLatestBaileysVersion: mocks.fetchLatestBaileysVersion,
  fetchLatestWaWebVersion: mocks.fetchLatestWaWebVersion,
  getContentType: vi.fn((content: Record<string, unknown> | undefined) => (content ? Object.keys(content)[0] : undefined)),
  jidNormalizedUser: vi.fn((jid: string) => jid),
  makeWASocket: mocks.makeWASocket,
  normalizeMessageContent: vi.fn((message: unknown) => message)
}));

vi.mock("../src/server/providers/baileys-auth-store.js", () => ({
  createEncryptedAuthState: mocks.createEncryptedAuthState
}));

const account = (status: ChannelAccount["status"] = "logged_out"): ChannelAccount => ({
  id: "account-1",
  name: "Sales account",
  provider: "baileys",
  phone: null,
  avatarUrl: null,
  status,
  purposeLabel: "Sales",
  leadTypes: [],
  region: "Global",
  priority: 1,
  riskAccepted: true,
  lastConnectedAt: null,
  lastEventAt: null,
  lastError: null,
  qrDataUrl: null,
  createdAt: "2026-07-17T00:00:00.000Z",
  updatedAt: "2026-07-17T00:00:00.000Z"
});

function createSocket() {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    ev: {
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        listeners.set(event, handler);
      })
    },
    emit(event: string, payload: unknown) {
      listeners.get(event)?.(payload);
    },
    end: vi.fn(),
    logout: vi.fn(),
    onWhatsApp: vi.fn(),
    sendMessage: vi.fn(),
    updateMediaMessage: vi.fn(),
    signalRepository: {
      lidMapping: {
        getPNForLID: vi.fn().mockResolvedValue(null)
      }
    },
    user: undefined
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function createProvider(initialAccount = account(), mediaStorage?: { save: ReturnType<typeof vi.fn> }) {
  const repository = {
    getAccount: vi.fn().mockResolvedValue(initialAccount),
    getTranslationPreference: vi.fn().mockResolvedValue({
      autoTranslate: true,
      targetLanguage: "zh-CN",
      providerId: null,
      crmAutoCreate: false,
      updatedAt: "2026-07-17T00:00:00.000Z"
    }),
    getMediaRetentionPolicy: vi.fn().mockResolvedValue({
      mode: "days",
      days: 30,
      updatedAt: "2026-07-17T00:00:00.000Z"
    }),
    updateAccountStatus: vi.fn(async (_accountId: string, status: ChannelAccount["status"]) => ({
      ...initialAccount,
      status
    }))
  };
  const realtime = { publish: vi.fn() };
  const translation = { processIncoming: vi.fn().mockResolvedValue(null) };
  const provider = new BaileysProvider(
    repository as unknown as Repository,
    {} as EncryptionService,
    realtime as unknown as RealtimeHub,
    translation as unknown as TranslationService,
    { baileysProxyUrl: undefined } as AppConfig,
    mediaStorage as never
  );
  return { provider, realtime, repository, translation };
}

type ProviderInternals = {
  cancelledConnections: Set<string>;
  connecting: Set<string>;
  inFlightConnections: Map<string, Promise<void>>;
  sockets: Map<string, ReturnType<typeof createSocket>>;
};

describe("BaileysProvider lifecycle", () => {
  beforeEach(() => {
    mocks.createEncryptedAuthState.mockReset();
    mocks.downloadMediaMessage.mockReset();
    mocks.fetchLatestBaileysVersion.mockReset();
    mocks.fetchLatestWaWebVersion.mockReset();
    mocks.makeWASocket.mockReset();
    mocks.createEncryptedAuthState.mockResolvedValue({ state: {}, saveCreds: vi.fn() });
    mocks.fetchLatestBaileysVersion.mockResolvedValue({ version: [2, 3000, 1], isLatest: true });
    mocks.fetchLatestWaWebVersion.mockResolvedValue({ version: [2, 3000, 1056670190], isLatest: true });
    mocks.makeWASocket.mockImplementation(() => createSocket());
  });

  it("cancels and awaits an in-flight connect before shutdown cleanup", async () => {
    const version = createDeferred<{ version: [number, number, number]; isLatest: boolean }>();
    mocks.fetchLatestWaWebVersion.mockReturnValue(version.promise);
    const { provider, repository } = createProvider();
    const internals = provider as unknown as ProviderInternals;

    const firstConnect = provider.connect("account-1");
    await vi.waitFor(() => expect(mocks.fetchLatestWaWebVersion).toHaveBeenCalledOnce());
    const duplicateConnect = provider.connect("account-1");

    expect(duplicateConnect).toBe(firstConnect);
    expect(internals.inFlightConnections.get("account-1")).toBe(firstConnect);
    const shutdown = provider.shutdown();
    expect(internals.cancelledConnections.has("account-1")).toBe(true);
    await expect(provider.connect("account-2")).rejects.toThrow("shutting down");

    let shutdownSettled = false;
    void shutdown.then(() => {
      shutdownSettled = true;
    });
    await Promise.resolve();
    expect(shutdownSettled).toBe(false);
    expect(internals.cancelledConnections.has("account-1")).toBe(true);

    version.resolve({ version: [2, 3000, 1], isLatest: true });
    await expect(firstConnect).rejects.toThrow("cancelled");
    await expect(duplicateConnect).rejects.toThrow("cancelled");
    await shutdown;

    expect(mocks.makeWASocket).not.toHaveBeenCalled();
    expect(repository.getAccount).toHaveBeenCalledTimes(1);
    expect(repository.updateAccountStatus).toHaveBeenCalledTimes(1);
    expect(internals.inFlightConnections.size).toBe(0);
    expect(internals.connecting.size).toBe(0);
    expect(internals.cancelledConnections.size).toBe(0);
  });

  it("closes a socket when shutdown starts during socket construction", async () => {
    const { provider, repository } = createProvider();
    const socket = createSocket();
    let shutdown: Promise<void> | undefined;
    mocks.makeWASocket.mockImplementation(() => {
      shutdown = provider.shutdown();
      return socket;
    });

    await expect(provider.connect("account-1")).rejects.toThrow("cancelled");
    await shutdown;

    expect(repository.getAccount).toHaveBeenCalledTimes(2);
    expect(repository.updateAccountStatus).toHaveBeenCalledTimes(1);
    expect(socket.end).toHaveBeenCalledOnce();
    expect(socket.ev.on).not.toHaveBeenCalled();
    expect((provider as unknown as ProviderInternals).sockets.size).toBe(0);
  });

  it("reports background translation failures on live inbound messages and skips auto-translation for outbound sends", async () => {
    const connectedAccount = account("connected");
    const { provider, realtime, repository, translation } = createProvider(connectedAccount);
    const conversation: Conversation = {
      id: "conversation-1",
      accountId: connectedAccount.id,
      contactId: "contact-1",
      providerConversationId: "12025550123@s.whatsapp.net",
      contactName: "Customer",
      contactPhone: "+12025550123",
      contactAvatarUrl: null,
      unreadCount: 0,
      lastMessage: null,
      lastMessageAt: null,
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z"
    };
    const inboundMessage: ChatMessage = {
      id: "message-inbound-1",
      accountId: connectedAccount.id,
      conversationId: conversation.id,
      providerMessageId: "provider-inbound-1",
      clientMessageId: null,
      direction: "inbound",
      messageType: "text",
      body: "Hello from customer",
      status: "delivered",
      sourceLanguage: "en",
      occurredAt: "2026-07-17T00:00:00.000Z",
      createdAt: "2026-07-17T00:00:00.000Z",
      translations: []
    };
    const sendingMessage: ChatMessage = {
      ...inboundMessage,
      id: "message-1",
      providerMessageId: null,
      clientMessageId: "client-message-1",
      direction: "outbound",
      body: "Hello",
      status: "sending"
    };
    Object.assign(repository, {
      upsertContact: vi.fn().mockResolvedValue({ id: "contact-1", crmContactId: null }),
      upsertConversation: vi.fn().mockResolvedValue(conversation),
      createMessage: vi.fn().mockImplementation(async (input: { direction: string }) =>
        input.direction === "inbound" ? inboundMessage : sendingMessage
      ),
      findMessageByIdempotency: vi.fn().mockResolvedValue(undefined),
      getConversation: vi.fn().mockResolvedValue(conversation),
      updateMessageStatus: vi.fn().mockResolvedValue({
        ...sendingMessage,
        providerMessageId: "provider-message-1",
        status: "accepted"
      })
    });
    const socket = createSocket();
    mocks.makeWASocket.mockReturnValue(socket);
    socket.sendMessage.mockResolvedValue({ key: { id: "provider-message-1" } });
    await provider.connect(connectedAccount.id);

    translation.processIncoming.mockRejectedValue(new Error("translation unavailable"));

    // Outbound send should NOT invoke processIncoming
    await expect(provider.sendMessage({
      accountId: connectedAccount.id,
      conversationId: conversation.id,
      clientMessageId: "client-message-1",
      body: "Hello"
    })).resolves.toMatchObject({ status: "accepted" });
    expect(translation.processIncoming).not.toHaveBeenCalled();

    // Live inbound notify message SHOULD invoke processIncoming and report errors safely
    socket.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id: "provider-inbound-1", remoteJid: "12025550123@s.whatsapp.net", fromMe: false },
          pushName: "Alice",
          message: { conversation: "Hello from customer" }
        }
      ]
    });

    await vi.waitFor(() => expect(realtime.publish).toHaveBeenCalledWith(
      "provider.event.failed",
      connectedAccount.id,
      {
        provider: "baileys",
        event: "translation.processIncoming",
        error: "Automatic translation failed"
      }
    ));
    await provider.shutdown();
  });

  it("does not overwrite contact displayName with operator pushName on fromMe messages, resolves @lid, and downloads inbound media", async () => {
    const connectedAccount = account("connected");
    const mediaStorage = { save: vi.fn().mockResolvedValue("11111111-2222-3333-4444-555555555555.mp4") };
    const { provider, realtime, repository, translation } = createProvider(connectedAccount, mediaStorage);
    const socket = createSocket();
    socket.signalRepository.lidMapping.getPNForLID.mockResolvedValue("491700001122@s.whatsapp.net");
    mocks.makeWASocket.mockReturnValue(socket);
    mocks.downloadMediaMessage.mockResolvedValue(Buffer.from("fake-video-bytes"));

    const upsertContact = vi.fn().mockResolvedValue({ id: "contact-1", crmContactId: null });
    const upsertConversation = vi.fn().mockResolvedValue({ id: "conv-1" });
    const createMessage = vi.fn().mockImplementation(async (input: Record<string, unknown>) => ({
      id: `msg-${String(input.providerMessageId)}`,
      accountId: connectedAccount.id,
      conversationId: "conv-1",
      providerMessageId: input.providerMessageId,
      clientMessageId: null,
      direction: input.direction,
      messageType: input.messageType,
      body: input.body,
      status: input.status,
      sourceLanguage: input.sourceLanguage,
      occurredAt: input.occurredAt,
      createdAt: "2026-07-17T00:00:00.000Z",
      translations: [],
      media: input.media ? { ...(input.media as object), available: false, expiresAt: null } : null
    }));
    const updateMessageMediaStorage = vi.fn().mockResolvedValue({
      id: "msg-vid-1",
      accountId: connectedAccount.id,
      conversationId: "conv-1",
      direction: "inbound",
      messageType: "video",
      body: "[视频]",
      status: "delivered",
      media: { fileName: "video.mp4", mimeType: "video/mp4", sizeBytes: 16, available: true, expiresAt: "2026-08-17T00:00:00.000Z" }
    });
    Object.assign(repository, { upsertContact, upsertConversation, createMessage, updateMessageMediaStorage });

    await provider.connect(connectedAccount.id);

    // 1) Phone-synced outbound message during history sync: must NOT pass Bob Chen's pushName, must NOT translate
    socket.emit("messaging-history.set", {
      contacts: [],
      messages: [
        {
          key: { id: "hist-out-1", remoteJid: "8613800138000@s.whatsapp.net", fromMe: true },
          pushName: "Bob Chen",
          message: { conversation: "Sample sent from phone" },
          messageTimestamp: 1700000000
        }
      ]
    });

    await vi.waitFor(() => expect(upsertContact).toHaveBeenCalledTimes(1));
    expect(upsertContact).toHaveBeenCalledWith(expect.objectContaining({
      phone: "+8613800138000",
      displayName: undefined,
      preserveExistingName: true
    }));
    expect(createMessage).toHaveBeenCalledWith(expect.objectContaining({
      providerMessageId: "hist-out-1",
      direction: "outbound",
      isHistorySync: true
    }));
    expect(translation.processIncoming).not.toHaveBeenCalled();

    // 2) Live inbound video message from @lid JID: resolves PN, classifies as video, and downloads media
    socket.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id: "vid-1", remoteJid: "123456789@lid", fromMe: false },
          pushName: "Hans Buyer",
          message: { videoMessage: { mimetype: "video/mp4", fileLength: 16 } },
          messageTimestamp: Math.floor(Date.now() / 1000)
        }
      ]
    });

    await vi.waitFor(() => expect(updateMessageMediaStorage).toHaveBeenCalledTimes(1));
    expect(upsertContact).toHaveBeenLastCalledWith(expect.objectContaining({
      phone: "+491700001122",
      displayName: "Hans Buyer",
      preserveExistingName: true
    }));
    expect(createMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      providerMessageId: "vid-1",
      messageType: "video",
      isHistorySync: false
    }));
    expect(mediaStorage.save).toHaveBeenCalledWith(Buffer.from("fake-video-bytes"), "video.mp4");
    expect(realtime.publish).toHaveBeenCalledWith("message.status.changed", connectedAccount.id, expect.objectContaining({ id: "msg-vid-1" }));
    await provider.shutdown();
  });

  it("sends image media with metadata and records the provider message id", async () => {
    const connectedAccount = account("connected");
    const { provider, realtime, repository } = createProvider(connectedAccount);
    const conversation: Conversation = {
      id: "conversation-media",
      accountId: connectedAccount.id,
      contactId: "contact-media",
      providerConversationId: "12025550123@s.whatsapp.net",
      contactName: "Media customer",
      contactPhone: "+12025550123",
      contactAvatarUrl: null,
      unreadCount: 0,
      lastMessage: null,
      lastMessageAt: null,
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z"
    };
    const sendingMessage: ChatMessage = {
      id: "message-media",
      accountId: connectedAccount.id,
      conversationId: conversation.id,
      providerMessageId: null,
      clientMessageId: "client-media-1",
      direction: "outbound",
      messageType: "image",
      body: "Product photo",
      status: "sending",
      sourceLanguage: "en",
      occurredAt: "2026-07-17T00:00:00.000Z",
      createdAt: "2026-07-17T00:00:00.000Z",
      translations: [],
      media: {
        fileName: "product.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 5,
        available: false,
        expiresAt: null
      }
    };
    Object.assign(repository, {
      createMessage: vi.fn().mockResolvedValue(sendingMessage),
      findMessageByIdempotency: vi.fn().mockResolvedValue(undefined),
      getConversation: vi.fn().mockResolvedValue(conversation),
      updateMessageStatus: vi.fn().mockResolvedValue({
        ...sendingMessage,
        providerMessageId: "provider-media-1",
        status: "accepted"
      })
    });
    const socket = createSocket();
    socket.sendMessage.mockResolvedValue({ key: { id: "provider-media-1" } });
    (provider as unknown as ProviderInternals).sockets.set(connectedAccount.id, socket);

    const result = await provider.sendMedia({
      accountId: connectedAccount.id,
      conversationId: conversation.id,
      clientMessageId: "client-media-1",
      kind: "image",
      fileName: "product.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from("image"),
      caption: "Product photo"
    });

    expect(repository.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageType: "image",
      media: { fileName: "product.jpg", mimeType: "image/jpeg", sizeBytes: 5 }
    }));
    expect(socket.sendMessage).toHaveBeenCalledWith(conversation.providerConversationId, {
      image: Buffer.from("image"),
      caption: "Product photo",
      mimetype: "image/jpeg"
    });
    expect(result).toMatchObject({ providerMessageId: "provider-media-1", status: "accepted" });
    expect(realtime.publish).toHaveBeenCalledWith("message.status.changed", connectedAccount.id, result);
    await provider.shutdown();
  });

  it("revokes only a sent outbound message using its WhatsApp message key", async () => {
    const connectedAccount = account("connected");
    const { provider, realtime, repository } = createProvider(connectedAccount);
    const conversation = {
      id: "conversation-revoke",
      accountId: connectedAccount.id,
      providerConversationId: "12025550123@s.whatsapp.net"
    } as Conversation;
    const sentMessage = {
      id: "message-revoke",
      accountId: connectedAccount.id,
      conversationId: conversation.id,
      providerMessageId: "provider-message-revoke",
      direction: "outbound",
      revokedAt: null
    } as ChatMessage;
    const revokedMessage = {
      ...sentMessage,
      revokedAt: "2026-07-18T00:00:00.000Z"
    } as ChatMessage;
    Object.assign(repository, {
      getConversation: vi.fn().mockResolvedValue(conversation),
      getMessage: vi.fn().mockResolvedValue(sentMessage),
      markMessageRevoked: vi.fn().mockResolvedValue(revokedMessage)
    });
    const socket = createSocket();
    socket.sendMessage.mockResolvedValue({ key: { id: "revoke-operation" } });
    (provider as unknown as ProviderInternals).sockets.set(connectedAccount.id, socket);

    await expect(provider.revokeMessage(connectedAccount.id, sentMessage.id)).resolves.toBe(revokedMessage);
    expect(socket.sendMessage).toHaveBeenCalledWith(conversation.providerConversationId, {
      delete: {
        remoteJid: conversation.providerConversationId,
        fromMe: true,
        id: sentMessage.providerMessageId
      }
    });
    expect(repository.markMessageRevoked).toHaveBeenCalledWith(sentMessage.id);
    expect(realtime.publish).toHaveBeenCalledWith("message.revoked", connectedAccount.id, revokedMessage);
    await provider.shutdown();
  });

  it("stops reconnecting on 440 connectionReplaced and 408 unauthenticated QR timeout, and cleans up listeners", async () => {
    const { provider, repository } = createProvider();
    const deleteSessionValue = vi.fn().mockResolvedValue(undefined);
    Object.assign(repository, { deleteSessionValue });

    const socket1 = createSocket();
    const removeAllListeners = vi.fn();
    Object.assign(socket1.ev, { removeAllListeners });
    mocks.makeWASocket.mockReturnValueOnce(socket1);

    await provider.connect("account-1");
    socket1.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 440 } } }
    });

    await vi.waitFor(() =>
      expect(repository.updateAccountStatus).toHaveBeenCalledWith(
        "account-1",
        "degraded",
        expect.objectContaining({ error: expect.stringContaining("440") })
      )
    );
    expect(removeAllListeners).toHaveBeenCalled();
    expect((provider as unknown as { retryTimers: Map<string, NodeJS.Timeout> }).retryTimers.size).toBe(0);

    // Unauthenticated QR timeout (408) must transition to logged_out instead of looping
    const socket2 = createSocket();
    mocks.makeWASocket.mockReturnValueOnce(socket2);
    await provider.connect("account-1");
    socket2.emit("connection.update", { qr: "mock-qr-payload" });
    socket2.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } }
    });

    await vi.waitFor(() =>
      expect(repository.updateAccountStatus).toHaveBeenCalledWith(
        "account-1",
        "logged_out",
        expect.objectContaining({ error: expect.stringContaining("408") })
      )
    );
    expect((provider as unknown as { retryTimers: Map<string, NodeJS.Timeout> }).retryTimers.size).toBe(0);
    await provider.shutdown();
  });

  it("prefers live fetchLatestWaWebVersion, falls back to fetchLatestBaileysVersion, and clears cache on 405", async () => {
    const { provider } = createProvider();
    await provider.connect("account-1");
    expect(mocks.fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(mocks.fetchLatestBaileysVersion).not.toHaveBeenCalled();
    expect(mocks.makeWASocket).toHaveBeenCalledWith(expect.objectContaining({ version: [2, 3000, 1056670190] }));

    // Clear version cache on 405 so subsequent reconnect fetches live version again
    const internals = provider as unknown as {
      cachedVersion?: { version: [number, number, number]; expiresAt: number };
      sockets: Map<string, ReturnType<typeof createSocket>>;
    };
    internals.cachedVersion = { version: [2, 3000, 1043857760], expiresAt: Date.now() + 60_000 };
    const socket = internals.sockets.get("account-1")!;
    socket.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 405 } } }
    });
    await vi.waitFor(() => expect(internals.cachedVersion).toBeUndefined());

    // Falls back to fetchLatestBaileysVersion when fetchLatestWaWebVersion returns isLatest=false or fails
    await provider.disconnect("account-1", false);
    mocks.fetchLatestWaWebVersion.mockResolvedValueOnce({ version: [2, 3000, 0], isLatest: false });
    mocks.fetchLatestBaileysVersion.mockResolvedValueOnce({ version: [2, 3000, 999], isLatest: true });
    await provider.connect("account-1");
    expect(mocks.fetchLatestBaileysVersion).toHaveBeenCalledTimes(1);
    expect(mocks.makeWASocket).toHaveBeenLastCalledWith(expect.objectContaining({ version: [2, 3000, 999] }));
    await provider.shutdown();
  });

  it("disables full history sync and immediately reconnects on 515 restartRequired without backoff", async () => {
    const { provider, repository } = createProvider();
    const socket1 = createSocket();
    const socket2 = createSocket();
    socket2.user = { id: "8613800138000:1@s.whatsapp.net" } as never;
    Object.assign(repository, { findActiveAccountByPhone: vi.fn().mockResolvedValue(null) });
    mocks.makeWASocket.mockReturnValueOnce(socket1).mockReturnValueOnce(socket2);

    await provider.connect("account-1");
    expect(mocks.makeWASocket).toHaveBeenCalledWith(expect.objectContaining({ syncFullHistory: false }));

    socket1.emit("connection.update", { qr: "scan-me" });
    socket1.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 515 } } }
    });

    await vi.waitFor(() => expect(mocks.makeWASocket).toHaveBeenCalledTimes(2), { timeout: 1_500 });
    expect((provider as unknown as { retryAttempts: Map<string, number> }).retryAttempts.size).toBe(0);

    socket2.emit("connection.update", { connection: "open" });
    await vi.waitFor(() =>
      expect(repository.updateAccountStatus).toHaveBeenCalledWith(
        "account-1",
        "connected",
        expect.objectContaining({ phone: "+8613800138000", qrDataUrl: null })
      )
    );
    await provider.shutdown();
  });

  it("does not hang disconnect(logout=true) when remote socket.logout never settles", async () => {
    vi.useFakeTimers();
    try {
      const { provider, repository } = createProvider();
      const deleteSessionValue = vi.fn().mockResolvedValue(undefined);
      Object.assign(repository, { deleteSessionValue });

      const socket = createSocket();
      socket.logout.mockReturnValue(new Promise(() => {}));
      mocks.makeWASocket.mockReturnValueOnce(socket);

      await provider.connect("account-1");
      const disconnectTask = provider.disconnect("account-1", true);
      await vi.advanceTimersByTimeAsync(2_600);
      await disconnectTask;

      expect(deleteSessionValue).toHaveBeenCalledWith("account-1");
      expect(repository.updateAccountStatus).toHaveBeenCalledWith(
        "account-1",
        "logged_out",
        expect.objectContaining({ error: expect.stringContaining("timed out") })
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
