import { providerKeyId } from "./provider-key-pool.js";
import type { ProviderConnection } from "./types.js";

export type ProviderQuotaPeriod = "monthly" | "total";

export interface ProviderKeyQuotaUsage {
  used: number;
  periodKey: string;
  updatedAt: string;
}

export interface ProviderQuotaPreset {
  maxCallsPerKey: number;
  freeTierReference: number;
  period: ProviderQuotaPeriod;
  note: string;
}

export interface ResolvedProviderQuotaGuard {
  maxCallsPerKey: number;
  freeTierReference: number;
  period: ProviderQuotaPeriod;
  allowOverQuota: boolean;
  periodKey: string;
  note: string;
  keyUsage: Record<string, ProviderKeyQuotaUsage>;
}

export interface ProviderQuotaGuardSummary {
  supported: boolean;
  maxCallsPerKey: number;
  freeTierReference: number;
  period: ProviderQuotaPeriod;
  allowOverQuota: boolean;
  allKeysExhausted: boolean;
  blockedByQuota: boolean;
  totalUsed: number;
  totalLimit: number;
  availableKeyCount: number;
  totalKeyCount: number;
  periodKey: string;
  note: string;
}

export interface ProviderKeyCandidate {
  apiKey: string;
  keyId: string;
  used: number;
  limit: number;
  overQuota: boolean;
}

export interface ProviderQuotaGuardPatch {
  maxCallsPerKey?: number;
  period?: ProviderQuotaPeriod;
  allowOverQuota?: boolean;
  resetKeyId?: string;
  resetAllUsage?: boolean;
}

export const DEFAULT_PROVIDER_QUOTA_PRESETS: Record<string, ProviderQuotaPreset> = {
  google_places: {
    maxCallsPerKey: 950,
    freeTierReference: 1000,
    period: "monthly",
    note: "Google Places 每月约 1000 次免费额度，默认每 Key 调用 950 次自动轮换"
  },
  serper: {
    maxCallsPerKey: 2450,
    freeTierReference: 2500,
    period: "total",
    note: "Serper 免费额度 2500 次（累计总量），默认每 Key 调用 2450 次自动轮换"
  },
  brave: {
    maxCallsPerKey: 1950,
    freeTierReference: 2000,
    period: "monthly",
    note: "Brave Search 每月 2000 次免费额度，默认每 Key 调用 1950 次自动轮换"
  },
  serpapi: {
    maxCallsPerKey: 95,
    freeTierReference: 100,
    period: "monthly",
    note: "SerpApi 每月 100 次免费额度，默认每 Key 调用 95 次自动轮换"
  },
  hunter: {
    maxCallsPerKey: 25,
    freeTierReference: 25,
    period: "monthly",
    note: "Hunter 免费约 25 次/月，可按套餐调整"
  },
  apollo: {
    maxCallsPerKey: 50,
    freeTierReference: 50,
    period: "monthly",
    note: "Apollo 免费额度有限，可按套餐调整"
  },
  clearout: {
    maxCallsPerKey: 95,
    freeTierReference: 100,
    period: "total",
    note: "Clearout 免费试用约 100 次，可按套餐调整"
  },
  pdl: {
    maxCallsPerKey: 95,
    freeTierReference: 100,
    period: "monthly",
    note: "People Data Labs 免费约 100 次/月，可按套餐调整"
  }
};

