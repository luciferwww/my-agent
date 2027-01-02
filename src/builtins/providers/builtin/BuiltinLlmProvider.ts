import type {
  ChatContentBlock,
  ChatMessage,
  ModelInvocationPort,
  ModelInvocationRequest,
  ModelInvocationResponse,
  ModelStreamEvent,
  ProviderReplayState,
} from '../../../core/model-invocation/index.js';
import type {
  ProviderConnection,
  ProviderProjectionEntry,
} from '../../../core/model-resolution/index.js';
import { AnthropicMessagesClient, isValidAnthropicReplay } from './AnthropicMessagesClient.js';
import { isValidChatReplay, OpenAIChatCompletionsClient } from './OpenAIChatCompletionsClient.js';
import { isValidResponsesReplay, OpenAIResponsesClient } from './OpenAIResponsesClient.js';
import {
  BUILTIN_SOURCE_CONNECTION_ID,
  builtinCatalogModelId,
  DEFAULT_BUILTIN_CONTEXT_LIMIT,
  normalizeBuiltinReasoningConfig,
  type BuiltinLlmProviderConfig,
  type BuiltinModelRegistration,
  type BuiltinProtocol,
  type BuiltinSourceConfig,
} from './config.js';
import type { ProtocolClientOptions } from './client-common.js';

export const BUILTIN_PROVIDER_ID = 'builtin';
export const BUILTIN_PROVIDER_DISPLAY_NAME = 'Built-in LLM';
export const BUILTIN_MODEL_ROUTER_PROTOCOL = 'builtin-model-router';
const SOURCE_REPLAY_FORMAT = 'builtin-source-thinking.v1';

export interface BuiltinLlmProviderOptions {
  readonly fetch?: typeof fetch;
  readonly createClient?: (
    protocol: BuiltinProtocol,
    options: ProtocolClientOptions,
  ) => ModelInvocationPort;
}

interface BuiltinRoute {
  readonly source: BuiltinSourceConfig;
  readonly model: BuiltinModelRegistration;
  readonly catalogModelId: string;
  readonly client: ModelInvocationPort;
  readonly routeFingerprint: string;
}

export class BuiltinLlmProvider {
  readonly entry: ProviderProjectionEntry;

  constructor(config: BuiltinLlmProviderConfig, options: BuiltinLlmProviderOptions = {}) {
    const capturedConfig = captureConfig(config);
    const routes = new Map<string, BuiltinRoute>();
    const catalogModels: {
      modelId: string;
      displayName: string;
      reasoning?: BuiltinModelRegistration['reasoning'];
      budgetFacts: NonNullable<import('../../../core/model-resolution/index.js').ProviderCatalogModel['budgetFacts']>;
    }[] = [];

    for (const source of capturedConfig.sources) {
      const clients = new Map<BuiltinProtocol, ModelInvocationPort>();
      for (const protocol of new Set(source.models.map((model) => model.protocol))) {
        const protocolModels = source.models.filter((model) => model.protocol === protocol);
        const clientOptions = Object.freeze({
          baseURL: source.baseURL,
          modelEndpoints: new Map(protocolModels.flatMap((model) => (
            model.endpoint === undefined ? [] : [[model.modelId, model.endpoint] as const]
          ))),
          ...(source.apiKey === undefined ? {} : { apiKey: source.apiKey }),
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        });
        clients.set(
          protocol,
          options.createClient?.(protocol, clientOptions)
            ?? createProtocolClient(protocol, clientOptions, protocolModels),
        );
      }

      for (const model of source.models) {
        const catalogModelId = builtinCatalogModelId(source.id, model.modelId);
        const client = clients.get(model.protocol);
        if (!client) throw new Error(`Built-in source ${JSON.stringify(source.id)} has no protocol Client.`);
        routes.set(catalogModelId, {
          source,
          model,
          catalogModelId,
          client,
          routeFingerprint: JSON.stringify([source.id, source.baseURL, model.protocol, model.endpoint ?? null]),
        });
        catalogModels.push({
          modelId: catalogModelId,
          displayName: `${source.displayName ?? source.id} / ${model.displayName ?? model.modelId}`,
          ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
          budgetFacts: {
            effectiveContextLimit: model.maximumPromptTokens ?? model.maximumContextTokens ?? DEFAULT_BUILTIN_CONTEXT_LIMIT,
            ...(model.maximumContextTokens === undefined ? {} : { maximumContextTokens: model.maximumContextTokens }),
            ...(model.maximumPromptTokens === undefined ? {} : { maximumPromptTokens: model.maximumPromptTokens }),
            ...(model.maximumOutputTokens === undefined ? {} : { maximumOutputTokens: model.maximumOutputTokens }),
          },
        });
      }
    }

    const invocationPort = new BuiltinModelRouter(routes);
    const snapshot = Object.freeze({
      models: Object.freeze(catalogModels.map((model) => Object.freeze({
        modelId: model.modelId,
        displayName: model.displayName,
        budgetFacts: model.budgetFacts,
        ...(model.reasoning === undefined
          ? {}
          : { capabilities: Object.freeze({ reasoning: model.reasoning }) }),
      }))),
      resolveModel: (modelId: string, connection: ProviderConnection) => {
        const route = routes.get(modelId);
        if (!route) {
          return {
            ok: false,
            category: 'model_rejected',
            message: 'Built-in LLM Provider rejected a model outside its Catalog.',
          } as const;
        }
        return {
          ok: true,
          descriptor: Object.freeze({
            invocationPort,
            identity: Object.freeze({ providerId: BUILTIN_PROVIDER_ID, modelId }),
            protocol: BUILTIN_MODEL_ROUTER_PROTOCOL,
            connection,
            facts: Object.freeze({
              toolResultImages: true,
              effectiveContextLimit:
                route.model.maximumPromptTokens
                ?? route.model.maximumContextTokens
                ?? DEFAULT_BUILTIN_CONTEXT_LIMIT,
              ...(route.model.maximumContextTokens === undefined
                ? {}
                : { maximumContextTokens: route.model.maximumContextTokens }),
              ...(route.model.maximumPromptTokens === undefined
                ? {}
                : { maximumPromptTokens: route.model.maximumPromptTokens }),
              ...(route.model.maximumOutputTokens === undefined
                ? {}
                : { maximumOutputTokens: route.model.maximumOutputTokens }),
              ...(route.model.reasoning === undefined ? {} : { reasoning: route.model.reasoning }),
            }),
          }),
        } as const;
      },
    });
    this.entry = Object.freeze({
      id: BUILTIN_PROVIDER_ID,
      displayName: BUILTIN_PROVIDER_DISPLAY_NAME,
      protocol: BUILTIN_MODEL_ROUTER_PROTOCOL,
      getModelCatalog: async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        return snapshot;
      },
      resolveConnection: () => ({
        ok: true,
        connection: Object.freeze({ endpointId: BUILTIN_SOURCE_CONNECTION_ID }),
      } as const),
    });
  }
}

