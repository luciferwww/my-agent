import type { ChatMessage, ModelInvocationPort } from '../../model-invocation/index.js';
import { ContextOverflowError } from '../../model-invocation/index.js';
import {
  CompactionPlanError,
  buildChunkSummaryPrompt,
  buildMergeSummaryPrompt,
  chunkSummaryInput,
  estimateSummaryRequestTokens,
  planSummaryMergeRound,
  serializeMessagesForSummary,
} from './compaction-plan.js';

export const MAX_SUMMARY_INVOCATIONS_PER_ROOT_TURN = 24;

export type SummaryWorkErrorCode =
  | 'invocation-limit'
  | 'invalid-summary-budget'
  | 'empty-output'
  | 'output-truncated'
  | 'incomplete-response'
  | 'summary-overflow-unsplittable';

export class SummaryWorkError extends Error {
  constructor(readonly code: SummaryWorkErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SummaryWorkError';
  }
}

/**
 * Root-Turn-wide shared allowance. Every actual Provider invocation consumes a
 * slot before the request starts, including failed and size-retried calls.
 */
export class SummaryInvocationCounter {
  private consumed = 0;

  constructor(readonly limit = MAX_SUMMARY_INVOCATIONS_PER_ROOT_TURN) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError('Summary invocation limit must be a positive safe integer.');
    }
  }

  get used(): number {
    return this.consumed;
  }

  get remaining(): number {
    return this.limit - this.consumed;
  }

  consume(): void {
    if (this.consumed >= this.limit) {
      throw new SummaryWorkError(
        'invocation-limit',
        `Summary work exhausted its ${this.limit}-invocation allowance for this Root Turn.`,
      );
    }
    this.consumed++;
  }
}

export interface SummarizeWithinBudgetParams {
  readonly messages: readonly ChatMessage[];
  readonly llmClient: Pick<ModelInvocationPort, 'chatStream'>;
  readonly model: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly summaryInputBudgetTokens: number;
  readonly summaryOutputTokenLimit: number;
  readonly customInstructions?: string;
  readonly invocations: SummaryInvocationCounter;
}

export interface SummaryWorkResult {
  readonly summary: string;
  readonly invocations: number;
  readonly partialCount: number;
}

interface InvokeParams {
  readonly prompt: string;
  readonly llmClient: Pick<ModelInvocationPort, 'chatStream'>;
  readonly model: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly summaryOutputTokenLimit: number;
  readonly invocations: SummaryInvocationCounter;
  readonly requestTokens: number;
  readonly summaryInputBudgetTokens: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

async function invokeSummaryPrompt(params: InvokeParams): Promise<string> {
  throwIfAborted(params.signal);
  if (params.requestTokens > params.summaryInputBudgetTokens) {
    throw new CompactionPlanError(
      'summary-input-bound',
      `Summary request estimate ${params.requestTokens} exceeds the target-model input capacity `
      + `(${params.summaryInputBudgetTokens} tokens).`,
    );
  }
  params.invocations.consume();
  throwIfAborted(params.signal);

  let text = '';
  let stopReason: string | undefined;
  for await (const event of params.llmClient.chatStream({
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    model: params.model,
    messages: [{ role: 'user', content: params.prompt }],
    outputTokenLimit: params.summaryOutputTokenLimit,
    ...(params.signal === undefined ? {} : { signal: params.signal }),
  })) {
    throwIfAborted(params.signal);
    switch (event.type) {
      case 'text_delta':
        text += event.text;
        break;
      case 'message_end':
        stopReason = event.stopReason;
        break;
      case 'error':
        throw event.error;
      default:
        break;
    }
  }
  throwIfAborted(params.signal);

  if (stopReason === 'aborted') throw new DOMException('Aborted', 'AbortError');
  if (stopReason === 'error') {
    throw new SummaryWorkError('incomplete-response', 'Summary invocation ended without a usable response.');
  }
  if (stopReason === 'max_tokens' || stopReason === 'max_output_tokens' || stopReason === 'length') {
    throw new SummaryWorkError(
      'output-truncated',
      `Summary output reached its ${params.summaryOutputTokenLimit}-token bound before completion.`,
    );
  }
  const summary = text.trim();
  if (summary.length === 0) {
    throw new SummaryWorkError('empty-output', 'Summary invocation returned no text.');
  }
  return summary;
}

function splitTextForOverflow(text: string): [string, string] {
  if (text.length < 2) {
    throw new SummaryWorkError(
      'summary-overflow-unsplittable',
      'Provider overflowed on a summary input that cannot be split further.',
    );
  }
  let middle = Math.floor(text.length / 2);
  const previous = text.charCodeAt(middle - 1);
  const next = text.charCodeAt(middle);
  if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) middle--;
  if (middle <= 0 || middle >= text.length) {
    throw new SummaryWorkError(
      'summary-overflow-unsplittable',
      'Provider overflowed on a summary input that cannot be split at a valid character boundary.',
    );
  }
  return [text.slice(0, middle), text.slice(middle)];
}

