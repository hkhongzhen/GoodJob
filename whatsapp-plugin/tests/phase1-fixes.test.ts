import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/config";
import { createDatabase, type Database } from "../src/server/db/database";
import { migrate } from "../src/server/db/migrate";
import { Repository } from "../src/server/db/repository";
import { seed } from "../src/server/db/seed";
import { detectLanguage } from "../src/server/services/translation";
import { IN_MEMORY_PGLITE } from "./helpers/test-database";

const databases: Database[] = [];

async function createTestRepo(): Promise<Repository> {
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

describe("detectLanguage", () => {
  it("distinguishes Japanese kanji, Korean, Arabic, German, Chinese, and mixed English accurately", () => {
    expect(detectLanguage("見積もりをお願いします")).toBe("ja");
    expect(detectLanguage("견적서를 보내주세요")).toBe("ko");
    expect(detectLanguage("هل يمكنك إرسال عرض السعر؟")).toBe("ar");
    expect(detectLanguage("Hallo, wir brauchen ein Angebot für 500 Stück")).toBe("de");
    expect(detectLanguage("Please send the quote for model 型号A200 today")).toBe("en");
    expect(detectLanguage("你好，请问这款粉末涂料的起订量是多少？")).toBe("zh");
    expect(detectLanguage("Potreste inviare il listino aggiornato?")).toBe("auto");
  });
});

describe("contact naming, conversation deduplication, and history sync ordering", () => {
  it("preserves existing contact names when preserveExistingName is set and upgrades history provider IDs", async () => {
    const repository = await createTestRepo();
    const account = await repository.createAccount({
      name: "Sales WA",
      provider: "baileys",
      purposeLabel: "Sales",
      riskAccepted: true
    });

    const imported = await repository.upsertContact({
      accountId: account.id,
      providerContactId: "history:491701112233",
      displayName: "Hans Mueller",
      phone: "+491701112233",
      source: "baileys",
      origin: "history_import"
    });
    const histConv = await repository.ensureConversationForContact(imported.id);
    expect(histConv.providerConversationId).toBe("history:491701112233");

    // Incoming live message from same phone should upgrade provider IDs and reuse the single conversation
    const upgraded = await repository.upsertContact({
      accountId: account.id,
      providerContactId: "491701112233@s.whatsapp.net",
      displayName: "Some PushName",
      phone: "+491701112233",
      source: "baileys",
      origin: "inbound_message",
      preserveExistingName: true
    });
    expect(upgraded.id).toBe(imported.id);
    expect(upgraded.displayName).toBe("Hans Mueller");
    expect(upgraded.providerContactId).toBe("491701112233@s.whatsapp.net");

    const liveConv = await repository.upsertConversation({
      accountId: account.id,
      contactId: upgraded.id,
      providerConversationId: "491701112233@s.whatsapp.net"
    });
    expect(liveConv.id).toBe(histConv.id);
    expect(liveConv.providerConversationId).toBe("491701112233@s.whatsapp.net");

    const allConvs = await repository.listConversations(account.id);
    expect(allConvs).toHaveLength(1);
  });

  it("keeps lastMessageAt monotonic and does not increment unreadCount during history sync", async () => {
    const repository = await createTestRepo();
    const account = await repository.createAccount({
      name: "Sales WA",
      provider: "baileys",
      purposeLabel: "Sales",
      riskAccepted: true
    });
    const contact = await repository.upsertContact({
      accountId: account.id,
      providerContactId: "201001112233@s.whatsapp.net",
      displayName: "Ahmed",
      phone: "+201001112233",
      source: "baileys"
    });
    const conv = await repository.upsertConversation({
      accountId: account.id,
      contactId: contact.id,
      providerConversationId: "201001112233@s.whatsapp.net"
    });

    await repository.createMessage({
      accountId: account.id,
      conversationId: conv.id,
      providerMessageId: "live-1",
      direction: "inbound",
      body: "Latest message",
      status: "delivered",
      occurredAt: "2026-11-30T10:00:00.000Z"
    });

    await repository.createMessage({
      accountId: account.id,
      conversationId: conv.id,
      providerMessageId: "hist-older-1",
      direction: "inbound",
      body: "Much older synced message",
      status: "delivered",
      occurredAt: "2026-11-20T08:00:00.000Z",
      isHistorySync: true
    });

    const refreshed = await repository.getConversation(conv.id);
    expect(refreshed?.unreadCount).toBe(1);
    expect(new Date(refreshed!.lastMessageAt!).toISOString()).toBe("2026-11-30T10:00:00.000Z");
  });
});