export class BuiltinModelRouter implements ModelInvocationPort {
  constructor(private readonly routes: ReadonlyMap<string, BuiltinRoute>) {}

  async *chatStream(request: ModelInvocationRequest): AsyncIterable<ModelStreamEvent> {
    const route = this.resolveRoute(request.model);
    const upstreamRequest = prepareRequest(request, route);
    for await (const event of route.client.chatStream(upstreamRequest)) {
      yield projectEvent(event, route);
    }
  }

  async chat(request: ModelInvocationRequest): Promise<ModelInvocationResponse> {
    const route = this.resolveRoute(request.model);
    const response = await route.client.chat(prepareRequest(request, route));
    return projectResponse(response, route);
  }

  private resolveRoute(modelId: string): BuiltinRoute {
    const route = this.routes.get(modelId);
    if (!route) {
      throw new Error(`Built-in LLM Provider has no registration for model ${JSON.stringify(modelId)}.`);
    }
    return route;
  }
}

function prepareRequest(request: ModelInvocationRequest, route: BuiltinRoute): ModelInvocationRequest {
  const requestedLimit = request.outputTokenLimit;
  return {
    ...request,
    model: route.model.modelId,
    ...(requestedLimit === undefined ? {} : {
      outputTokenLimit: resolveOutputTokenLimit(requestedLimit, route.model.maximumOutputTokens),
    }),
    messages: request.messages.flatMap<ChatMessage>((message) => {
      if (message.role !== 'assistant' || typeof message.content === 'string') return [message];
      let replayedThinking = false;
      const content = message.content.flatMap<ChatContentBlock>((block) => {
        if (block.type !== 'thinking') return [block];
        if (block.status !== 'complete' || !message.invocation) return [];
        const source = message.invocation.source;
        if (
          source.providerId !== BUILTIN_PROVIDER_ID
          || source.requestModelId !== route.catalogModelId
          || source.wireProtocol !== route.model.protocol
        ) return [];
        const replay = unwrapReplay(block.replay, route);
        if (!replay || !isValidProtocolReplay(route.model.protocol, replay)) return [];
        replayedThinking = true;
        return [{ ...block, replay }];
      });
      if (content.length === 0) return [];
      if (!replayedThinking) return [{ ...message, content }];
      return [{
        ...message,
        content,
        invocation: {
          ...message.invocation!,
          source: {
            ...message.invocation!.source,
            providerId: BUILTIN_PROVIDER_ID,
            connectionId: route.source.baseURL,
            requestModelId: route.model.modelId,
            wireProtocol: route.model.protocol,
          },
        },
      }];
    }),
  };
}

