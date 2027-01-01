import { describe, expect, it } from 'vitest';
import { composerModelName } from './model-presentation';

describe('composer model presentation', () => {
  it('removes only the built-in source qualification from model names', () => {
    expect(composerModelName('builtin', {
      modelId: 'relay:deepseek-v4',
      displayName: 'llm-relay / DeepSeek V4.1 Flash 1017',
    })).toBe('DeepSeek V4.1 Flash 1017');
    expect(composerModelName('builtin', {
      modelId: 'relay:qwen',
      displayName: 'llm-relay / Qwen / Max',
    })).toBe('Qwen / Max');
    expect(composerModelName('builtin', { modelId: 'relay:plain', displayName: 'Plain model' })).toBe('Plain model');
    expect(composerModelName('builtin', { modelId: 'relay:fallback' })).toBe('relay:fallback');
    expect(composerModelName('extension', {
      modelId: 'vendor/model',
      displayName: 'Vendor / Model',
    })).toBe('Vendor / Model');
  });
});
