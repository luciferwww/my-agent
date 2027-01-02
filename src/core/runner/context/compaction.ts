/**
 * Budget-aware Compaction (Layer 3).
 *
 * This is the single production algorithm for both a lowered caller cap and a
 * provider/model change. Inputs are already prepared for the resolved target
 * model; this module never branches on model identity or decides Thinking
 * compatibility. It plans a retained atomic tail against B_main, summarizes
 * only the eligible prefix within the target model's own B_summary, then
 * verifies the actual composed candidate against B_main before returning it.
 *
 * This module never writes Session history: AgentRunner owns the commit and
 * event/hook lifecycle, and must not commit a rejected or empty-boundary plan.
 */

import { randomUUID } from 'crypto';
import type {
  ChatContentBlock,
  ChatMessage,
  ChatToolDefinition,
  ModelInvocationPort,
} from '../../model-invocation/index.js';
import type { CompactionConfig } from '../compaction-config.js';
import type { CompactionRecord } from '../../session/types.js';
import {
  CompactionPlanError,
  planCompactionRetention,
  verifyCompactionCandidate,
  wrapCompactionSummary,
  type CompactionVerificationFailure,
  type CompactionVerificationResult,
} from './compaction-plan.js';
import {
  SummaryInvocationCounter,
  SummaryWorkError,
  summarizeMessagesWithinBudget,
} from './summary-work.js';

// ── 类型 ────────────────────────────────────────────────────

/** 压缩操作的结果，由 compactMessages() 返回 */
export interface CompactionResult {
  /**
   * 压缩后的 messages 数组。
   * 结构：[摘要消息（user role）, ...保留区的近期消息]
   * AgentRunner 在下次 runAttempt 时通过 loadHistory() 重新加载，
   * 此处的 messages 不直接写入 session，而是用 record 持久化。
   */
  messages: ChatMessage[];
  /** 压缩统计数据，用于事件上报和 CompactionRecord 写入 */
  stats: {
    tokensBefore: number;
    tokensAfter: number;
    /** 被摘要替代的消息条数（压缩区消息数） */
    droppedMessages: number;
    trigger: 'preemptive' | 'overflow' | 'manual';
  };
  /**
   * 用于持久化到 JSONL 的压缩记录。
   * 保留边界由调用方（AgentRunner）按 Session 消息 ID 填入，
   * 因为 compaction.ts 不感知消息 ID，只处理内容。
   */
  record: Omit<CompactionRecord, 'parentId' | 'boundary'>;
}

/** Capacities and accounting supplied by Runner for one target-model Compaction attempt. */
export interface CompactionBudgetContext {
  /** B_main: the actual next-main-request bound, including caller cap and composed prompt. */
  readonly mainBudgetTokens: number;
  /** B_summary: target-model prepared-input capacity, independent of the caller's main cap. */
  readonly summaryInputBudgetTokens: number;
  /** Explicit cap requested on every summary call, already bounded by model capability. */
  readonly summaryOutputTokenLimit: number;
  /** Shared across all Compaction attempts of this Root Turn; failed calls count. */
  readonly invocations: SummaryInvocationCounter;
  readonly signal?: AbortSignal;
  readonly systemPrompt?: string;
  readonly tools?: readonly ChatToolDefinition[];
  /** Pending input not yet persisted in `messages`; counted by main verification, never summarized. */
  readonly currentPrompt?: string | ChatContentBlock[];
  /** Prepared messages that must never move into the summarized prefix. */
  readonly protectedMessageIndexes?: readonly number[];
}

/** Candidate failed actual-prompt verification even after every permitted fold made progress. */
export class CompactionVerificationError extends Error {
  constructor(
    readonly tokensBefore: number,
    readonly tokensAfter: number,
    readonly mainBudgetTokens: number,
    readonly failures: readonly CompactionVerificationFailure[],
    readonly retainedRecentTurns: number,
  ) {
    super(
      `Compaction verification failed (${failures.join(', ')}): `
      + `composed candidate is ${tokensAfter} tokens against a ${mainBudgetTokens}-token main budget `
      + `(before ${tokensBefore}, retained recent turns ${retainedRecentTurns}).`,
    );
    this.name = 'CompactionVerificationError';
  }
}

// ── Legacy summary fallback ─────────────────────────────────

/**
 * Legacy placeholder for request-level summary failures only (provider error,
 * empty/truncated output, unresolved size overflow). New planning, budget and
 * verification failures deliberately bypass this fallback and propagate.
 */
