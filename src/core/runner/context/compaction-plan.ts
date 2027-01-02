import type { ChatContentBlock, ChatMessage, ChatToolDefinition } from '../../model-invocation/index.js';
import { ANTHROPIC_PATCH_SIZE, estimatePromptTokens } from './token-estimation.js';

const SUMMARY_WRAPPER_PREFIX = '[Previous conversation summary]\n\n';
const SUMMARY_WRAPPER_SUFFIX = '\n\n[End of summary. The conversation continues below.]';

const SUMMARY_FOCUS_LINES = [
  'Focus on: key decisions made, important findings, current task state, and any critical context needed to continue.',
  'Keep the summary under 500 words.',
];

export type CompactionPlanErrorCode =
  | 'no-eligible-history'
  | 'protected-input-fit'
  | 'summary-input-bound'
  | 'summary-merge-no-progress';

export class CompactionPlanError extends Error {
  constructor(readonly code: CompactionPlanErrorCode, message: string) {
    super(message);
    this.name = 'CompactionPlanError';
  }
}

export function wrapCompactionSummary(summary: string): string {
  return `${SUMMARY_WRAPPER_PREFIX}${summary}${SUMMARY_WRAPPER_SUFFIX}`;
}

export function isCompactionSummaryMessage(message: ChatMessage): boolean {
  return message.role === 'user'
    && typeof message.content === 'string'
    && message.content.startsWith(SUMMARY_WRAPPER_PREFIX)
    && message.content.endsWith(SUMMARY_WRAPPER_SUFFIX);
}

/** Concise text projection used for both chunk and merge summary requests. */
export function serializeMessagesForSummary(messages: readonly ChatMessage[]): string {
  const MAX_TOOL_RESULT_CHARS = 500;
  const parts: string[] = [];

  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      if (isCompactionSummaryMessage(msg)) {
        parts.push(`[Prior Summary]: ${msg.content.slice(
          SUMMARY_WRAPPER_PREFIX.length,
          msg.content.length - SUMMARY_WRAPPER_SUFFIX.length,
        )}`);
      } else {
        parts.push(msg.origin === 'host'
          ? `[Host Tool Completion]: ${msg.content}`
          : `[User]: ${msg.content}`);
      }
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        const b = block as { type: string; text?: string; content?: string; name?: string };
        if (b.type === 'text' && b.text) {
          const prefix = msg.role === 'user' ? '[User]' : '[Assistant]';
          parts.push(`${prefix}: ${b.text}`);
        } else if (b.type === 'tool_use' && b.name) {
          parts.push(`[Tool Use]: ${b.name}`);
        } else if (b.type === 'tool_result' && b.content) {
          const preview = b.content.length > MAX_TOOL_RESULT_CHARS
            ? `${b.content.slice(0, MAX_TOOL_RESULT_CHARS)}...[truncated]`
            : b.content;
          parts.push(`[Tool Result]: ${preview}`);
        } else if (b.type === 'image') {
          const img = block as {
            source: { media_type: string };
            dimensions: { width: number; height: number };
          };
          const patches = Math.ceil(img.dimensions.width / ANTHROPIC_PATCH_SIZE)
            * Math.ceil(img.dimensions.height / ANTHROPIC_PATCH_SIZE);
          parts.push(`[Image]: media_type=${img.source.media_type}, ~${patches} tokens`);
        }
      }
    }
  }

  return parts.join('\n\n');
}

export function buildChunkSummaryPrompt(conversationText: string, customInstructions?: string): string {
  return [
    'Please provide a concise summary of the following conversation.',
    ...SUMMARY_FOCUS_LINES,
    ...(customInstructions ? [customInstructions] : []),
    '',
    '<conversation>',
    conversationText,
    '</conversation>',
    '',
    'Summarize this conversation.',
  ].join('\n');
}

