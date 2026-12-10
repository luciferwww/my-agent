import type {
  CanonicalModelIdentity,
  ModelResolutionInput,
  ProviderModelDescriptor,
  ProviderModelFacts,
  ProviderProjectionEntry,
  ResolvedModel,
  ResolutionFailureCategory,
} from './types.js';
import {
  normalizeReasoningCapabilities,
  ReasoningCapabilitiesValidationError,
} from './reasoning-capabilities.js';
import { readProviderModelCatalog } from './provider-catalog.js';

const PROVIDER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class ModelResolutionError extends Error {
  constructor(
    readonly category: ResolutionFailureCategory,
    message: string,
  ) {
    super(message);
    this.name = 'ModelResolutionError';
  }
}

export class ModelResolver {
  private readonly providers: ReadonlyMap<string, ProviderProjectionEntry>;

  constructor(providers: readonly ProviderProjectionEntry[]) {
    const entries = new Map<string, ProviderProjectionEntry>();
    for (const provider of providers) {
      const id = validateProviderId(provider.id);
      if (!id || entries.has(id)) {
        throw new Error(`Provider projection contains an invalid or duplicate identity: ${provider.id}`);
      }
      entries.set(id, provider);
    }
    this.providers = entries;
  }

  async resolve(input: ModelResolutionInput, signal?: AbortSignal): Promise<ResolvedModel> {
    const reference = normalizeModelReference(input.reference);
    const provider = this.providers.get(reference.providerId);
    if (!provider) {
      throw new ModelResolutionError(
        'provider_unregistered',
        `Provider is not registered: ${reference.providerId}`,
      );
    }

    const catalog = await readProviderModelCatalog(provider, signal);
    if (!catalog.models.some((model) => model.modelId === reference.modelId)) {
      throw new ModelResolutionError(
        'model_rejected',
        `Model is not in the Provider Catalog for Provider "${reference.providerId}".`,
      );
    }

    const connectionResult = provider.resolveConnection();
    if (!connectionResult.ok) {
      throw new ModelResolutionError(connectionResult.category, connectionResult.message);
    }

    const modelResult = catalog.resolveModel(reference.modelId, connectionResult.connection);
    if (!modelResult.ok) {
      throw new ModelResolutionError(modelResult.category, modelResult.message);
    }

    const { descriptor } = modelResult;
    if (typeof descriptor.invocationPort?.chat !== 'function'
      || typeof descriptor.invocationPort?.chatStream !== 'function') {
      throw new ModelResolutionError('protocol_incompatible', 'Provider model has no valid invocation Port.');
    }
    this.assertBindingConsistency(
      reference,
      provider,
      descriptor.identity.providerId,
      descriptor.identity.modelId,
      descriptor.protocol,
    );
    if (descriptor.connection.endpointId !== connectionResult.connection.endpointId) {
      throw new ModelResolutionError(
        'protocol_incompatible',
        'Provider model descriptor does not match the selected connection.',
      );
    }

    if (input.policy.allowModel && !input.policy.allowModel(descriptor.identity)) {
      throw new ModelResolutionError('policy_denied', 'Model policy denied the selected model.');
    }

    const facts = this.requireFacts(descriptor.facts);
    const invocationDefaults = this.requireInvocationDefaults(
      descriptor.invocationDefaults,
      facts.maximumOutputTokens,
    );
    if (input.request.tools && facts.toolUse === false) {
      throw new ModelResolutionError(
        'capability_unsupported',
        'The selected model does not support Tool Use.',
      );
    }
    if (input.request.mediaKinds.length > 0) {
      const supported = facts.mediaKinds;
      if (supported
        && input.request.mediaKinds.some((kind) => !supported.includes(kind))) {
        throw new ModelResolutionError(
          'capability_unsupported',
          'The selected model does not support all requested media kinds.',
        );
      }
    }

    return Object.freeze({
      identity: Object.freeze({ ...descriptor.identity }),
      referenceSource: input.referenceSource ?? 'native',
      protocol: descriptor.protocol,
      endpointId: descriptor.connection.endpointId,
      ...(descriptor.connection.deploymentId
        ? { deploymentId: descriptor.connection.deploymentId }
        : {}),
      invocationPort: descriptor.invocationPort,
      invocationDefaults,
      facts: Object.freeze({
        effectiveContextLimit: facts.effectiveContextLimit,
        ...(facts.maximumContextTokens !== undefined
          ? { maximumContextTokens: facts.maximumContextTokens }
          : {}),
        ...(facts.maximumPromptTokens !== undefined
          ? { maximumPromptTokens: facts.maximumPromptTokens }
          : {}),
        ...(facts.maximumOutputTokens !== undefined
          ? { maximumOutputTokens: facts.maximumOutputTokens }
          : {}),
        ...(facts.toolUse !== undefined ? { toolUse: facts.toolUse } : {}),
        ...(facts.mediaKinds
          ? { mediaKinds: Object.freeze([...facts.mediaKinds]) }
          : {}),
        ...(facts.toolResultImages === undefined ? {} : { toolResultImages: facts.toolResultImages }),
        ...(facts.reasoning === undefined ? {} : { reasoning: facts.reasoning }),
      }),
    });
  }

