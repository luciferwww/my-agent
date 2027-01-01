import { describe, expect, it, vi } from 'vitest';
import { readProviderModelCatalog } from './provider-catalog.js';
import type { ProviderProjectionEntry } from './types.js';

describe('Provider-owned catalog reads', () => {
  it('reads each time and never retains a Core model catalog', async () => {
    let models = [{ modelId: 'first' }];
    const provider: ProviderProjectionEntry = {
      id: 'test',
      protocol: 'test',
      resolveConnection: () => ({ ok: false, category: 'connection_missing', message: 'unused' }),
      getModelCatalog: vi.fn(async () => ({
        models,
        resolveModel: () => ({ ok: false, category: 'model_rejected', message: 'unused' } as const),
      })),
    };
    const first = await readProviderModelCatalog(provider);
    models = [{ modelId: 'second' }];
    const second = await readProviderModelCatalog(provider);
    expect(first.models).toEqual([{ modelId: 'first' }]);
    expect(second.models).toEqual([{ modelId: 'second' }]);
    expect(provider.getModelCatalog).toHaveBeenCalledTimes(2);
  });

  it('normalizes optional budget facts and clamps the invocation output default', async () => {
    const provider = {
      id: 'test', protocol: 'test',
      resolveConnection: () => ({ ok: false, category: 'connection_missing', message: 'unused' }),
      getModelCatalog: async () => ({
        models: [{
          modelId: 'known',
          budgetFacts: {
            effectiveContextLimit: 131072, maximumContextTokens: 131072,
            maximumPromptTokens: 120000, maximumOutputTokens: 8192, outputTokenLimit: 16384,
          },
        }, { modelId: 'unknown' }],
        resolveModel: () => ({ ok: false, category: 'model_rejected', message: 'unused' } as const),
      }),
    } satisfies ProviderProjectionEntry;
    const catalog = await readProviderModelCatalog(provider);
    expect(catalog.models[0]).toEqual({
      modelId: 'known',
      budgetFacts: {
        effectiveContextLimit: 131072, maximumContextTokens: 131072,
        maximumPromptTokens: 120000, maximumOutputTokens: 8192, outputTokenLimit: 8192,
      },
    });
    expect(catalog.models[1]).toEqual({ modelId: 'unknown' });
  });

  it.each([
    ['missing effective fallback', { maximumContextTokens: 1000 }],
    ['zero limit', { effectiveContextLimit: 0 }],
    ['prompt above total context', { effectiveContextLimit: 1000, maximumContextTokens: 1000, maximumPromptTokens: 1001 }],
    ['output above total context', { effectiveContextLimit: 1000, maximumContextTokens: 1000, maximumOutputTokens: 1001 }],
    ['fractional output default', { effectiveContextLimit: 1000, outputTokenLimit: 1.5 }],
  ])('rejects invalid supplied budget facts: %s', async (_label, budgetFacts) => {
    const provider = {
      id: 'test', protocol: 'test',
      resolveConnection: () => ({ ok: false, category: 'connection_missing', message: 'unused' }),
      getModelCatalog: async () => ({
        models: [{ modelId: 'bad', budgetFacts }],
        resolveModel: () => ({ ok: false, category: 'model_rejected', message: 'unused' } as const),
      }),
    } as unknown as ProviderProjectionEntry;
    await expect(readProviderModelCatalog(provider)).rejects.toThrow('invalid budget facts');
  });
});
