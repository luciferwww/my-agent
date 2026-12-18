import type { ModelReference } from '../../../core/model-resolution/index.js';
import {
  normalizeReasoningCapabilities,
  ReasoningCapabilitiesValidationError,
  type ReasoningCapabilities,
} from '../../../core/model-resolution/index.js';

export type BuiltinProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-chat-completions';

export interface BuiltinModelRegistration {
  readonly modelId: string;
  readonly protocol: BuiltinProtocol;
  readonly endpoint?: string;
  readonly displayName?: string;
  readonly maximumContextTokens?: number;
  readonly maximumPromptTokens?: number;
  readonly maximumOutputTokens?: number;
  readonly outputTokenLimit?: number;
  readonly reasoning?: ReasoningCapabilities;
}

export interface BuiltinSourceConfig {
  readonly id: string;
  readonly displayName?: string;
  readonly baseURL: string;
  readonly apiKey?: string;
  readonly models: readonly BuiltinModelRegistration[];
}

export interface BuiltinLlmProviderConfig {
  readonly sources: readonly BuiltinSourceConfig[];
}

export interface LLMConfig {
  readonly defaultModel?: ModelReference;
  readonly builtin?: BuiltinLlmProviderConfig;
}

export const DEFAULT_BUILTIN_CONTEXT_LIMIT = 131_072;
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4_096;
export const BUILTIN_SOURCE_CONNECTION_ID = 'builtin';

const SUPPORTED_PROTOCOLS = new Set<BuiltinProtocol>([
  'anthropic-messages',
  'openai-responses',
  'openai-chat-completions',
]);
const SOURCE_FIELDS = new Set(['id', 'displayName', 'baseURL', 'apiKey', 'models']);
const MODEL_REGISTRATION_FIELDS = new Set([
  'modelId',
  'protocol',
  'endpoint',
  'displayName',
  'maximumContextTokens',
  'maximumPromptTokens',
  'maximumOutputTokens',
  'outputTokenLimit',
  'reasoning',
]);

export class BuiltinLlmConfigError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string) {
    super(`Built-in LLM configuration field ${JSON.stringify(fieldPath)} is invalid.`);
    this.name = 'BuiltinLlmConfigError';
    this.fieldPath = fieldPath;
  }
}

export function validateBuiltinLlmProviderConfig(value: unknown): BuiltinLlmProviderConfig {
  if (!isPlainObject(value) || Object.keys(value).some((field) => field !== 'sources')) {
    throw new BuiltinLlmConfigError('');
  }
  if (!Array.isArray(value['sources'])) throw new BuiltinLlmConfigError('sources');

  const sourceIds = new Set<string>();
  const sources = value['sources'].map((source, index) => {
    const path = `sources[${index}]`;
    if (!isPlainObject(source)) throw new BuiltinLlmConfigError(path);
    for (const field of Object.keys(source)) {
      if (!SOURCE_FIELDS.has(field)) throw new BuiltinLlmConfigError(`${path}.${field}`);
    }

    const id = source['id'];
    if (
      typeof id !== 'string'
      || id.trim().length === 0
      || id !== id.trim()
      || id.includes(':')
      || sourceIds.has(id)
    ) {
      throw new BuiltinLlmConfigError(`${path}.id`);
    }
    sourceIds.add(id);

    const displayName = source['displayName'];
    if (displayName !== undefined && (typeof displayName !== 'string' || displayName.trim().length === 0)) {
      throw new BuiltinLlmConfigError(`${path}.displayName`);
    }

    const baseURL = normalizeBaseURL(source['baseURL'], `${path}.baseURL`);
    const models = validateModels(source['models'], `${path}.models`);
    const rawApiKey = source['apiKey'];
    if (rawApiKey !== undefined && typeof rawApiKey !== 'string') {
      throw new BuiltinLlmConfigError(`${path}.apiKey`);
    }
    const apiKey = typeof rawApiKey === 'string' && rawApiKey.trim().length > 0
      ? rawApiKey
      : undefined;

    return Object.freeze({
      id,
      ...(displayName === undefined ? {} : { displayName }),
      baseURL,
      ...(apiKey === undefined ? {} : { apiKey }),
      models,
    });
  });
  return Object.freeze({ sources: Object.freeze(sources) });
}

export function builtinCatalogModelId(sourceId: string, upstreamModelId: string): string {
  const escapedModelId = upstreamModelId.replace(/%/gu, '%25').replace(/:/gu, '%3A');
  return `${sourceId}:${escapedModelId}`;
}

export function builtinCredentialPath(sourceId: string): string {
  const escaped = sourceId.replace(/~/gu, '~0').replace(/\//gu, '~1');
  return `/builtin/sources/${escaped}/apiKey`;
}

function normalizeBaseURL(value: unknown, fieldPath: string): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.trim().includes('?')
    || value.trim().includes('#')
  ) {
    throw new BuiltinLlmConfigError(fieldPath);
  }

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BuiltinLlmConfigError(fieldPath);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username.length > 0
    || url.password.length > 0
    || url.search.length > 0
    || url.hash.length > 0
  ) {
    throw new BuiltinLlmConfigError(fieldPath);
  }

  return url.href.replace(/\/+$/u, '');
}