  private assertBindingConsistency(
    reference: CanonicalModelIdentity,
    provider: ProviderProjectionEntry,
    descriptorProviderId: string,
    descriptorModelId: string,
    descriptorProtocol: string,
  ): void {
    if (
      descriptorProviderId !== reference.providerId
      || descriptorModelId !== reference.modelId
      || descriptorProtocol !== provider.protocol
    ) {
      throw new ModelResolutionError(
        'protocol_incompatible',
        'Provider identity, protocol, facts, and invocation binding are inconsistent.',
      );
    }
  }

  private requireFacts(facts: ProviderModelFacts): {
    effectiveContextLimit: number;
    maximumContextTokens?: number;
    maximumPromptTokens?: number;
    maximumOutputTokens?: number;
    toolUse?: boolean;
    mediaKinds?: readonly string[];
    toolResultImages?: boolean;
    reasoning?: ProviderModelFacts['reasoning'];
  } {
    let reasoning: ProviderModelFacts['reasoning'];
    try {
      reasoning = facts.reasoning === undefined
        ? undefined
        : normalizeReasoningCapabilities(facts.reasoning);
    } catch (error) {
      if (!(error instanceof ReasoningCapabilitiesValidationError)) throw error;
      throw new ModelResolutionError(
        'facts_insufficient',
        'Provider model facts contain invalid reasoning capabilities.',
      );
    }
    if (
      !isPositiveInteger(facts.effectiveContextLimit)
      || (facts.maximumContextTokens !== undefined && !isPositiveInteger(facts.maximumContextTokens))
      || (facts.maximumPromptTokens !== undefined && !isPositiveInteger(facts.maximumPromptTokens))
      || (facts.maximumOutputTokens !== undefined && !isPositiveInteger(facts.maximumOutputTokens))
      || (
        facts.maximumContextTokens !== undefined
        && facts.maximumPromptTokens !== undefined
        && facts.maximumPromptTokens > facts.maximumContextTokens
      )
      || (
        facts.maximumContextTokens !== undefined
        && facts.maximumOutputTokens !== undefined
        && facts.maximumOutputTokens > facts.maximumContextTokens
      )
      || (facts.toolUse !== undefined && typeof facts.toolUse !== 'boolean')
      || (facts.mediaKinds !== undefined && !isMediaKinds(facts.mediaKinds))
      || (facts.toolResultImages !== undefined && typeof facts.toolResultImages !== 'boolean')
    ) {
      throw new ModelResolutionError(
        'facts_insufficient',
        'Provider model facts are invalid or missing a valid effective Context limit.',
      );
    }
    return {
      effectiveContextLimit: facts.effectiveContextLimit,
      ...(facts.maximumContextTokens !== undefined
        ? { maximumContextTokens: facts.maximumContextTokens }
        : {}),
      ...(facts.maximumPromptTokens !== undefined
        ? { maximumPromptTokens: facts.maximumPromptTokens }
        : {}),
      ...(facts.maximumOutputTokens !== undefined
        ? { maximumOutputTokens: facts.maximumOutputTokens }
        : {}),
      ...(facts.toolUse !== undefined ? { toolUse: facts.toolUse } : {}),
      ...(facts.mediaKinds ? { mediaKinds: facts.mediaKinds } : {}),
      ...(facts.toolResultImages === undefined ? {} : { toolResultImages: facts.toolResultImages }),
      ...(reasoning === undefined ? {} : { reasoning }),
    };
  }

  private requireInvocationDefaults(
    defaults: ProviderModelDescriptor['invocationDefaults'],
    maximumOutputTokens: number | undefined,
  ): ResolvedModel['invocationDefaults'] {
    const outputTokenLimit = defaults?.outputTokenLimit;
    if (outputTokenLimit !== undefined && !isPositiveInteger(outputTokenLimit)) {
      throw new ModelResolutionError(
        'facts_insufficient',
        'Provider model invocation defaults are invalid.',
      );
    }
    return Object.freeze({
      ...(outputTokenLimit === undefined
        ? {}
        : {
            outputTokenLimit: maximumOutputTokens === undefined
              ? outputTokenLimit
              : Math.min(outputTokenLimit, maximumOutputTokens),
          }),
    });
  }
}

function normalizeProviderId(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && PROVIDER_ID.test(normalized) ? normalized : undefined;
}

export function normalizeModelReference(
  reference: ModelResolutionInput['reference'],
): CanonicalModelIdentity {
  const providerId = normalizeProviderId(reference?.providerId);
  const modelId = reference?.modelId;
  if (!providerId || typeof modelId !== 'string') {
    throw new ModelResolutionError('reference_invalid', 'A valid Provider and Model reference is required.');
  }
  return Object.freeze({ providerId, modelId });
}

function validateProviderId(value: string | undefined): string | undefined {
  return value && PROVIDER_ID.test(value) ? value : undefined;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isMediaKinds(value: readonly string[]): boolean {
  return (
    Array.isArray(value)
    && value.every((kind) => typeof kind === 'string' && kind.length > 0)
  );
}
