import { normalizeReasoningCapabilities } from './reasoning-capabilities.js';
import type { ProviderCatalogBudgetFacts, ProviderProjectionEntry, ProviderModelSnapshot, ProviderCatalogModel, ProviderConnection } from './types.js';

function normalizeBudgetFacts(
  providerId: string,
  modelId: string,
  raw: ProviderCatalogBudgetFacts | undefined,
): ProviderCatalogBudgetFacts | undefined {
  if (raw === undefined) return undefined;
  const invalid = () => new Error(`Provider "${providerId}" returned invalid budget facts for model "${modelId}".`);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid();
  for (const value of [raw.effectiveContextLimit, raw.maximumContextTokens, raw.maximumPromptTokens,
    raw.maximumOutputTokens, raw.outputTokenLimit]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw invalid();
  }
  if (raw.effectiveContextLimit === undefined
    || (raw.maximumContextTokens !== undefined && raw.maximumPromptTokens !== undefined
      && raw.maximumPromptTokens > raw.maximumContextTokens)
    || (raw.maximumContextTokens !== undefined && raw.maximumOutputTokens !== undefined
      && raw.maximumOutputTokens > raw.maximumContextTokens)) throw invalid();
  const outputTokenLimit = raw.outputTokenLimit === undefined ? undefined
    : raw.maximumOutputTokens === undefined ? raw.outputTokenLimit
      : Math.min(raw.outputTokenLimit, raw.maximumOutputTokens);
  return Object.freeze({
    effectiveContextLimit: raw.effectiveContextLimit,
    ...(raw.maximumContextTokens === undefined ? {} : { maximumContextTokens: raw.maximumContextTokens }),
    ...(raw.maximumPromptTokens === undefined ? {} : { maximumPromptTokens: raw.maximumPromptTokens }),
    ...(raw.maximumOutputTokens === undefined ? {} : { maximumOutputTokens: raw.maximumOutputTokens }),
    ...(outputTokenLimit === undefined ? {} : { outputTokenLimit }),
  });
}

export async function readProviderModelCatalog(
  provider: ProviderProjectionEntry,
  signal?: AbortSignal,
): Promise<ProviderModelSnapshot> {
  signal?.throwIfAborted();
  const snapshot = await provider.getModelCatalog(signal);
  signal?.throwIfAborted();
  if (!snapshot || !Array.isArray(snapshot.models) || typeof snapshot.resolveModel !== 'function') {
    throw new Error(`Provider "${provider.id}" returned an invalid model catalog.`);
  }
  const ids = new Set<string>();
  const models = snapshot.models.map((model): ProviderCatalogModel => {
    if (!model || typeof model.modelId !== 'string' || ids.has(model.modelId)) {
      throw new Error(`Provider "${provider.id}" returned an invalid or duplicate model identity.`);
    }
    ids.add(model.modelId);
    if (model.displayName !== undefined
      && (typeof model.displayName !== 'string' || model.displayName.trim() === '')) {
      throw new Error(`Provider "${provider.id}" returned an invalid model display name.`);
    }
    const capabilities = model.capabilities;
    if (capabilities !== undefined) {
      if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
        || (capabilities.toolUse !== undefined && typeof capabilities.toolUse !== 'boolean')
        || (capabilities.mediaKinds !== undefined
          && (!Array.isArray(capabilities.mediaKinds)
            || capabilities.mediaKinds.some((kind: unknown) => typeof kind !== 'string' || !kind)))) {
        throw new Error(`Provider "${provider.id}" returned invalid model capabilities.`);
      }
    }
    const budgetFacts = normalizeBudgetFacts(provider.id, model.modelId, model.budgetFacts);
    return Object.freeze({
      modelId: model.modelId,
      ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
      ...(budgetFacts === undefined ? {} : { budgetFacts }),
      ...(capabilities === undefined ? {} : {
        capabilities: Object.freeze({
          ...(capabilities.toolUse === undefined ? {} : { toolUse: capabilities.toolUse }),
          ...(capabilities.mediaKinds === undefined ? {} : {
            mediaKinds: Object.freeze([...capabilities.mediaKinds]),
          }),
          ...(capabilities.reasoning === undefined ? {} : {
            reasoning: normalizeReasoningCapabilities(capabilities.reasoning),
          }),
        }),
      }),
    });
  });
  return Object.freeze({
    models: Object.freeze(models),
    resolveModel: (modelId: string, connection: ProviderConnection) => snapshot.resolveModel(modelId, connection),
  });
}