/**
 * Summarize already target-prepared history in order, within explicit capacities.
 * Provider calls are sequential; successful earlier partials are retained while
 * only the work item that overflowed is split.
 */
export async function summarizeMessagesWithinBudget(
  params: SummarizeWithinBudgetParams,
): Promise<SummaryWorkResult> {
  if (!Number.isSafeInteger(params.summaryInputBudgetTokens) || params.summaryInputBudgetTokens <= 0) {
    throw new SummaryWorkError(
      'invalid-summary-budget',
      'Summary planning requires a positive target-model input capacity.',
    );
  }
  if (!Number.isSafeInteger(params.summaryOutputTokenLimit) || params.summaryOutputTokenLimit <= 0) {
    throw new SummaryWorkError(
      'invalid-summary-budget',
      'Summary calls require a positive explicit output-token bound.',
    );
  }
  const startedAt = params.invocations.used;
  const conversationText = serializeMessagesForSummary(params.messages);
  const plannedChunks = chunkSummaryInput(
    conversationText,
    params.summaryInputBudgetTokens,
    params.customInstructions,
  );
  if (plannedChunks.length === 0) {
    throw new CompactionPlanError('no-eligible-history', 'Cannot summarize: no eligible conversation text was produced.');
  }

  const partials: string[] = [];
  for (const plannedChunk of plannedChunks) {
    const pending = [plannedChunk];
    while (pending.length > 0) {
      throwIfAborted(params.signal);
      const piece = pending.shift()!;
      const prompt = buildChunkSummaryPrompt(piece, params.customInstructions);
      const requestTokens = estimateSummaryRequestTokens(prompt);
      try {
        partials.push(await invokeSummaryPrompt({
          prompt,
          requestTokens,
          llmClient: params.llmClient,
          model: params.model,
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
          ...(params.signal === undefined ? {} : { signal: params.signal }),
          summaryOutputTokenLimit: params.summaryOutputTokenLimit,
          summaryInputBudgetTokens: params.summaryInputBudgetTokens,
          invocations: params.invocations,
        }));
      } catch (error) {
        // Only a size rejection from this specific piece invalidates its work.
        // Earlier successful partials stay in `partials` and are not re-asked.
        if (!(error instanceof ContextOverflowError)) throw error;
        const [left, right] = splitTextForOverflow(piece);
        pending.unshift(left, right);
      }
    }
  }

  const merge = async (summaries: readonly string[]): Promise<string> => {
    if (summaries.length === 1) return summaries[0]!;
    const groups = planSummaryMergeRound(
      summaries,
      params.summaryInputBudgetTokens,
      params.customInstructions,
    );
    const next: string[] = [];
    for (const group of groups) {
      throwIfAborted(params.signal);
      if (group.passThrough !== undefined) {
        next.push(group.passThrough);
        continue;
      }
      const prompt = group.prompt!;
      const requestTokens = estimateSummaryRequestTokens(prompt);
      try {
        next.push(await invokeSummaryPrompt({
          prompt,
          requestTokens,
          llmClient: params.llmClient,
          model: params.model,
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
          ...(params.signal === undefined ? {} : { signal: params.signal }),
          summaryOutputTokenLimit: params.summaryOutputTokenLimit,
          summaryInputBudgetTokens: params.summaryInputBudgetTokens,
          invocations: params.invocations,
        }));
      } catch (error) {
        if (!(error instanceof ContextOverflowError)) throw error;
        // A merge overflow may split into smaller ordered groups only when
        // that changes the rejected request. Never resend the same pair.
        const section = summaries.slice(group.start, group.end);
        if (section.length <= 2) {
          throw new SummaryWorkError(
            'summary-overflow-unsplittable',
            'Provider overflowed while merging partial summaries that cannot be split into smaller groups.',
            { cause: error },
          );
        }
        const middle = Math.floor(section.length / 2);
        const left = await merge(section.slice(0, middle));
        const right = await merge(section.slice(middle));
        const combined = buildMergeSummaryPrompt([left, right], params.customInstructions);
        try {
          next.push(await invokeSummaryPrompt({
            prompt: combined,
            requestTokens: estimateSummaryRequestTokens(combined),
            llmClient: params.llmClient,
            model: params.model,
            ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
            ...(params.signal === undefined ? {} : { signal: params.signal }),
            summaryOutputTokenLimit: params.summaryOutputTokenLimit,
            summaryInputBudgetTokens: params.summaryInputBudgetTokens,
            invocations: params.invocations,
          }));
        } catch (combineError) {
          if (!(combineError instanceof ContextOverflowError)) throw combineError;
          throw new SummaryWorkError(
            'summary-overflow-unsplittable',
            'Provider overflowed while combining two ordered partial summaries that cannot be split further.',
            { cause: combineError },
          );
        }
      }
    }
    return next.length === 1 ? next[0]! : merge(next);
  };

  const summary = await merge(partials);
  return {
    summary,
    invocations: params.invocations.used - startedAt,
    partialCount: partials.length,
  };
}
