import { isDedicatedTranslationModel } from "./ai-model-runtime.js";
import type { CrmStore } from "./store.js";
import type { AiModelConfig } from "./types.js";

export function isTranslationSlotConfig(item: Pick<AiModelConfig, "model" | "useTranslation">): boolean {
  return Boolean(item.useTranslation || isDedicatedTranslationModel(item.model));
}

export function listAiModelConfigs(store: CrmStore, ownerId: string, teamId: string) {
  return store.aiModelConfigs
    .filter((item) => item.ownerId === ownerId && item.teamId === teamId)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

export function currentAiModelConfig(store: CrmStore, ownerId: string, teamId: string) {
  // Older accounts can have several enabled models. Exclude dedicated translation-only models so
  // general CRM tasks (emails, icebreakers, lead finder, research) always use the primary general LLM.
  return listAiModelConfigs(store, ownerId, teamId).find(
    (item) => item.enabled && item.apiKey && !isTranslationSlotConfig(item)
  );
}

export function dedicatedTranslationAiModelConfig(store: CrmStore, ownerId: string, teamId: string) {
  return listAiModelConfigs(store, ownerId, teamId).find(
    (item) => item.enabled && item.apiKey && isTranslationSlotConfig(item)
  );
}

export function translationAiModelConfig(store: CrmStore, ownerId: string, teamId: string) {
  return dedicatedTranslationAiModelConfig(store, ownerId, teamId)
    || currentAiModelConfig(store, ownerId, teamId);
}