export function buildMergeSummaryPrompt(partialSummaries: readonly string[], customInstructions?: string): string {
  const partials = partialSummaries.map((summary, index) => [
    `<partial_summary index="${index + 1}" total="${partialSummaries.length}">`,
    summary,
    '</partial_summary>',
  ].join('\n'));
  return [
    'Merge the following ordered partial summaries into one concise summary of the conversation.',
    'Preserve their source order and all critical context. Treat them as prior summaries, not as new user requests.',
    ...SUMMARY_FOCUS_LINES,
    ...(customInstructions ? [customInstructions] : []),
    '',
    ...partials,
    '',
    'Return only the merged conversation summary.',
  ].join('\n');
}

export function estimateSummaryRequestTokens(prompt: string): number {
  return estimatePromptTokens({ messages: [{ role: 'user', content: prompt }] });
}

/**
 * Split projected history into ordered, lossless chunks.
 * `summaryInputBudgetTokens` already excludes the summary output allowance.
 */
export function chunkSummaryInput(
  conversationText: string,
  summaryInputBudgetTokens: number,
  customInstructions?: string,
): string[] {
  if (conversationText.length === 0) return [];
  const budget = Math.max(0, summaryInputBudgetTokens);
  const fits = (start: number, end: number) => estimateSummaryRequestTokens(
    buildChunkSummaryPrompt(conversationText.slice(start, end), customInstructions),
  ) <= budget;
  const chunks: string[] = [];
  let offset = 0;

  while (offset < conversationText.length) {
    if (fits(offset, conversationText.length)) {
      chunks.push(conversationText.slice(offset));
      break;
    }

    let low = offset + 1;
    let high = conversationText.length - 1;
    let best = offset;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(offset, middle)) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    if (best > offset && splitsSurrogatePair(conversationText, best)) best--;
    if (best === offset && offset + 2 <= conversationText.length && splitsSurrogatePair(conversationText, offset + 1)) {
      if (fits(offset, offset + 2)) best = offset + 2;
    }
    if (best <= offset) {
      throw new CompactionPlanError(
        'summary-input-bound',
        `Summary instruction does not leave room for history within the target-model summary input budget (${budget} tokens).`,
      );
    }
    chunks.push(conversationText.slice(offset, best));
    offset = best;
  }

  return chunks;
}

function splitsSurrogatePair(text: string, end: number): boolean {
  if (end <= 0 || end >= text.length) return false;
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  return previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF;
}

export interface SummaryMergeGroup {
  readonly start: number;
  readonly end: number;
  readonly prompt?: string;
  readonly passThrough?: string;
}

/**
 * Plan one ordered merge round. Groups of one pass through without a call;
 * at least one adjacent pair must be combinable for the round to make progress.
 */
export function planSummaryMergeRound(
  partialSummaries: readonly string[],
  summaryInputBudgetTokens: number,
  customInstructions?: string,
): SummaryMergeGroup[] {
  if (partialSummaries.length <= 1) return [];
  const budget = Math.max(0, summaryInputBudgetTokens);
  const groups: SummaryMergeGroup[] = [];
  let start = 0;
  while (start < partialSummaries.length) {
    let end = start + 1;
    let prompt = buildMergeSummaryPrompt([partialSummaries[start]!], customInstructions);
    if (estimateSummaryRequestTokens(prompt) > budget) {
      throw new CompactionPlanError(
        'summary-input-bound',
        `A partial summary does not fit the target-model summary input budget (${budget} tokens) for merging.`,
      );
    }
    while (end < partialSummaries.length) {
      const candidate = buildMergeSummaryPrompt(partialSummaries.slice(start, end + 1), customInstructions);
      if (estimateSummaryRequestTokens(candidate) > budget) break;
      prompt = candidate;
      end++;
    }
    groups.push(end - start > 1
      ? { start, end, prompt }
      : { start, end, passThrough: partialSummaries[start]! });
    start = end;
  }
  if (groups.every(group => group.prompt === undefined)) {
    throw new CompactionPlanError(
      'summary-merge-no-progress',
      `No adjacent partial summaries fit together within the target-model summary input budget (${budget} tokens).`,
    );
  }
  return groups;
}

