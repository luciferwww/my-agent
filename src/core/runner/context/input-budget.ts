import type { ResolvedModel } from '../../model-resolution/index.js';

const CONTEXT_HEADROOM_RATIO = 0.10;
export const SUMMARY_OUTPUT_TOKEN_LIMIT = 2048;

type ModelLimitFacts = Pick<
  ResolvedModel['facts'],
  | 'effectiveContextLimit'
  | 'maximumContextTokens'
  | 'maximumPromptTokens'
  | 'maximumOutputTokens'
>;

export function resolveInputTokenBudget(
  facts: ModelLimitFacts,
  configuredReserveTokens: number,
  outputTokenLimit?: number,
): number {
  if (facts.maximumPromptTokens !== undefined) {
    return facts.maximumPromptTokens;
  }

  if (facts.maximumContextTokens !== undefined) {
    const proportionalHeadroom = Math.floor(
      facts.maximumContextTokens * CONTEXT_HEADROOM_RATIO,
    );
    const outputHeadroom = Math.min(
      configuredReserveTokens,
      proportionalHeadroom,
      outputTokenLimit
        ?? facts.maximumOutputTokens
        ?? Number.POSITIVE_INFINITY,
    );
    return Math.max(0, facts.maximumContextTokens - outputHeadroom);
  }

  return facts.effectiveContextLimit;
}

/** Output allowance requested on every summary call, bounded by resolved model limits. */
export function resolveSummaryOutputTokenLimit(
  facts: ModelLimitFacts,
  invocationOutputDefault?: number,
): number {
  let allowance = SUMMARY_OUTPUT_TOKEN_LIMIT;
  if (facts.maximumOutputTokens !== undefined) allowance = Math.min(allowance, facts.maximumOutputTokens);
  if (invocationOutputDefault !== undefined) allowance = Math.min(allowance, invocationOutputDefault);
  return Math.max(0, allowance);
}

/**
 * Prepared-input capacity for summary requests of the resolved target model.
 * Independent of the caller's main input cap. The requested output allowance is
 * excluded from this capacity, so callers must not subtract it again.
 */
export function resolveSummaryInputTokenBudget(
  facts: ModelLimitFacts,
  configuredReserveTokens: number,
  invocationOutputDefault?: number,
): number {
  const allowance = resolveSummaryOutputTokenLimit(facts, invocationOutputDefault);
  const shared = resolveInputTokenBudget(facts, configuredReserveTokens, allowance);
  if (facts.maximumContextTokens !== undefined) {
    return Math.min(shared, Math.max(0, facts.maximumContextTokens - allowance));
  }
  if (facts.maximumPromptTokens !== undefined) return shared;
  return Math.min(shared, Math.max(0, facts.effectiveContextLimit - allowance));
}