function validateModels(value: unknown, path: string): readonly BuiltinModelRegistration[] {
  if (!Array.isArray(value)) throw new BuiltinLlmConfigError(path);

  const modelIds = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const modelPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) throw new BuiltinLlmConfigError(modelPath);
    for (const field of Object.keys(entry)) {
      if (!MODEL_REGISTRATION_FIELDS.has(field)) {
        throw new BuiltinLlmConfigError(`${modelPath}.${field}`);
      }
    }

    const modelId = entry['modelId'];
    if (typeof modelId !== 'string' || modelId.trim().length === 0 || modelIds.has(modelId)) {
      throw new BuiltinLlmConfigError(`${modelPath}.modelId`);
    }
    modelIds.add(modelId);

    const protocol = entry['protocol'];
    if (typeof protocol !== 'string' || !SUPPORTED_PROTOCOLS.has(protocol as BuiltinProtocol)) {
      throw new BuiltinLlmConfigError(`${modelPath}.protocol`);
    }

    const displayName = entry['displayName'];
    if (
      displayName !== undefined
      && (typeof displayName !== 'string' || displayName.trim().length === 0)
    ) {
      throw new BuiltinLlmConfigError(`${modelPath}.displayName`);
    }
    const endpoint = entry['endpoint'] === undefined
      ? undefined
      : validateEndpoint(entry['endpoint'], `${modelPath}.endpoint`);

    const limits = {
      maximumContextTokens: entry['maximumContextTokens'],
      maximumPromptTokens: entry['maximumPromptTokens'],
      maximumOutputTokens: entry['maximumOutputTokens'],
      outputTokenLimit: entry['outputTokenLimit'],
    };
    for (const [field, limit] of Object.entries(limits)) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) <= 0)) {
        throw new BuiltinLlmConfigError(`${modelPath}.${field}`);
      }
    }
    if (
      typeof limits.maximumContextTokens === 'number'
      && typeof limits.maximumPromptTokens === 'number'
      && limits.maximumPromptTokens > limits.maximumContextTokens
    ) {
      throw new BuiltinLlmConfigError(`${modelPath}.maximumPromptTokens`);
    }
    if (
      typeof limits.maximumContextTokens === 'number'
      && typeof limits.maximumOutputTokens === 'number'
      && limits.maximumOutputTokens > limits.maximumContextTokens
    ) {
      throw new BuiltinLlmConfigError(`${modelPath}.maximumOutputTokens`);
    }

    const reasoningConfig = normalizeBuiltinReasoningConfig({
      reasoning: entry['reasoning'],
    }, modelPath);
    return Object.freeze({
      modelId,
      protocol: protocol as BuiltinProtocol,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(displayName === undefined ? {} : { displayName }),
      ...copyConfiguredLimits(limits),
      ...reasoningConfig,
    });
  }));
}

function validateEndpoint(value: unknown, fieldPath: string): string {
  if (typeof value !== 'string') throw new BuiltinLlmConfigError(fieldPath);
  const endpoint = value.trim();
  if (
    endpoint.replace(/^\/+|\/+$/gu, '').length === 0
    || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(endpoint)
    || /[\s\\?#]/u.test(endpoint)
    || endpoint.split('/').some((part) => /^(?:\.|%2e){1,2}$/iu.test(part))
  ) {
    throw new BuiltinLlmConfigError(fieldPath);
  }
  return endpoint;
}

export function normalizeBuiltinReasoningConfig(
  model: {
    readonly reasoning?: unknown;
  },
  modelPath: string,
): Pick<BuiltinModelRegistration, 'reasoning'> {
  const reasoning = validateReasoningCapabilities(model.reasoning, modelPath);
  return {
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function validateReasoningCapabilities(
  value: unknown,
  modelPath: string,
): ReasoningCapabilities | undefined {
  if (value === undefined) return undefined;
  try {
    return normalizeReasoningCapabilities(value);
  } catch (error) {
    if (!(error instanceof ReasoningCapabilitiesValidationError)) throw error;
    const suffix = error.fieldPath.length === 0
      ? ''
      : error.fieldPath.startsWith('[')
        ? error.fieldPath
        : `.${error.fieldPath}`;
    throw new BuiltinLlmConfigError(`${modelPath}.reasoning${suffix}`);
  }
}

function copyConfiguredLimits(limits: Readonly<Record<string, unknown>>): {
  maximumContextTokens?: number;
  maximumPromptTokens?: number;
  maximumOutputTokens?: number;
  outputTokenLimit?: number;
} {
  return {
    ...(typeof limits['maximumContextTokens'] === 'number'
      ? { maximumContextTokens: limits['maximumContextTokens'] }
      : {}),
    ...(typeof limits['maximumPromptTokens'] === 'number'
      ? { maximumPromptTokens: limits['maximumPromptTokens'] }
      : {}),
    ...(typeof limits['maximumOutputTokens'] === 'number'
      ? { maximumOutputTokens: limits['maximumOutputTokens'] }
      : {}),
    ...(typeof limits['outputTokenLimit'] === 'number'
      ? { outputTokenLimit: limits['outputTokenLimit'] }
      : {}),
  };
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