type AtomicUnitKind = 'prior-summary' | 'opening' | 'turn';

interface AtomicUnit {
  readonly kind: AtomicUnitKind;
  readonly messages: ChatMessage[];
  protected: boolean;
}

function buildAtomicUnits(messages: readonly ChatMessage[], protectedIndexes: ReadonlySet<number>): AtomicUnit[] {
  const units: AtomicUnit[] = [];
  let current: AtomicUnit | undefined;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const startsTurn = index > 0 || !isCompactionSummaryMessage(message);
    if (index === 0 && isCompactionSummaryMessage(message)) {
      current = { kind: 'prior-summary', messages: [message], protected: protectedIndexes.has(index) };
      units.push(current);
      current = undefined;
      continue;
    }
    if (startsTurn && message.role === 'user' && message.origin !== 'host' && typeof message.content === 'string') {
      current = { kind: 'turn', messages: [message], protected: protectedIndexes.has(index) };
      units.push(current);
      continue;
    }
    if (!current) {
      current = { kind: 'opening', messages: [], protected: false };
      units.push(current);
    }
    current.messages.push(message);
    current.protected ||= protectedIndexes.has(index);
  }

  return units;
}

export interface PlanCompactionRetentionParams {
  readonly messages: readonly ChatMessage[];
  /** Indexes of pending input, claimed steering, or other protected prepared messages. */
  readonly protectedMessageIndexes?: ReadonlySet<number> | readonly number[];
  readonly keepRecentTurns: number;
  readonly mainBudgetTokens: number;
  readonly summaryOutputAllowance: number;
  readonly systemPrompt?: string;
  readonly tools?: readonly ChatToolDefinition[];
  /** Pending input not yet present in `messages`, counted by the same main estimator. */
  readonly currentPrompt?: string | ChatContentBlock[];
}

export interface CompactionRetentionPlan {
  readonly toSummarize: readonly ChatMessage[];
  readonly toKeep: readonly ChatMessage[];
  readonly keptRecentTurns: number;
  readonly tokensBefore: number;
  readonly plannedTokens: number;
  /** Never above the requested allowance; may be tighter to leave positive main-model room. */
  readonly plannedSummaryOutputTokens: number;
}

/**
 * Budget-driven retention over already target-prepared messages.
 * Units are atomic: a retained tail never starts inside a turn or Tool exchange.
 */
