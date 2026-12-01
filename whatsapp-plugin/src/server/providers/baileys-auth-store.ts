import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore
} from "@whiskeysockets/baileys";
import pino from "pino";
import { Repository } from "../db/repository.js";
import { EncryptionService } from "../security/encryption.js";

const silentLogger = pino({ level: "silent" });

export async function createEncryptedAuthState(
  accountId: string,
  repository: Repository,
  encryption: EncryptionService
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const read = async <T>(type: string, id: string): Promise<T | null> => {
    const encrypted = await repository.getSessionValue(accountId, type, id);
    if (!encrypted) return null;
    return JSON.parse(encryption.decrypt(encrypted), BufferJSON.reviver) as T;
  };
  const write = async (type: string, id: string, value: unknown): Promise<void> => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    await repository.setSessionValue(accountId, type, id, encryption.encrypt(serialized));
  };

  const creds = (await read<AuthenticationState["creds"]>("creds", "main")) ?? initAuthCreds();
  const baseKeys: SignalKeyStore = {
    get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
      const values: { [id: string]: SignalDataTypeMap[T] } = {};
      if (ids.length === 0) return values;
      const encryptedMap = typeof repository.getSessionValues === "function"
        ? await repository.getSessionValues(accountId, type, ids)
        : new Map<string, string>(
            (await Promise.all(ids.map(async (id) => [id, await repository.getSessionValue(accountId, type, id)] as const)))
              .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
          );
      for (const id of ids) {
        const encrypted = encryptedMap.get(id);
        if (!encrypted) continue;
        let value = JSON.parse(encryption.decrypt(encrypted), BufferJSON.reviver) as SignalDataTypeMap[T];
        if (type === "app-state-sync-key" && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(
            value as unknown as Record<string, unknown>
          ) as unknown as SignalDataTypeMap[T];
        }
        if (value) values[id] = value;
      }
      return values;
    },
    set: async (data: SignalDataSet) => {
      const entries: Array<{ keyType: string; keyId: string; cipherText: string | null }> = [];
      for (const category of Object.keys(data) as Array<keyof SignalDataSet>) {
        const bucket = data[category];
        if (!bucket) continue;
        for (const [id, value] of Object.entries(bucket)) {
          entries.push({
            keyType: category,
            keyId: id,
            cipherText: value ? encryption.encrypt(JSON.stringify(value, BufferJSON.replacer)) : null
          });
        }
      }
      if (entries.length === 0) return;
      if (typeof repository.setSessionValues === "function") {
        await repository.setSessionValues(accountId, entries);
        return;
      }
      await Promise.all(
        entries.map((entry) =>
          entry.cipherText !== null
            ? repository.setSessionValue(accountId, entry.keyType, entry.keyId, entry.cipherText)
            : repository.deleteSessionValue(accountId, entry.keyType, entry.keyId)
        )
      );
    },
    clear: () => repository.deleteSessionValue(accountId)
  };

  const keys = typeof makeCacheableSignalKeyStore === "function"
    ? makeCacheableSignalKeyStore(baseKeys, silentLogger)
    : baseKeys;

  const state: AuthenticationState = { creds, keys };

  let credsSaveChain = Promise.resolve();
  const saveCreds = (): Promise<void> => {
    const next = credsSaveChain
      .catch(() => undefined)
      .then(() => write("creds", "main", creds));
    credsSaveChain = next;
    return next;
  };

  return {
    state,
    saveCreds
  };
}
