import { describe, expect, it } from 'vitest';
import {
  resolveInputTokenBudget,
  resolveSummaryInputTokenBudget,
  resolveSummaryOutputTokenLimit,
  SUMMARY_OUTPUT_TOKEN_LIMIT,
} from './input-budget.js';

describe('resolveInputTokenBudget', () => {
  it('uses a known Prompt limit without subtracting output headroom again', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 922_000,
      maximumContextTokens: 1_050_000,
      maximumPromptTokens: 922_000,
      maximumOutputTokens: 128_000,
    }, 20_000)).toBe(922_000);
  });

  it('bounds Context-only headroom by ten percent', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 32_768,
      maximumContextTokens: 32_768,
    }, 20_000)).toBe(29_492);
  });

  it('bounds Context-only headroom by the known maximum output', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 32_768,
      maximumContextTokens: 32_768,
      maximumOutputTokens: 2_048,
    }, 20_000)).toBe(30_720);
  });

  it('uses the invocation output limit before the model capability', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 100_000,
      maximumContextTokens: 100_000,
      maximumOutputTokens: 50_000,
    }, 20_000, 4_096)).toBe(95_904);
  });

  it('bounds Context-only headroom by configured policy', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 100_000,
      maximumContextTokens: 100_000,
      maximumOutputTokens: 50_000,
    }, 4_096)).toBe(95_904);
  });

  it('does not reserve output when configured reserve is zero', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 32_768,
      maximumContextTokens: 32_768,
      maximumOutputTokens: 8_192,
    }, 0)).toBe(32_768);
  });

  it('uses the Provider effective fallback when raw limits are unknown', () => {
    expect(resolveInputTokenBudget({
      effectiveContextLimit: 131_072,
    }, 20_000)).toBe(131_072);
  });
});

describe('summary budget', () => {
  it('requests 2048 output tokens bounded by capability and invocation default', () => {
    const facts = { effectiveContextLimit: 128_000 };
    expect(SUMMARY_OUTPUT_TOKEN_LIMIT).toBe(2048);
    expect(resolveSummaryOutputTokenLimit(facts)).toBe(2048);
    expect(resolveSummaryOutputTokenLimit({ ...facts, maximumOutputTokens: 1024 })).toBe(1024);
    expect(resolveSummaryOutputTokenLimit(facts, 512)).toBe(512);
    expect(resolveSummaryOutputTokenLimit({ ...facts, maximumOutputTokens: 1024 }, 1536)).toBe(1024);
    expect(resolveSummaryOutputTokenLimit({ ...facts, maximumOutputTokens: 0 })).toBe(0);
  });

  it('reserves the full summary allowance even when Prompt and total Context are both known', () => {
    const facts = {
      effectiveContextLimit: 128_000,
      maximumContextTokens: 131_072,
      maximumPromptTokens: 131_072,
      maximumOutputTokens: 8192,
    };
    expect(resolveInputTokenBudget(facts, 4096)).toBe(131_072);
    expect(resolveSummaryInputTokenBudget(facts, 4096)).toBe(129_024);
  });

  it('subtracts the allowance from an effective-only fallback and keeps Prompt-only unchanged', () => {
    expect(resolveSummaryInputTokenBudget({ effectiveContextLimit: 131_072 }, 4096)).toBe(129_024);
    expect(resolveSummaryInputTokenBudget({ effectiveContextLimit: 1000 }, 4096, 4096)).toBe(0);
    expect(resolveSummaryInputTokenBudget({ effectiveContextLimit: 131_072, maximumPromptTokens: 60_000 }, 4096)).toBe(60_000);
  });

  it('bounds summary capacity by configured reserve and by total context minus allowance', () => {
    const facts = { effectiveContextLimit: 100_000, maximumContextTokens: 100_000 };
    expect(resolveSummaryInputTokenBudget(facts, 20_000)).toBe(97_952);
    expect(resolveSummaryInputTokenBudget(facts, 1_000)).toBe(97_952);
    expect(resolveSummaryInputTokenBudget(facts, 20_000, 0)).toBe(100_000);
  });
});