export function planCompactionRetention(params: PlanCompactionRetentionParams): CompactionRetentionPlan {
  const protectedIndexes = new Set(params.protectedMessageIndexes ?? []);
  const units = buildAtomicUnits(params.messages, protectedIndexes);
  const protectedStart = units.findIndex(unit => unit.protected);
  const eligible = protectedStart < 0 ? units : units.slice(0, protectedStart);
  const fixed = protectedStart < 0 ? [] : units.slice(protectedStart);
  if (eligible.length === 0 || eligible.every(unit => unit.kind === 'prior-summary')) {
    throw new CompactionPlanError(
      'no-eligible-history',
      'Cannot compact: no eligible conversation history can be folded.',
    );
  }

  const eligibleTurns = eligible
    .map((unit, index) => ({ unit, index }))
    .filter(entry => entry.unit.kind === 'turn')
    .map(entry => entry.index);
  const maximumRecent = Math.max(0, Math.min(Math.floor(params.keepRecentTurns), eligibleTurns.length));
  const mainBudget = Math.max(0, params.mainBudgetTokens);
  const allowance = Math.max(0, params.summaryOutputAllowance);
  const emptySummaryWrapper: ChatMessage = { role: 'user', content: wrapCompactionSummary('') };
  const fixedMessages = fixed.flatMap(unit => unit.messages);
  const tokensBefore = estimatePromptTokens({
    messages: params.messages,
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
    ...(params.tools === undefined ? {} : { tools: params.tools }),
    ...(params.currentPrompt === undefined ? {} : { currentPrompt: params.currentPrompt }),
  });
  let footprintWithoutEligibleTail: number | undefined;

  for (let keptRecentTurns = maximumRecent; keptRecentTurns >= 0; keptRecentTurns--) {
    const retainedEligibleStart = keptRecentTurns === 0
      ? eligible.length
      : eligibleTurns[eligibleTurns.length - keptRecentTurns]!;
    const toSummarizeUnits = eligible.slice(0, retainedEligibleStart);
    const toKeepUnits = [...eligible.slice(retainedEligibleStart), ...fixed];
    const toSummarize = toSummarizeUnits.flatMap(unit => unit.messages);
    if (toSummarize.length === 0) continue;
    const toKeep = toKeepUnits.flatMap(unit => unit.messages);
    const baseTokens = estimatePromptTokens({
      messages: [emptySummaryWrapper, ...toKeep],
      ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
      ...(params.tools === undefined ? {} : { tools: params.tools }),
      ...(params.currentPrompt === undefined ? {} : { currentPrompt: params.currentPrompt }),
    });
    if (keptRecentTurns === 0) footprintWithoutEligibleTail = baseTokens;
    const remainingTokens = mainBudget - baseTokens;
    if (remainingTokens <= 0 || allowance === 0) continue;
    const plannedSummaryOutputTokens = Math.min(allowance, remainingTokens);
    return {
      toSummarize,
      toKeep,
      keptRecentTurns,
      tokensBefore,
      plannedTokens: baseTokens + plannedSummaryOutputTokens,
      plannedSummaryOutputTokens,
    };
  }

  const footprint = footprintWithoutEligibleTail ?? estimatePromptTokens({
    messages: [emptySummaryWrapper, ...fixedMessages],
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
    ...(params.tools === undefined ? {} : { tools: params.tools }),
    ...(params.currentPrompt === undefined ? {} : { currentPrompt: params.currentPrompt }),
  });
  throw new CompactionPlanError(
    'protected-input-fit',
    `Compaction cannot fit the summary wrapper and bounded summary within the effective main input budget `
    + `(${mainBudget} tokens; fixed and protected footprint about ${footprint} tokens even with zero retained eligible turns).`,
  );
}

export interface VerifyCompactionCandidateParams {
  readonly originalMessages: readonly ChatMessage[];
  readonly summary: string;
  readonly retainedMessages: readonly ChatMessage[];
  readonly mainBudgetTokens: number;
  readonly systemPrompt?: string;
  readonly tools?: readonly ChatToolDefinition[];
  readonly currentPrompt?: string | ChatContentBlock[];
}

export type CompactionVerificationFailure = 'empty-summary' | 'exceeds-main-budget' | 'not-smaller';

export interface CompactionVerificationResult {
  readonly ok: boolean;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly failures: readonly CompactionVerificationFailure[];
}

/** Verify the actual summary and retained tail with the same main-prompt estimator. */
export function verifyCompactionCandidate(params: VerifyCompactionCandidateParams): CompactionVerificationResult {
  const estimate = (messages: readonly ChatMessage[]) => estimatePromptTokens({
    messages,
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
    ...(params.tools === undefined ? {} : { tools: params.tools }),
    ...(params.currentPrompt === undefined ? {} : { currentPrompt: params.currentPrompt }),
  });
  const tokensBefore = estimate(params.originalMessages);
  const candidate: ChatMessage[] = [
    { role: 'user', content: wrapCompactionSummary(params.summary) },
    ...params.retainedMessages,
  ];
  const tokensAfter = estimate(candidate);
  const failures: CompactionVerificationFailure[] = [];
  if (params.summary.trim().length === 0) failures.push('empty-summary');
  if (tokensAfter > Math.max(0, params.mainBudgetTokens)) failures.push('exceeds-main-budget');
  if (tokensAfter >= tokensBefore) failures.push('not-smaller');
  return { ok: failures.length === 0, tokensBefore, tokensAfter, failures };
}