const FALLBACK_QUOTA_PRESET: ProviderQuotaPreset = {
  maxCallsPerKey: 0,
  freeTierReference: 0,
  period: "monthly",
  note: "可自定义单 Key 限额（0 表示不限制调用次数）"
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Return the built-in free-tier quota preset for a provider. */
export function providerQuotaPreset(providerId: string): ProviderQuotaPreset {
  return DEFAULT_PROVIDER_QUOTA_PRESETS[providerId] || FALLBACK_QUOTA_PRESET;
}

/** Compute the active accounting period key ("YYYY-MM" for monthly, "total" for cumulative). */
export function quotaPeriodKey(period: ProviderQuotaPeriod, now = new Date()): string {
  return period === "total" ? "total" : now.toISOString().slice(0, 7);
}

/** Parse and normalize a connection's stored quotaPolicy into an active guard state. */
export function resolveProviderQuotaGuard(
  providerId: string,
  rawQuotaPolicy?: Record<string, unknown> | null,
  now = new Date()
): ResolvedProviderQuotaGuard {
  const preset = providerQuotaPreset(providerId);
  const raw = isRecord(rawQuotaPolicy) ? rawQuotaPolicy : {};

  const period: ProviderQuotaPeriod = raw.period === "total" || raw.period === "monthly"
    ? raw.period
    : preset.period;
  const parsedMax = Number(raw.maxCallsPerKey);
  const maxCallsPerKey = Number.isFinite(parsedMax) && parsedMax >= 0
    ? Math.min(1_000_000, Math.trunc(parsedMax))
    : preset.maxCallsPerKey;
  const allowOverQuota = typeof raw.allowOverQuota === "boolean" ? raw.allowOverQuota : false;
  const currentPeriodKey = quotaPeriodKey(period, now);

  const keyUsage: Record<string, ProviderKeyQuotaUsage> = {};
  if (isRecord(raw.keyUsage)) {
    for (const [keyId, entry] of Object.entries(raw.keyUsage)) {
      if (!isRecord(entry)) continue;
      const entryPeriod = typeof entry.periodKey === "string" ? entry.periodKey : currentPeriodKey;
      const rawUsed = Number(entry.used);
      const validUsed = Number.isFinite(rawUsed) && rawUsed > 0 ? Math.trunc(rawUsed) : 0;
      const staleMonthly = period === "monthly" && entryPeriod !== currentPeriodKey;
      keyUsage[keyId] = {
        used: staleMonthly ? 0 : validUsed,
        periodKey: staleMonthly ? currentPeriodKey : entryPeriod,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : ""
      };
    }
  }

  return {
    maxCallsPerKey,
    freeTierReference: preset.freeTierReference,
    period,
    allowOverQuota,
    periodKey: currentPeriodKey,
    note: preset.note,
    keyUsage
  };
}

/** Order configured API keys by remaining quota and enforce the default stop when all hit cap. */
export function selectProviderKeysForExecution(input: {
  providerId: string;
  connection: ProviderConnection;
  apiKeys: string[];
  now?: Date;
}): {
  policy: ResolvedProviderQuotaGuard;
  candidates: ProviderKeyCandidate[];
  underQuota: ProviderKeyCandidate[];
  overQuota: ProviderKeyCandidate[];
  blockedByQuota: boolean;
} {
  const now = input.now || new Date();
  const policy = resolveProviderQuotaGuard(input.providerId, input.connection.quotaPolicy, now);
  const underQuota: ProviderKeyCandidate[] = [];
  const overQuota: ProviderKeyCandidate[] = [];

  for (const apiKey of input.apiKeys) {
    const keyId = providerKeyId(input.connection, apiKey);
    const used = policy.keyUsage[keyId]?.used || 0;
    const isOver = policy.maxCallsPerKey > 0 && used >= policy.maxCallsPerKey;
    const item: ProviderKeyCandidate = {
      apiKey,
      keyId,
      used,
      limit: policy.maxCallsPerKey,
      overQuota: isOver
    };
    if (isOver) overQuota.push(item);
    else underQuota.push(item);
  }

  const blockedByQuota = !policy.allowOverQuota && input.apiKeys.length > 0 && underQuota.length === 0;
  const candidates = blockedByQuota
    ? []
    : policy.allowOverQuota
      ? [...underQuota, ...overQuota]
      : underQuota;

  return { policy, candidates, underQuota, overQuota, blockedByQuota };
}

function writeQuotaGuardToConnection(
  connection: ProviderConnection,
  policy: ResolvedProviderQuotaGuard,
  now: Date
) {
  const existing = isRecord(connection.quotaPolicy) ? connection.quotaPolicy : {};
  connection.quotaPolicy = {
    ...existing,
    maxCallsPerKey: policy.maxCallsPerKey,
    period: policy.period,
    allowOverQuota: policy.allowOverQuota,
    keyUsage: policy.keyUsage
  };
  connection.updatedAt = now.toISOString();
}

/** Increment the active period usage counter for a specific provider key hash. */
export function recordProviderKeyQuotaUsage(
  connection: ProviderConnection,
  providerId: string,
  keyId: string,
  units = 1,
  now = new Date()
): ResolvedProviderQuotaGuard {
  const policy = resolveProviderQuotaGuard(providerId, connection.quotaPolicy, now);
  const delta = Number.isFinite(units) && units > 0 ? Math.trunc(units) : 1;
  const prevUsed = policy.keyUsage[keyId]?.used || 0;
  policy.keyUsage[keyId] = {
    used: prevUsed + delta,
    periodKey: policy.periodKey,
    updatedAt: now.toISOString()
  };
  writeQuotaGuardToConnection(connection, policy, now);
  return policy;
}

/** Update quota-guard settings and optionally reset usage for one or all keys. */
export function updateProviderQuotaGuardPolicy(
  connection: ProviderConnection,
  providerId: string,
  patch: ProviderQuotaGuardPatch,
  now = new Date()
): ResolvedProviderQuotaGuard {
  const raw = isRecord(connection.quotaPolicy) ? { ...connection.quotaPolicy } : {};
  const previous = resolveProviderQuotaGuard(providerId, raw, now);

  const nextPeriod = patch.period ?? previous.period;
  const nextMaxCalls = patch.maxCallsPerKey !== undefined
    ? Math.max(0, Math.min(1_000_000, Math.trunc(patch.maxCallsPerKey)))
    : previous.maxCallsPerKey;
  const nextAllowOverQuota = patch.allowOverQuota ?? previous.allowOverQuota;
  const nextPeriodKey = quotaPeriodKey(nextPeriod, now);
  const currentMonth = now.toISOString().slice(0, 7);

  const nextUsage: Record<string, ProviderKeyQuotaUsage> = {};
  if (!patch.resetAllUsage) {
    for (const [keyId, entry] of Object.entries(previous.keyUsage)) {
      if (patch.resetKeyId && keyId === patch.resetKeyId) {
        nextUsage[keyId] = {
          used: 0,
          periodKey: nextPeriodKey,
          updatedAt: now.toISOString()
        };
        continue;
      }
      const keepOnPeriodChange = nextPeriod === "total" || entry.updatedAt.slice(0, 7) === currentMonth;
      nextUsage[keyId] = {
        used: keepOnPeriodChange ? entry.used : 0,
        periodKey: nextPeriodKey,
        updatedAt: entry.updatedAt
      };
    }
    if (patch.resetKeyId && !nextUsage[patch.resetKeyId]) {
      nextUsage[patch.resetKeyId] = {
        used: 0,
        periodKey: nextPeriodKey,
        updatedAt: now.toISOString()
      };
    }
  }

  const nextPolicy: ResolvedProviderQuotaGuard = {
    maxCallsPerKey: nextMaxCalls,
    freeTierReference: previous.freeTierReference,
    period: nextPeriod,
    allowOverQuota: nextAllowOverQuota,
    periodKey: nextPeriodKey,
    note: previous.note,
    keyUsage: nextUsage
  };
  writeQuotaGuardToConnection(connection, nextPolicy, now);
  return nextPolicy;
}

/** Remove persisted usage entry when a key is deleted from a connection. */
export function pruneProviderQuotaKeyUsage(connection: ProviderConnection, removedKeyId: string) {
  if (!isRecord(connection.quotaPolicy) || !isRecord(connection.quotaPolicy.keyUsage)) return;
  const keyUsage = { ...connection.quotaPolicy.keyUsage };
  if (!(removedKeyId in keyUsage)) return;
  delete keyUsage[removedKeyId];
  connection.quotaPolicy = {
    ...connection.quotaPolicy,
    keyUsage
  };
}

/** Build frontend-ready quota summary and per-key usage breakdown. */
export function summarizeProviderQuotaGuard(
  providerId: string,
  connection: ProviderConnection | undefined,
  apiKeys: string[],
  now = new Date()
): {
  quotaGuard: ProviderQuotaGuardSummary;
  keyStats: Array<{ id: string; used: number; limit: number; exhausted: boolean }>;
} {
  const policy = resolveProviderQuotaGuard(providerId, connection?.quotaPolicy, now);
  const keyStats = connection
    ? apiKeys.map((apiKey) => {
        const id = providerKeyId(connection, apiKey);
        const used = policy.keyUsage[id]?.used || 0;
        const exhausted = policy.maxCallsPerKey > 0 && used >= policy.maxCallsPerKey;
        return { id, used, limit: policy.maxCallsPerKey, exhausted };
      })
    : [];

  const totalUsed = keyStats.reduce((sum, item) => sum + item.used, 0);
  const totalKeyCount = keyStats.length;
  const availableKeyCount = keyStats.filter((item) => !item.exhausted).length;
  const totalLimit = policy.maxCallsPerKey > 0 ? policy.maxCallsPerKey * totalKeyCount : 0;
  const allKeysExhausted = policy.maxCallsPerKey > 0 && totalKeyCount > 0 && availableKeyCount === 0;
  const blockedByQuota = allKeysExhausted && !policy.allowOverQuota;

  return {
    quotaGuard: {
      supported: true,
      maxCallsPerKey: policy.maxCallsPerKey,
      freeTierReference: policy.freeTierReference,
      period: policy.period,
      allowOverQuota: policy.allowOverQuota,
      allKeysExhausted,
      blockedByQuota,
      totalUsed,
      totalLimit,
      availableKeyCount,
      totalKeyCount,
      periodKey: policy.periodKey,
      note: policy.note
    },
    keyStats
  };
}

/** Build a user-facing Chinese message explaining why calls stopped at the free quota cap. */
export function buildQuotaExhaustedMessage(
  providerName: string,
  keyCount: number,
  policy: Pick<ResolvedProviderQuotaGuard, "maxCallsPerKey" | "period">
): string {
  const periodLabel = policy.period === "monthly" ? "本月" : "累计";
  const scopeLabel = keyCount > 1 ? `全部 ${keyCount} 个 API Key ` : "当前 API Key ";
  return `${providerName} ${scopeLabel}已达到${periodLabel}免费限额上限（${policy.maxCallsPerKey} 次/Key），已自动停止调用以防产生费用；请新增 Key、清零计数，或在「数据源中心」开启「允许超出免费额度继续调用」开关。`;
}
