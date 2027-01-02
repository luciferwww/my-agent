import { describe, expect, it, vi } from 'vitest';
import { providerPort } from '../../../test-fixtures/provider.js';
import type {
  ModelInvocationPort,
  ModelInvocationRequest,
  ModelInvocationResponse,
  ModelStreamEvent,
  ProviderReplayState,
} from '../../../core/model-invocation/index.js';
import {
  BUILTIN_MODEL_ROUTER_PROTOCOL,
  BuiltinLlmProvider,
} from './BuiltinLlmProvider.js';
import { BUILTIN_SOURCE_CONNECTION_ID, builtinCatalogModelId, type BuiltinProtocol } from './config.js';

const emptyResponse: ModelInvocationResponse = {
  content: [],
  toolCalls: [],
  stopReason: 'end_turn',
  usage: { inputTokens: 0, outputTokens: 0 },
};

describe('BuiltinLlmProvider', () => {
  it('routes equal upstream IDs through their source URL/key and preserves the opaque upstream ID', async () => {
    const calls: Array<{ baseURL: string; apiKey?: string; model: string }> = [];
    const created: Array<{ protocol: BuiltinProtocol; baseURL: string }> = [];
    const provider = new BuiltinLlmProvider({
      sources: [
        {
          id: 'relay-a',
          baseURL: 'https://a.example/v1',
          apiKey: 'key-a',
          models: [{ modelId: 'model:latest', protocol: 'openai-responses' }],
        },
        {
          id: 'relay-b',
          baseURL: 'https://b.example/v1',
          apiKey: 'key-b',
          models: [{ modelId: 'model:latest', protocol: 'openai-responses' }],
        },
      ],
    }, {
      createClient(protocol, options) {
        created.push({ protocol, baseURL: options.baseURL });
        return {
          ...emptyPort,
          async chat(request) {
            calls.push({ baseURL: options.baseURL, apiKey: options.apiKey, model: request.model });
            return emptyResponse;
          },
        };
      },
    });

    const models = (await provider.entry.getModelCatalog()).models;
    expect(models.map((model) => model.modelId)).toEqual([
      'relay-a:model%3Alatest',
      'relay-b:model%3Alatest',
    ]);
    await providerPort(provider.entry).chat({ model: 'relay-a:model%3Alatest', messages: [] });
    await providerPort(provider.entry).chat({ model: 'relay-b:model%3Alatest', messages: [] });
    expect(calls).toEqual([
      { baseURL: 'https://a.example/v1', apiKey: 'key-a', model: 'model:latest' },
      { baseURL: 'https://b.example/v1', apiKey: 'key-b', model: 'model:latest' },
    ]);
    expect(created).toEqual([
      { protocol: 'openai-responses', baseURL: 'https://a.example/v1' },
      { protocol: 'openai-responses', baseURL: 'https://b.example/v1' },
    ]);
  });

  it('keeps Built-in connection identity stable and projects invocation metadata to the Catalog ID', async () => {
    const provider = new BuiltinLlmProvider({
      sources: [{
        id: 'relay',
        displayName: 'Local Relay',
        baseURL: 'https://example.test/v1',
        models: [{ modelId: 'model', protocol: 'openai-responses', displayName: 'Model' }],
      }],
    }, {
      createClient: () => ({
        ...emptyPort,
        async *chatStream(request) {
          yield {
            type: 'message_start',
            invocation: {
              id: 'invoke',
              source: {
                providerId: 'builtin',
                connectionId: 'https://example.test/v1',
                requestModelId: request.model,
                wireProtocol: 'openai-responses',
              },
            },
          };
          yield { type: 'message_end', stopReason: 'end_turn', usage: emptyResponse.usage };
        },
      }),
    });
    const catalogModelId = builtinCatalogModelId('relay', 'model');
    const connection = provider.entry.resolveConnection();
    expect(connection).toEqual({
      ok: true, connection: { endpointId: BUILTIN_SOURCE_CONNECTION_ID },
    });
    if (!connection.ok) throw new Error('Expected connection.');
    expect((await provider.entry.getModelCatalog()).resolveModel(catalogModelId, connection.connection))
      .toMatchObject({
        ok: true,
        descriptor: {
          identity: { providerId: 'builtin', modelId: catalogModelId },
          protocol: BUILTIN_MODEL_ROUTER_PROTOCOL,
          connection: { endpointId: BUILTIN_SOURCE_CONNECTION_ID },
        },
      });

    const events = [];
    for await (const event of providerPort(provider.entry).chatStream({ model: catalogModelId, messages: [] })) {
      events.push(event);
    }
    expect(events[0]).toMatchObject({
      type: 'message_start',
      invocation: { source: {
        providerId: 'builtin',
        connectionId: BUILTIN_SOURCE_CONNECTION_ID,
        requestModelId: catalogModelId,
        wireProtocol: 'openai-responses',
      } },
    });
    expect((await provider.entry.getModelCatalog()).models).toEqual([
      { modelId: catalogModelId, displayName: 'Local Relay / Model', budgetFacts: { effectiveContextLimit: 131072 } },
    ]);
  });

  it('replays Thinking only when its source route still matches and preserves ordinary text', async () => {
    const route = {
      id: 'relay',
      baseURL: 'https://old.example/v1',
      models: [{ modelId: 'model', protocol: 'openai-responses' as const }],
    };
    const replay: ProviderReplayState = {
      format: 'openai-responses.reasoning-item.v1',
      payload: {
        item: {
          type: 'reasoning', id: 'reasoning-1',
          summary: [{ type: 'summary_text', text: 'thinking' }],
          status: 'completed',
        },
      },
    };
    const first = new BuiltinLlmProvider({ sources: [route] }, {
      createClient: () => ({
        ...emptyPort,
        async chat(request) {
          return {
            ...emptyResponse,
            content: [{ type: 'thinking', id: 'invoke:thinking-1', status: 'complete', text: 'thinking', replay }],
            invocation: {
              id: 'invoke',
              source: {
                providerId: 'builtin',
                connectionId: request.model,
                requestModelId: request.model,
                wireProtocol: 'openai-responses',
              },
              completion: { status: 'complete', stopReason: 'end_turn', usage: emptyResponse.usage },
            },
          };
        },
      }),
    });
    const firstResponse = await providerPort(first.entry).chat({
      model: 'relay:model', messages: [],
    });
    const priorMessage: ModelInvocationRequest['messages'][number] = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'answer' },
        ...(firstResponse.content.filter((block) => block.type === 'thinking')),
      ],
      invocation: firstResponse.invocation,
    };

    const requestRecords: ModelInvocationRequest[] = [];
    const changedRoute = { ...route, baseURL: 'https://new.example/v1' };
    const second = new BuiltinLlmProvider({ sources: [changedRoute] }, {
      createClient: () => ({
        ...emptyPort,
        async chat(request) {
          requestRecords.push(request);
          return emptyResponse;
        },
      }),
    });
    await providerPort(second.entry).chat({
      model: 'relay:model',
      messages: [priorMessage],
    });
    expect(requestRecords[0]?.messages).toEqual([{
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      invocation: priorMessage.invocation,
    }]);

    const sameRouteRequests: ModelInvocationRequest[] = [];
    const sameRoute = new BuiltinLlmProvider({ sources: [{ ...route, apiKey: 'rotated-key' }] }, {
      createClient: () => ({
        ...emptyPort,
        async chat(request) {
          sameRouteRequests.push(request);
          return emptyResponse;
        },
      }),
    });
    await providerPort(sameRoute.entry).chat({ model: 'relay:model', messages: [priorMessage] });
    expect(sameRouteRequests[0]?.model).toBe('model');
    expect(sameRouteRequests[0]?.messages[0]?.invocation?.source).toMatchObject({
      connectionId: route.baseURL,
      requestModelId: 'model',
      wireProtocol: 'openai-responses',
    });
    expect((sameRouteRequests[0]?.messages[0]?.content as { type: string; replay?: ProviderReplayState }[])
      .find((block) => block.type === 'thinking')?.replay).toEqual(replay);
  });

  it('does not create Clients for empty source/model lists and creates one per source protocol', async () => {
    const createClient = vi.fn((_protocol: BuiltinProtocol): ModelInvocationPort => emptyPort);
    const empty = new BuiltinLlmProvider({ sources: [{ id: 'empty', baseURL: 'https://empty.example', models: [] }] }, { createClient });
    expect((await empty.entry.getModelCatalog()).models).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();

    new BuiltinLlmProvider({
      sources: [
        {
          id: 'a', baseURL: 'https://a.example',
          models: [
            { modelId: 'one', protocol: 'openai-responses' },
            { modelId: 'two', protocol: 'openai-responses' },
            { modelId: 'three', protocol: 'anthropic-messages' },
          ],
        },
        { id: 'b', baseURL: 'https://b.example', models: [{ modelId: 'one', protocol: 'openai-responses' }] },
      ],
    }, { createClient });
    expect(createClient).toHaveBeenCalledTimes(3);
  });

  it('publishes no output default and sends only an explicit request cap clamped to maximumOutputTokens', async () => {
    const requests: ModelInvocationRequest[] = [];
    const provider = new BuiltinLlmProvider({
      sources: [{
        id: 'relay', baseURL: 'https://example.test/v1',
        models: [{
          modelId: 'model', protocol: 'openai-responses',
          maximumContextTokens: 128_000, maximumOutputTokens: 1024,
        }],
      }],
    }, {
      createClient: () => ({
        ...emptyPort,
        async chat(request) {
          requests.push(request);
          return emptyResponse;
        },
      }),
    });
    const connection = provider.entry.resolveConnection();
    if (!connection.ok) throw new Error('Expected connection.');
    const modelId = builtinCatalogModelId('relay', 'model');
    const catalog = await provider.entry.getModelCatalog();
    expect(catalog.resolveModel(modelId, connection.connection))
      .toMatchObject({ ok: true, descriptor: { facts: { maximumOutputTokens: 1024 } } });
    const resolved = catalog.resolveModel(modelId, connection.connection);
    if (!resolved.ok) throw new Error('Expected model resolution.');
    expect(resolved.descriptor.invocationDefaults).toBeUndefined();

    await providerPort(provider.entry).chat({ model: modelId, messages: [] });
    await providerPort(provider.entry).chat({ model: modelId, messages: [], outputTokenLimit: 2048 });
    await providerPort(provider.entry).chat({ model: modelId, messages: [], outputTokenLimit: 256 });
    expect(requests.map((request) => request.outputTokenLimit))
      .toEqual([undefined, 1024, 256]);
  });
});

const emptyPort: ModelInvocationPort = {
  async chat() { return emptyResponse; },
  async *chatStream(): AsyncIterable<ModelStreamEvent> {
    yield { type: 'message_start' };
    yield { type: 'message_end', stopReason: 'end_turn', usage: emptyResponse.usage };
  },
};
