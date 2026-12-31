import { describe, expect, it } from 'vitest';

import {
  BuiltinLlmConfigError,
  builtinCatalogModelId,
  builtinCredentialPath,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_BUILTIN_CONTEXT_LIMIT,
  validateBuiltinLlmProviderConfig,
} from './config.js';

const source = (models: unknown[] = [], overrides: Record<string, unknown> = {}) => ({
  id: 'relay',
  baseURL: 'https://example.test/v1',
  models,
  ...overrides,
});
const config = (models: unknown[] = []) => validateBuiltinLlmProviderConfig({ sources: [source(models)] });

describe('Built-in LLM configuration', () => {
  it('owns its operational defaults', () => {
    expect(DEFAULT_BUILTIN_CONTEXT_LIMIT).toBe(131_072);
    expect(DEFAULT_ANTHROPIC_MAX_TOKENS).toBe(4_096);
  });

  it('accepts empty sources and empty source model lists', () => {
    expect(validateBuiltinLlmProviderConfig({ sources: [] })).toEqual({ sources: [] });
    expect(validateBuiltinLlmProviderConfig({ sources: [source()] }).sources[0]?.models).toEqual([]);
  });

  it('normalizes each source URL and trims empty credentials', () => {
    expect(validateBuiltinLlmProviderConfig({
      sources: [source([], { baseURL: 'https://example.test/v1///', apiKey: '   ' })],
    })).toEqual({
      sources: [{ id: 'relay', baseURL: 'https://example.test/v1', models: [] }],
    });
  });

  it.each([
    'ftp://example.test/v1',
    'https://user@example.test/v1',
    'https://example.test/v1?secret=value',
    'https://example.test/v1#fragment',
    'not a URL',
  ])('rejects invalid source base URL %s', (baseURL) => {
    expect(() => validateBuiltinLlmProviderConfig({ sources: [source([], { baseURL })] }))
      .toThrow(expect.objectContaining({ fieldPath: 'sources[0].baseURL' }));
  });

  it.each([
    [':invalid', 'sources[0].id'],
    ['   ', 'sources[0].id'],
  ])('rejects invalid source IDs %#', (id, fieldPath) => {
    expect(() => validateBuiltinLlmProviderConfig({ sources: [source([], { id })] }))
      .toThrow(expect.objectContaining({ fieldPath }));
  });

  it('rejects duplicate source IDs while allowing same upstream model IDs in different sources', () => {
    expect(() => validateBuiltinLlmProviderConfig({
      sources: [source([], { id: 'same' }), source([], { id: 'same' })],
    })).toThrow(expect.objectContaining({ fieldPath: 'sources[1].id' }));
    expect(validateBuiltinLlmProviderConfig({
      sources: [
        source([{ modelId: 'same', protocol: 'openai-responses' }], { id: 'first' }),
        source([{ modelId: 'same', protocol: 'anthropic-messages' }], { id: 'second' }),
      ],
    }).sources).toHaveLength(2);
  });

  it('escapes opaque model IDs injectively and escapes credential property paths', () => {
    expect(builtinCatalogModelId('relay', 'model:latest')).toBe('relay:model%3Alatest');
    expect(builtinCatalogModelId('relay', 'model%3Alatest')).toBe('relay:model%253Alatest');
    expect(builtinCredentialPath('a/b~c')).toBe('/builtin/sources/a~1b~0c/apiKey');
  });

  it.each(['responses', 'v1/responses', '/anthropic/v1/messages/'])(
    'preserves an explicit relative endpoint %s',
    (endpoint) => {
      expect(config([{ modelId: 'a', protocol: 'openai-responses', endpoint }])
        .sources[0]?.models[0]?.endpoint).toBe(endpoint);
    },
  );

  it.each([
    null, 1, '', ' ', '/', '///', 'https://other.test/responses',
    '//other.test/responses', 'responses?q=1', 'responses#part',
    'v1\\responses', 'v1/../responses', './responses', 'v1/%2e%2e/responses',
    'v1/.%2E/responses', 'v1/with space',
  ])('rejects invalid model endpoint at its field: %s', (endpoint) => {
    expect(() => config([{ modelId: 'a', protocol: 'openai-responses', endpoint }]))
      .toThrow(expect.objectContaining({ fieldPath: 'sources[0].models[0].endpoint' }));
  });

  it('validates model fields and all supported protocols', () => {
    const models = [
      { modelId: 'a', protocol: 'anthropic-messages' },
      {
        modelId: 'b',
        protocol: 'openai-responses',
        displayName: 'Model B',
        maximumContextTokens: 300_000,
        maximumPromptTokens: 272_000,
        maximumOutputTokens: 28_000,
        reasoning: { efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
      },
      { modelId: 'c', protocol: 'openai-chat-completions' },
    ];
    expect(config(models).sources[0]?.models).toEqual(models);
  });

  it.each([
    [[{ modelId: '', protocol: 'openai-responses' }], 'sources[0].models[0].modelId'],
    [[
      { modelId: 'same', protocol: 'openai-responses' },
      { modelId: 'same', protocol: 'anthropic-messages' },
    ], 'sources[0].models[1].modelId'],
    [[{ modelId: 'a', protocol: 'unsupported' }], 'sources[0].models[0].protocol'],
    [[{ modelId: 'a', protocol: 'openai-responses', displayName: ' ' }], 'sources[0].models[0].displayName'],
    [[{ modelId: 'a', protocol: 'openai-responses', maximumContextTokens: 0 }], 'sources[0].models[0].maximumContextTokens'],
    [[{ modelId: 'a', protocol: 'openai-responses', maximumPromptTokens: 1.5 }], 'sources[0].models[0].maximumPromptTokens'],
    [[{ modelId: 'a', protocol: 'openai-responses', outputTokenLimit: 4096 }], 'sources[0].models[0].outputTokenLimit'],
    [[{ modelId: 'a', protocol: 'openai-responses', reasoning: null }], 'sources[0].models[0].reasoning'],
    [[{ modelId: 'a', protocol: 'openai-responses', reasoning: { effort: ['high'] } }], 'sources[0].models[0].reasoning.effort'],
  ])('rejects invalid model registrations %#', (models, fieldPath) => {
    expect(() => config(models as unknown[])).toThrow(expect.objectContaining({ fieldPath }));
  });

  it('defensively copies/freeze reasoning capabilities and rejects unknown model fields', () => {
    const efforts: Array<'high' | 'low' | 'medium'> = ['high', 'low', 'medium'];
    const result = config([{ modelId: 'a', protocol: 'openai-chat-completions', reasoning: { efforts } }]);
    efforts.reverse();
    const reasoning = result.sources[0]?.models[0]?.reasoning;
    expect(reasoning?.efforts).toEqual(['high', 'low', 'medium']);
    expect(Object.isFrozen(reasoning?.efforts)).toBe(true);
    expect(() => config([{
      modelId: 'anthropic',
      protocol: 'anthropic-messages',
      anthropicThinking: { mode: 'adaptive' },
    }])).toThrow(BuiltinLlmConfigError);
  });
});
