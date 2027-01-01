import { describe, expect, it } from 'vitest';
import {
  defaultInputBudget,
  formatInputBudgetTokens,
  inputBudgetOptions,
  inputBudgetPresets,
  inputTokenLimitForRequest,
  modelInputTokenBudget,
  reconcileInputBudgetSelection,
} from './input-budget';

const K = 1024;

describe('client input budget policy', () => {
  it('offers binary doubling presets strictly below the published budget only', () => {
    expect(inputBudgetPresets(96 * K)).toEqual([]);
    expect(inputBudgetPresets(128 * K)).toEqual([]);
    expect(inputBudgetPresets(240 * K)).toEqual([128 * K]);
    expect(inputBudgetPresets(480 * K)).toEqual([128 * K, 256 * K]);
    expect(inputBudgetPresets(960 * K)).toEqual([128 * K, 256 * K, 512 * K]);
    expect(inputBudgetPresets(1000 * 1000)).toEqual([128 * K, 256 * K, 512 * K]);
    expect(inputBudgetPresets(null)).toEqual([]);
  });

  it('defaults to the full model budget up to 512K and to the 512K cap above it', () => {
    expect(defaultInputBudget(null)).toBe('model-default');
    expect(defaultInputBudget(96 * K)).toBe('model-default');
    expect(defaultInputBudget(128 * K)).toBe('model-default');
    expect(defaultInputBudget(200 * K)).toBe('model-default');
    expect(defaultInputBudget(300 * K)).toBe('model-default');
    expect(defaultInputBudget(512 * K)).toBe('model-default');
    expect(defaultInputBudget(512 * K + 1)).toBe(512 * K);
    expect(defaultInputBudget(1024 * K)).toBe(512 * K);
  });

  it('preserves valid selections but reapplies policy to invalid ones', () => {
    const million = 1000 * 1000;
    expect(reconcileInputBudgetSelection('unset', million)).toBe(512 * K);
    expect(reconcileInputBudgetSelection('unset', 300 * K)).toBe('model-default');
    expect(reconcileInputBudgetSelection('model-default', million)).toBe('model-default');
    expect(reconcileInputBudgetSelection(128 * K, million)).toBe(128 * K);
    expect(reconcileInputBudgetSelection(512 * K, million)).toBe(512 * K);
    expect(reconcileInputBudgetSelection(512 * K, 300 * K)).toBe('model-default');
    expect(reconcileInputBudgetSelection(128 * K, null)).toBe('model-default');
  });

  it('sends exact integers and omits the field for model default or invalid input', () => {
    expect(inputTokenLimitForRequest(131072)).toBe(131072);
    expect(inputTokenLimitForRequest('model-default')).toBeUndefined();
    expect(inputTokenLimitForRequest('unset')).toBeUndefined();
    expect(inputTokenLimitForRequest(1.5)).toBeUndefined();
  });

  it('keeps every displayed budget in K or M units', () => {
    expect(formatInputBudgetTokens(131072)).toBe('128K');
    expect(formatInputBudgetTokens(980000)).toBe('957K');
    expect(formatInputBudgetTokens(242144)).toBe('236K');
    expect(formatInputBudgetTokens(1000000)).toBe('977K');
    expect(formatInputBudgetTokens(1024 * 1024)).toBe('1M');
    expect(formatInputBudgetTokens(1_572_864)).toBe('1.5M');
    expect(formatInputBudgetTokens(0)).toBe('');
    expect(formatInputBudgetTokens(Number.NaN)).toBe('');
    const options = inputBudgetOptions(1000000);
    expect(options.map(option => option.label)).toEqual(['128K', '256K', '512K', '977K']);
    expect(options.at(-1)!.title).toContain('inputTokenLimit is omitted');
  });

  it('accepts only valid numeric catalog budgets', () => {
    expect(modelInputTokenBudget({ inputTokenBudget: 262144 })).toBe(262144);
    expect(modelInputTokenBudget({ inputTokenBudget: 0 })).toBeNull();
    expect(modelInputTokenBudget({ inputTokenBudget: 1.5 })).toBeNull();
    expect(modelInputTokenBudget({})).toBeNull();
  });
});
