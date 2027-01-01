export const INPUT_BUDGET_K = 1024;
export const INPUT_BUDGET_DEFAULT_CEILING = 512 * INPUT_BUDGET_K;

export type InputBudgetSelection = 'unset' | 'model-default' | number;
export type InputBudgetChoice = 'model-default' | number;

export interface InputBudgetOption {
  readonly value: InputBudgetChoice;
  readonly label: string;
  readonly title: string;
}

export function modelInputTokenBudget(model: unknown): number | null {
  if (!model || typeof model !== 'object') return null;
  const budget = (model as { inputTokenBudget?: unknown }).inputTokenBudget;
  return typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0 ? budget : null;
}

export function inputBudgetPresets(budget: number | null): number[] {
  if (budget === null) return [];
  const presets: number[] = [];
  for (let candidate = 128 * INPUT_BUDGET_K; candidate < budget; candidate *= 2) {
    presets.push(candidate);
  }
  return presets;
}

export function defaultInputBudget(budget: number | null): InputBudgetChoice {
  // At or below the ceiling the model's full derived budget is already the desired limit.
  // Above it, use the explicit 512K preset so large models do not start uncapped.
  if (budget === null || budget <= INPUT_BUDGET_DEFAULT_CEILING) return 'model-default';
  return INPUT_BUDGET_DEFAULT_CEILING;
}

export function reconcileInputBudgetSelection(
  selection: InputBudgetSelection,
  budget: number | null,
): InputBudgetSelection {
  if (selection === 'model-default') return selection;
  if (typeof selection === 'number' && inputBudgetPresets(budget).includes(selection)) return selection;
  return defaultInputBudget(budget);
}

export function inputTokenLimitForRequest(selection: InputBudgetSelection): number | undefined {
  return typeof selection === 'number' && Number.isSafeInteger(selection) && selection > 0
    ? selection
    : undefined;
}

export function formatInputBudgetTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  const inMillions = tokens >= INPUT_BUDGET_K * INPUT_BUDGET_K;
  const value = tokens / (inMillions ? INPUT_BUDGET_K * INPUT_BUDGET_K : INPUT_BUDGET_K);
  const rounded = value >= 100 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded}${inMillions ? 'M' : 'K'}`;
}

export function inputBudgetOptions(budget: number | null): InputBudgetOption[] {
  const modelDefault: InputBudgetOption = {
    value: 'model-default',
    label: budget === null ? 'Model default' : formatInputBudgetTokens(budget),
    title: budget === null
      ? 'Use the model default input budget; inputTokenLimit is omitted'
      : `Model-derived input budget: ${budget.toLocaleString('en-US')} input tokens; inputTokenLimit is omitted`,
  };
  return [
    ...inputBudgetPresets(budget).map(tokens => ({
      value: tokens as InputBudgetChoice,
      label: formatInputBudgetTokens(tokens),
      title: `${tokens.toLocaleString('en-US')} input tokens per main model call`,
    })),
    modelDefault,
  ];
}