function buildFallbackSummary(messageCount: number): string {
  return (
    `[Conversation summary unavailable. ` +
    `Prior conversation contained ${messageCount} messages. ` +
    `Recent context preserved below.]`
  );
}

// ── Budgeted compaction ─────────────────────────────────────

/**
 * Inputs for one Compaction attempt. The caller owns per-Root-Turn accounting
 * and supplies the same shared invocation counter to every attempt.
 */
export interface CompactMessagesParams {
  sessionId?: string;
  messages: ChatMessage[];
  config: CompactionConfig;
  llmClient: ModelInvocationPort;
  model: string;
  trigger: 'preemptive' | 'overflow' | 'manual';
  budget: CompactionBudgetContext;
  /** Called once after pre-call planning succeeds and before the first summary call. */
  onPlanReady?: () => void;
}

/**
 * Single budget-driven entry point used by Runner and unit tests.
 * Planning runs before any model call or start notification; the actual model
 * output is verified before a result is returned for possible commit.
 */
export async function compactMessages(params: CompactMessagesParams): Promise<CompactionResult> {
  const { messages, config, llmClient, model, trigger, budget } = params;
  const verify = (summary: string, retained: readonly ChatMessage[]) => verifyCompactionCandidate({
    originalMessages: messages,
    summary,
    retainedMessages: retained,
    mainBudgetTokens: budget.mainBudgetTokens,
    ...(budget.systemPrompt === undefined ? {} : { systemPrompt: budget.systemPrompt }),
    ...(budget.tools === undefined ? {} : { tools: budget.tools }),
    ...(budget.currentPrompt === undefined ? {} : { currentPrompt: budget.currentPrompt }),
  });

  let plan = planCompactionRetention({
    messages,
    keepRecentTurns: config.keepRecentTurns,
    mainBudgetTokens: budget.mainBudgetTokens,
    summaryOutputAllowance: budget.summaryOutputTokenLimit,
    ...(budget.protectedMessageIndexes === undefined
      ? {}
      : { protectedMessageIndexes: budget.protectedMessageIndexes }),
    ...(budget.systemPrompt === undefined ? {} : { systemPrompt: budget.systemPrompt }),
    ...(budget.tools === undefined ? {} : { tools: budget.tools }),
    ...(budget.currentPrompt === undefined ? {} : { currentPrompt: budget.currentPrompt }),
  });
  // planning rejected the attempt before this point must not emit a start event.
  params.onPlanReady?.();

  const requestSummary = async (
    input: readonly ChatMessage[],
    outputLimit: number,
    instructions = config.customInstructions,
  ): Promise<string> => {
    try {
      // Planning already separated B_main from B_summary. Here the only output
      // bound is the explicit per-call request (possibly tightened by B_main).
      const result = await summarizeMessagesWithinBudget({
        messages: input,
        llmClient,
        model,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        ...(budget.signal === undefined ? {} : { signal: budget.signal }),
        summaryInputBudgetTokens: budget.summaryInputBudgetTokens,
        summaryOutputTokenLimit: outputLimit,
        ...(instructions === undefined ? {} : { customInstructions: instructions }),
        invocations: budget.invocations,
      });
      return result.summary;
    } catch (error) {
      if (isAbort(error, budget.signal) || !isLegacyFallbackFailure(error)) throw error;
      // Keep the documented legacy placeholder behavior. Planning failures,
      // shared invocation exhaustion and Abort bypass this catch and propagate.
      return buildFallbackSummary(input.length);
    }
  };

  let summaryPromise: Promise<string> | undefined;
  let requestedOutputLimit = 0;
  let summary: string;
  let droppedMessages = plan.toSummarize.length;
  let verification: ReturnType<typeof verify>;
  const failVerification = () => new CompactionVerificationError(
    verification.tokensBefore,
    verification.tokensAfter,
    budget.mainBudgetTokens,
    verification.failures,
    plan.keptRecentTurns,
  );

  while (true) {
    if (!summaryPromise) {
      // Never ask for more completion tokens than this plan reserved in B_main.
      requestedOutputLimit = Math.max(1, Math.min(budget.summaryOutputTokenLimit, plan.plannedSummaryOutputTokens));
      summaryPromise = requestSummary(plan.toSummarize, requestedOutputLimit);
    }
    summary = await summaryPromise;
    verification = verify(summary, plan.toKeep);
    if (verification.ok) break;

    // Prefer removing eligible tail first. Both plans share the original prefix;
    // the suffix is exactly the complete turns that just became foldable.
    if (plan.keptRecentTurns > 0) {
      const folded = planCompactionRetention({
        messages,
        keepRecentTurns: plan.keptRecentTurns - 1,
        mainBudgetTokens: budget.mainBudgetTokens,
        summaryOutputAllowance: budget.summaryOutputTokenLimit,
        ...(budget.protectedMessageIndexes === undefined
          ? {}
          : { protectedMessageIndexes: budget.protectedMessageIndexes }),
        ...(budget.systemPrompt === undefined ? {} : { systemPrompt: budget.systemPrompt }),
        ...(budget.tools === undefined ? {} : { tools: budget.tools }),
        ...(budget.currentPrompt === undefined ? {} : { currentPrompt: budget.currentPrompt }),
      });
      if (folded.keptRecentTurns < plan.keptRecentTurns && folded.toSummarize.length > plan.toSummarize.length) {
        const newlyFoldedTail = folded.toSummarize.slice(plan.toSummarize.length);
        plan = folded;
        droppedMessages = plan.toSummarize.length;
        requestedOutputLimit = Math.max(
          1,
          Math.min(budget.summaryOutputTokenLimit, plan.plannedSummaryOutputTokens),
        );
        // Fold the prior summary with only the newly exposed tail so earlier
        // model work is reused instead of regenerating the original prefix.
        summaryPromise = requestSummary(
          [{ role: 'user', content: wrapCompactionSummary(summary) }, ...newlyFoldedTail],
          requestedOutputLimit,
        );
        continue;
      }
    }

    // No fold made progress. Ask only for a tighter rewrite of the summary we
    // already have; each retry must lower the explicit output bound, so a
    // rejected candidate can never be resubmitted unchanged.
    const nextOutputLimit = tighterSummaryOutputLimit(requestedOutputLimit, verification, budget.mainBudgetTokens);
    if (nextOutputLimit === undefined) throw failVerification();
    requestedOutputLimit = nextOutputLimit;
    const rewriteInstructions = [
      ...(config.customInstructions ? [config.customInstructions] : []),
      'Rewrite the prior summary into a shorter, tighter final summary. Preserve key decisions, findings, current task state and critical context. Do not add new facts. Return only the rewritten summary.',
    ].join('\n');
    summaryPromise = requestSummary(
      [{ role: 'user', content: wrapCompactionSummary(summary) }],
      requestedOutputLimit,
      rewriteInstructions,
    );
  }

  const summaryMessage: ChatMessage = { role: 'user', content: wrapCompactionSummary(summary) };
  const compactedMessages = [summaryMessage, ...plan.toKeep];
  const stats = {
    tokensBefore: verification.tokensBefore,
    tokensAfter: verification.tokensAfter,
    droppedMessages,
    trigger,
  };
  return {
    messages: compactedMessages,
    stats,
    record: {
      type: 'compaction',
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      summary,
      ...stats,
      trigger,
    },
  };
}

/**
 * A rewrite is useful only if its explicit bound gets strictly smaller.
 * Derive the reduction from the observed rejection, and never ask for less
 * than one completion token; at that point no tighter request remains.
 */
function tighterSummaryOutputLimit(
  previousOutputTokenLimit: number,
  verification: CompactionVerificationResult,
  mainBudgetTokens: number,
): number | undefined {
  if (previousOutputTokenLimit <= 1 || verification.failures.includes('empty-summary')) return undefined;
  let reduction = 1;
  if (verification.failures.includes('exceeds-main-budget')) {
    reduction = Math.max(reduction, verification.tokensAfter - Math.max(0, mainBudgetTokens));
  }
  if (verification.failures.includes('not-smaller')) {
    reduction = Math.max(reduction, verification.tokensAfter - verification.tokensBefore + 1);
  }
  return Math.max(1, previousOutputTokenLimit - reduction);
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

/** Only request-level legacy failures may use the placeholder; new policy failures may not. */
function isLegacyFallbackFailure(error: unknown): boolean {
  if (error instanceof CompactionPlanError) return false;
  if (error instanceof SummaryWorkError) {
    return !['invocation-limit', 'invalid-summary-budget'].includes(error.code);
  }
  return true;
}