function projectEvent(event: ModelStreamEvent, route: BuiltinRoute): ModelStreamEvent {
  if (event.type === 'message_start' && event.invocation) {
    return {
      ...event,
      invocation: {
        ...event.invocation,
        source: projectSource(event.invocation.source, route),
      },
    };
  }
  if (event.type === 'thinking_end' && event.completion.status === 'complete') {
    return {
      ...event,
      completion: {
        ...event.completion,
        replay: wrapReplay(event.completion.replay, route),
      },
    };
  }
  return event;
}

function projectResponse(response: ModelInvocationResponse, route: BuiltinRoute): ModelInvocationResponse {
  return {
    ...response,
    ...(response.invocation === undefined ? {} : {
      invocation: {
        ...response.invocation,
        source: projectSource(response.invocation.source, route),
      },
    }),
    content: response.content.map((block) => (
      block.type === 'thinking' && block.status === 'complete'
        ? { ...block, replay: wrapReplay(block.replay, route) }
        : block
    )),
  };
}

function projectSource(
  source: NonNullable<Extract<ModelStreamEvent, { type: 'message_start' }>['invocation']>['source'],
  route: BuiltinRoute,
) {
  return {
    ...source,
    providerId: BUILTIN_PROVIDER_ID,
    connectionId: BUILTIN_SOURCE_CONNECTION_ID,
    requestModelId: route.catalogModelId,
    wireProtocol: route.model.protocol,
  };
}

function wrapReplay(replay: ProviderReplayState, route: BuiltinRoute): ProviderReplayState {
  return {
    format: SOURCE_REPLAY_FORMAT,
    payload: {
      sourceId: route.source.id,
      routeFingerprint: route.routeFingerprint,
      upstreamFormat: replay.format,
      upstreamPayload: replay.payload,
    },
  };
}

function unwrapReplay(replay: ProviderReplayState, route: BuiltinRoute): ProviderReplayState | undefined {
  const payload = replay.payload;
  if (
    replay.format !== SOURCE_REPLAY_FORMAT
    || payload['sourceId'] !== route.source.id
    || payload['routeFingerprint'] !== route.routeFingerprint
    || typeof payload['upstreamFormat'] !== 'string'
    || typeof payload['upstreamPayload'] !== 'object'
    || payload['upstreamPayload'] === null
    || Array.isArray(payload['upstreamPayload'])
  ) return undefined;
  return {
    format: payload['upstreamFormat'],
    payload: payload['upstreamPayload'] as ProviderReplayState['payload'],
  };
}

function isValidProtocolReplay(protocol: BuiltinProtocol, replay: ProviderReplayState): boolean {
  switch (protocol) {
    case 'anthropic-messages':
      return isValidAnthropicReplay(replay);
    case 'openai-responses':
      return isValidResponsesReplay(replay);
    case 'openai-chat-completions':
      return isValidChatReplay(replay);
  }
}

function resolveOutputTokenLimit(
  outputTokenLimit: number,
  maximumOutputTokens: number | undefined,
): number {
  return maximumOutputTokens === undefined
    ? outputTokenLimit
    : Math.min(outputTokenLimit, maximumOutputTokens);
}

function createProtocolClient(
  protocol: BuiltinProtocol,
  options: ProtocolClientOptions,
  models: readonly BuiltinModelRegistration[],
): ModelInvocationPort {
  switch (protocol) {
    case 'anthropic-messages':
      return new AnthropicMessagesClient({ ...options });
    case 'openai-responses':
      return new OpenAIResponsesClient({
        ...options,
        thinkingSwitchModels: thinkingSwitchModels(models, protocol),
      });
    case 'openai-chat-completions':
      return new OpenAIChatCompletionsClient({
        ...options,
        thinkingSwitchModels: thinkingSwitchModels(models, protocol),
      });
  }
}

function thinkingSwitchModels(
  models: readonly BuiltinModelRegistration[],
  protocol: BuiltinProtocol,
): readonly string[] {
  return Object.freeze(models.flatMap((model) => (
    model.protocol === protocol && (model.reasoning?.thinking?.length ?? 0) > 0
      ? [model.modelId]
      : []
  )));
}

function captureConfig(config: BuiltinLlmProviderConfig): BuiltinLlmProviderConfig {
  return Object.freeze({
    sources: Object.freeze(config.sources.map((source) => Object.freeze({
      ...source,
      models: Object.freeze(source.models.map((model, index) => Object.freeze({
        ...model,
        ...normalizeBuiltinReasoningConfig(model, `sources[${source.id}].models[${index}]`),
      }))),
    }))),
  });
}
