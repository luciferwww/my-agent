import { randomUUID } from 'crypto';
import type {
  AssistantInvocation,
  ChatMessage,
  ChatContentBlock,
  ThinkingCompletion,
  TokenUsage,
} from '../model-invocation/index.js';
import {
  ModelStreamCollector,
  projectContentForPresentation,
  findModelInvocationError,
} from '../model-invocation/index.js';
import { AgentExecutionFailure } from './errors.js';
import { prepareModelImage } from '../media/model-image.js';
import type { ResolvedModel } from '../model-resolution/index.js';
import type { SessionManager } from '../session/SessionManager.js';
import type {
  CompactionBoundary,
  ContentBlock,
  ImageFileReference,
  MessageRecord,
  ToolExecutionAcceptedRecord,
} from '../session/types.js';
import type {
  AgentRunnerConfig,
  RunParams,
  RunResult,
  AgentEvent,
  SessionInput,
  SteeringMessage,
  ToolResult,
  TurnContext,
} from './types.js';
import type {
  CanonicalToolResult,
  ToolCall,
  ToolDefinition,
  ToolResultOutcome,
} from '../tools/types.js';
import type { ResolvedTool } from '../registry/index.js';
import type { HostTaskCompletion } from '../tools/execution.js';
import { ToolAuthorizationError } from '../tools/operation-authorization.js';
import { validateModelToolEnvelope } from '../tools/model-tool-input.js';
import { formatInvalidToolInputGuidance } from '../tools/tool-call-guidance.js';
import { TOOL_CTL_NAME, parseToolControlOperation } from '../tools/tool-control.js';
import { renderTurnAborted } from '../model-invocation/index.js';
import {
  DEFAULT_COMPACTION_CONFIG,
  type CompactionConfig,
} from './compaction-config.js';
import { HostCompletionDelivery } from './host-completion.js';
import { runBeforeToolCall, runAfterToolCall, runBeforeCompaction, runAfterCompaction } from './hooks/index.js';
import { pruneToolResults, pruneToolResultsAggregate } from './context/tool-result-pruning.js';
import {
  capturePromptSnapshot,
  checkContextBudget,
  type PromptUsageAnchor,
} from './context/context-budget.js';
import {
  resolveInputTokenBudget,
  resolveSummaryInputTokenBudget,
  resolveSummaryOutputTokenLimit,
} from './context/input-budget.js';
import {
  assertModelImageBudget,
  modelImageEncodedBytes,
  MODEL_REQUEST_MAX_ENCODED_BYTES,
  MODEL_REQUEST_MAX_IMAGES,
  type ModelImageBlock,
} from './context/model-image-budget.js';
import { estimatePromptTokens } from './context/token-estimation.js';
import { filterIncompatibleThinking } from './context/filter-incompatible-thinking.js';
import { ContextOverflowError } from './errors.js';
import { compactMessages, type CompactionBudgetContext } from './context/compaction.js';
import { SummaryInvocationCounter } from './context/summary-work.js';
import { Logger } from '../../platform/logger/index.js';
import {
  DefaultAsyncToolExecutionFramework,
  SessionExecutions,
  ToolExecutionUnavailableError,
  processToolExecutionRuntimeState,
  type AsyncToolExecutionFramework,
  type ToolExecutionRuntimeState,
  type TurnExecutionEvent,
} from './async-tools/index.js';

const logger = Logger.get('AgentRunner');

function supportsModelReadImage(params: RunParams): boolean {
  const { facts } = params.resolvedModel;
  return facts.toolResultImages === true
    && (facts.mediaKinds?.includes('image') ?? true);
}

function businessInputForObserver(input: ToolCall['input']): Record<string, unknown> {
  if (input.state !== 'ready') return {};
  const businessInput = input.value.input;
  return businessInput !== null && typeof businessInput === 'object' && !Array.isArray(businessInput)
    ? { ...businessInput }
    : {};
}

function combineTurnFailures(label: string, first: unknown, second: unknown): AggregateError {
  const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
  return new AggregateError([first, second], `${label}: ${describe(first)}; ${describe(second)}`);
}

interface InternalRunResult extends Omit<RunResult, 'content'> {
  content: ChatContentBlock[];
}

/**
 * Maximum outer compaction retries. Each ContextOverflowError triggers one
 * compactHistory call and retry before the error is returned to the caller.
 */
const MAX_COMPACTION_RETRIES = 3;
const DEFAULT_YIELD_AFTER_MS = 300_000;

/** Provenance for target-prepared history, used to keep pending/Host inputs out of summaries. */
interface LoadedMessageOrigin {
  readonly kind: 'summary' | 'host' | 'record' | 'tool-pair';
  readonly recordId?: string;
  readonly turnId?: string;
  readonly role?: string;
}

/**
 * Continuation threshold, checked only before another Model call at a settled
 * Framework boundary.
 */
const INNER_LOOP_OVERFLOW_THRESHOLD = 0.9;
type ModelImageReference = ImageFileReference;

interface ImmediateToolAdmission {
  readonly kind: 'immediate';
  readonly toolUse: ToolCall;
  readonly result: CanonicalToolResult;
  readonly effectiveInput: Record<string, unknown>;
  readonly implementationStarted: false;
}

interface PreparedToolAdmission {
  readonly kind: 'prepared';
  readonly toolUse: ToolCall & {
    readonly input: { readonly state: 'ready'; readonly value: Readonly<Record<string, unknown>> };
  };
  readonly resolvedTool: ResolvedTool;
  readonly effectiveInput: Record<string, unknown>;
  readonly yieldAfterMs?: number;
}

interface AcceptedToolAdmission {
  readonly kind: 'accepted';
  readonly toolUse: ToolCall;
  readonly executionId: string;
  readonly effectiveInput: Record<string, unknown>;
}

type ToolAdmission = ImmediateToolAdmission | AcceptedToolAdmission;

interface CompletedToolCall {
  readonly toolUse: ToolCall;
  readonly result: CanonicalToolResult;
  readonly effectiveInput: Record<string, unknown>;
  readonly implementationStarted: boolean;
  readonly durationMs?: number;
}

function isEmptyAbortedAssistant(record: MessageRecord): boolean {
  if (
    record.message.role !== 'assistant'
    || record.message.abortMeta?.partial !== true
  ) {
    return false;
  }
  return record.message.content.length === 0;
}

/**
 * Agent execution engine for one complete conversation loop.
 *
 * run() owns the outer compaction retry loop; runAttempt() performs one attempt.
 *
 * Context management layers:
 *   Layer 1   - pruneToolResults: in-memory per-result pruning
 *   Layer 1.5 - pruneToolResultsAggregate: aggregate pruning for its dedicated route
 *   Layer 2   - checkContextBudget: fits / truncate_tool_results_only / compact routing
 *   Layer 3   - compactHistory: persisted LLM summarization followed by retry
 *
 * Every overflow path becomes ContextOverflowError and enters the outer retry:
 * preflight routing, the inner-loop threshold, or an LLM API overflow.
 */
export class AgentRunner {
  private sessionManager: SessionManager;
  private readonly toolExecutionRuntimeState: ToolExecutionRuntimeState;
  private readonly sessionExecutions: SessionExecutions;
  private readonly hostCompletionDelivery: HostCompletionDelivery;
  private onEvent?: (event: AgentEvent) => void;

  constructor(config: AgentRunnerConfig) {
    this.sessionManager = config.sessionManager;
    this.toolExecutionRuntimeState = config.toolExecutionRuntimeState
      ?? processToolExecutionRuntimeState;
    this.sessionExecutions = config.sessionExecutions ?? new SessionExecutions();
    this.hostCompletionDelivery = new HostCompletionDelivery(
      this.sessionManager,
      this.sessionExecutions,
    );
    this.onEvent = config.onEvent;
  }

  /**
   * Remove an orphan trailing user message from the active Session branch.
   *
   * Called at runAttempt and compactHistory entry. It moves the in-memory leaf
   * to the trailing user's parent so later history loads and appends omit the
   * orphan. JSONL remains unchanged for audit.
   *
   * A trailing toolResult is only logged because repairing an interrupted tool
   * call requires richer semantic recovery.
   */
  private sanitizeSessionTail(
    turnCtx: TurnContext,
    pendingSteering?: ReadonlyMap<string, ChatMessage>,
  ): void {
    const { sessionId: sessionKey } = turnCtx;
    const records = this.sessionManager.getMessages(sessionKey);
    if (records.length === 0) return;

    const last = records[records.length - 1]!;
    if (pendingSteering?.has(last.id)) return;
    if (last.message.role !== 'user') {
      if (last.message.role === 'toolResult') {
        logger.warn('[sanitizeSessionTail] session tail is toolResult (interrupted mid-tool-call); skipping cleanup', {
          sessionKey,
          entryId: last.id,
        });
      }
      return;
    }

    // A trailing user's parent is always a known Transcript entry, including
    // the Session root for the first message.
    const parentId = last.parentId;
    if (!parentId) {
      logger.warn('[sanitizeSessionTail] trailing user has no parentId; skipping', {
        sessionKey,
        entryId: last.id,
      });
      return;
    }

    this.sessionManager.branch(sessionKey, parentId);
    this.emit(turnCtx, {
      type: 'session_tail_sanitized',
      discardedEntryId: last.id,
      discardedRole: 'user',
    });
  }

  /**
   * Repair tool_use blocks without matching tool_result blocks at the Session tail.
   *
   * Runs beside sanitizeSessionTail at runAttempt entry to repair persisted
   * damage from the previous Turn. See core-abort-spec.md section 7.3.
   *
   * Covers user aborts, process termination, power loss, unhandled exceptions,
   * and unknown failures. Detection uses persisted getMessages state.
   *
   * abortMeta.partial selects the aborted source; all other causes are recovered.
   *
   * Persistence failures are logged, not thrown, so the next runAttempt retries.
   * If repair remains impossible, the Provider error stays visible to the caller.
   */
  private async repairOrphanToolUses(turnCtx: TurnContext): Promise<void> {
    const { sessionId: sessionKey } = turnCtx;
    try {
      const records = this.sessionManager.getMessages(sessionKey);
      if (records.length === 0) return;

      const lastRecord = records[records.length - 1]!;
      const last = lastRecord.message;
      let orphanIds: string[] = [];
      let orphanToolNames = new Map<string, string>();
      let hint: MessageRecord['message']['abortMeta'] | undefined;
      let repairedTurnId = lastRecord.turnId;
      let sourceAssistant: MessageRecord | undefined;

      // Case A: every tool_use in a trailing assistant message is orphaned.
      if (last.role === 'assistant' && Array.isArray(last.content)) {
        const toolUses = last.content
          .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
        orphanIds = toolUses.map((block) => block.id);
        orphanToolNames = new Map(toolUses.map((block) => [block.id, block.name]));
        hint = last.abortMeta;
        sourceAssistant = lastRecord;
      }
      // Case B: a trailing toolResult covers only part of the preceding tool_use set.
      // Persisted results are excluded naturally, including the R6' abort path.
      else if (last.role === 'toolResult' && Array.isArray(last.content) && records.length >= 2) {
        const prevRecord = records[records.length - 2]!;
        const prev = prevRecord.message;
        if (prev.role === 'assistant' && Array.isArray(prev.content)) {
          repairedTurnId = prevRecord.turnId;
          const useIds = new Set(
            prev.content
              .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
              .map((b) => b.id),
          );
          orphanToolNames = new Map(
            prev.content
              .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
              .map((b) => [b.id, b.name]),
          );
          const resultIds = new Set(
            last.content
              .filter((b): b is Extract<ContentBlock, { type: 'tool_result' }> => b.type === 'tool_result')
              .map((b) => b.tool_use_id),
          );
          orphanIds = [...useIds].filter((id) => !resultIds.has(id));
          hint = prev.abortMeta;
          sourceAssistant = prevRecord;
        }
      }

      if (orphanIds.length === 0) return;
      const acceptedCallIds = new Set(
        this.sessionManager.getAsyncToolRecords(sessionKey)
          .filter((record) => (
            record.type === 'tool_execution_accepted'
            && record.turnId === repairedTurnId
          ))
          .map((record) => record.type === 'tool_execution_accepted' ? record.callId : ''),
      );
      orphanIds = orphanIds.filter((id) => !acceptedCallIds.has(id));
      if (orphanIds.length === 0) return;

      if (sourceAssistant?.turnStopReason === 'max_llm_calls') {
        await this.sessionManager.appendMessage(sessionKey, {
          turnId: repairedTurnId,
          role: 'toolResult',
          content: orphanIds.map((id) => ({
            type: 'tool_result',
            tool_use_id: id,
            content: this.maxLlmCallsUnavailableContent(orphanToolNames.get(id) ?? 'unknown'),
            status: 'error',
          })),
        });
        return;
      }

      // Keep synthetic content neutral. source is audit metadata and does not
      // alter user-visible content. See core-abort-spec.md section 7.3.
      const source: 'abort' | 'recovered' = hint?.partial === true ? 'abort' : 'recovered';
      const content = '[tool call interrupted; session recovered]';
      const blocks: ContentBlock[] = orphanIds.map((id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content,
        status: 'error',
      }));

      await this.sessionManager.appendMessage(sessionKey, {
        turnId: repairedTurnId,
        role: 'toolResult',
        content: blocks,
      });
      this.emit(turnCtx, {
        type: 'orphan_tool_results_repaired',
        count: orphanIds.length,
        source,
      });
    } catch (err) {
      logger.warn('[repairOrphanToolUses] repair failed; leaving session as-is', {
        sessionKey,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Abort helpers (core-abort-spec.md section 7.1) ─────────

  /**
   * Shared name/code predicate used by callLLMStream, runAttempt, and
   * logIfSwallowedByAbortFallback.
   *
   * DOMException and native fetch use AbortError. Anthropic SDK v0.82 wraps
   * upstream aborts in a plain Error with message "Request was aborted.", so
   * the exact message remains a compatibility fallback.
   */
  private isAbortByName(err: Error): boolean {
    return (
      err.name === 'AbortError'
      || err.name === 'APIUserAbortError'
      || (err as { code?: string }).code === 'ABORT_ERR'
      || err.message === 'Request was aborted.'
    );
  }

  /**
   * Decide whether a caught value follows graceful abort handling or is thrown.
   *
   * SDK or wrapper changes may lose err.name, so an aborted associated signal
   * is also treated as abort. Callers should pass the signal when available.
   *
   * This fallback is intentionally coarse: once the signal is aborted, even an
   * unrelated error follows the abort path. The section 4 "never throws"
   * contract takes priority over preserving the exact error type.
   *
   * Callers must warn through logIfSwallowedByAbortFallback when this fallback
   * catches a non-abort error, preserving diagnostic visibility.
   */
  private isAbortError(err: unknown, signal?: AbortSignal): boolean {
    if (!(err instanceof Error)) return false;
    if (this.isAbortByName(err)) return true;
    if (signal?.aborted) return true;
    return false;
  }

  /**
  * Warn when isAbortError succeeds only through the signal fallback rather
  * than an abort-specific name or code.
   */
  private logIfSwallowedByAbortFallback(err: unknown, sessionKey: string): void {
    if (err instanceof Error && !this.isAbortByName(err)) {
      logger.warn('non-abort error swallowed by abort fallback', {
        sessionKey,
        errName: err.name,
        errMessage: err.message,
      });
    }
  }

  /**
   * Build an aborted result without compacted; run() adds that outer-loop flag.
   *
   * Empty lastContent means no LLM call started; otherwise it carries the final
   * assistant content observed before cancellation.
   *
   * accumulated preserves billed usage and completed tool rounds before abort.
   * The pre-run fast path can omit it because no LLM call occurred.
   */
  private buildAbortedResult(
    lastContent: ChatContentBlock[],
    accumulated?: { usage: TokenUsage; toolRounds: number },
  ): Omit<InternalRunResult, 'compacted'> {
    return {
      text: this.extractText(lastContent),
      content: lastContent,
      stopReason: 'aborted',
      usage: accumulated?.usage ?? { inputTokens: 0, outputTokens: 0 },
      toolRounds: accumulated?.toolRounds ?? 0,
    };
  }

  // ── Public entry point ────────────────────────────────────

  async run(input: RunParams): Promise<RunResult> {
    if ((input.message === undefined) === (input.hostCompletion === undefined)) {
      throw new TypeError('A Turn requires exactly one user or Host-origin input.');
    }
    if (input.hostCompletion && (input.userPrompt !== undefined || input.originMessageId !== undefined)) {
      throw new TypeError('A Host-origin Turn cannot carry an initial user prompt or message ID.');
    }
    const params = input.hostCompletion
      ? input
      : { ...input, originMessageId: input.originMessageId ?? randomUUID() };
    const compaction = params.compaction ?? DEFAULT_COMPACTION_CONFIG;
    const modelInputBudgetTokens = resolveInputTokenBudget(
      params.resolvedModel.facts,
      compaction.reserveTokens,
      params.resolvedModel.invocationDefaults.outputTokenLimit,
    );
    const inputBudgetTokens = params.inputTokenLimit === undefined
      ? modelInputBudgetTokens
      : Math.min(modelInputBudgetTokens, params.inputTokenLimit);
    // B_summary and the invocation counter are Root-Turn scoped. Lowering the
    // caller's main cap must not shrink how much history the model can read.
    const summaryOutputTokenLimit = resolveSummaryOutputTokenLimit(
      params.resolvedModel.facts,
      params.resolvedModel.invocationDefaults.outputTokenLimit,
    );
    const summaryInputBudgetTokens = resolveSummaryInputTokenBudget(
      params.resolvedModel.facts,
      compaction.reserveTokens,
      params.resolvedModel.invocationDefaults.outputTokenLimit,
    );
    const summaryInvocations = new SummaryInvocationCounter();

    // Explicit event context prevents nested or concurrent runs from mixing tags.
    const turnCtx: TurnContext = {
      sessionId: params.sessionId,
      turnId: params.turnId,
      requestId: params.requestId ?? params.turnId,
    };

    this.emit(turnCtx, {
      type: 'run_start',
      ...(params.originMessageId === undefined ? {} : { originMessageId: params.originMessageId }),
    });

    // Fast-path an already-aborted signal without making an LLM call. run_start
    // has already fired, so emit run_end to preserve event pairing.
    if (params.signal?.aborted) {
      await this.persistTurnAbort(params);
      const finalResult = this.toPublicRunResult(this.buildAbortedResult([]), false);
      this.emit(turnCtx, { type: 'run_end', result: finalResult });
      return finalResult;
    }

    // Each attempt persists after preflight; retries reuse the input identity
    // while sanitation excludes the earlier attempt from the active branch.

    let compactionAttempts = 0;
    let compacted = false;

    // Keep model-only views of claimed, persisted inputs until a Model call accepts them.
    const pendingSteering = new Map<string, ChatMessage>();
    // Outer retry loop compacts the Session after ContextOverflowError.
    while (true) {
      try {
        const result = await this.runAttempt(turnCtx, params, inputBudgetTokens, compaction, pendingSteering);
        if (result.stopReason === 'aborted') await this.persistTurnAbort(params);
        const finalResult = this.withReviewerUsage(this.toPublicRunResult(result, compacted), params);
        this.emit(turnCtx, { type: 'run_end', result: finalResult });
        return finalResult;
      } catch (err) {
        // Defensive implementation of the section 4 "abort never throws" rule.
        // This catches cancellation concurrent with overflow and compaction.
        if (this.isAbortError(err, params.signal)) {
          this.logIfSwallowedByAbortFallback(err, params.sessionId);
          await this.persistTurnAbort(params);
          const finalResult = this.withReviewerUsage(this.toPublicRunResult(this.buildAbortedResult([]), compacted), params);
          this.emit(turnCtx, { type: 'run_end', result: finalResult });
          return finalResult;
        }

        if (err instanceof ContextOverflowError && compactionAttempts < MAX_COMPACTION_RETRIES) {
          logger.info('compaction retry triggered', {
            sessionKey: params.sessionId,
            turnId: params.turnId,
            trigger: err.trigger,
            attempt: compactionAttempts + 1,
            maxAttempts: MAX_COMPACTION_RETRIES,
            reason: err.message,
          });
          // Persist an LLM summary, then retry against the reloaded compacted history.
          try {
            await this.compactHistory(turnCtx, params, compaction, err.trigger, pendingSteering, {
              mainBudgetTokens: inputBudgetTokens,
              summaryInputBudgetTokens,
              summaryOutputTokenLimit,
              invocations: summaryInvocations,
            });
          } catch (compactErr) {
            // An abort during compaction returns cleanly under the section 4 contract.
            if (this.isAbortError(compactErr, params.signal)) {
              this.logIfSwallowedByAbortFallback(compactErr, params.sessionId);
              await this.persistTurnAbort(params);
              const finalResult = this.withReviewerUsage(this.toPublicRunResult(this.buildAbortedResult([]), compacted), params);
              this.emit(turnCtx, { type: 'run_end', result: finalResult });
              return finalResult;
            }
            // Throwing from inside this catch bypasses the normal outer error
            // path, so a propagated Compaction failure must emit it here first.
            const compactionError = compactErr instanceof Error ? compactErr : new Error(String(compactErr));
            this.emit(turnCtx, { type: 'error', error: compactionError });
            throw compactionError;
          }
          compacted = true;
          compactionAttempts++;
          continue;
        }

        // Propagate non-overflow failures and exhausted overflow retries.
        const error = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ContextOverflowError) {
          logger.error('compaction retries exhausted', {
            sessionKey: params.sessionId,
            turnId: params.turnId,
            attempts: compactionAttempts,
            maxAttempts: MAX_COMPACTION_RETRIES,
            reason: err.message,
          });
        }
        const invocationError = findModelInvocationError(error);
        this.emit(turnCtx, {
          type: 'error',
          error,
          ...(invocationError?.category === 'model_not_found' ? { category: 'model_not_found' } : {}),
        });
        throw error;
      }
    }
  }

  // ── Single attempt ────────────────────────────────────────

  /**
   * Execute one complete conversation attempt without the outer retry loop.
   *
   * After compactHistory, a retry reloads summarized rather than full history.
   */
  private async runAttempt(
    turnCtx: TurnContext,
    params: RunParams,
    inputBudgetTokens: number,
    compaction: CompactionConfig,
    pendingSteering: Map<string, ChatMessage>,
  ): Promise<Omit<InternalRunResult, 'compacted'>> {
    const turnSignal = params.signal ?? new AbortController().signal;

    this.sanitizeSessionTail(turnCtx, pendingSteering);

    if (params.hostCompletion) {
      // Consumption owns retirement; a failed append stays recoverable from the transcript.
      await this.hostCompletionDelivery.consume(params.sessionId, params.hostCompletion);
    }
    await this.recoverPersistedToolLifecycle(params.sessionId);

    // Repair missing tool results from persisted state before loading history.
    await this.repairOrphanToolUses(turnCtx);

    const resumingSteering = pendingSteering.size > 0;
    const visibleTools = () => [...params.toolProjection.visibleDefinitions(params.toolPolicy)]
      .filter(tool => tool.name !== 'read_image' || supportsModelReadImage(params));
    const historyImages = (params.resolvedModel.facts.mediaKinds?.includes('image') ?? true)
      ? { currentTurnId: params.turnId, candidates: new Map<ChatContentBlock, ModelImageReference>() }
      : undefined;
    let messages = filterIncompatibleThinking(
      await this.loadHistory(
        params.sessionId,
        compaction,
        pendingSteering,
        resumingSteering ? params.turnId : undefined,
        historyImages,
        turnSignal,
      ),
      params.resolvedModel,
    );
    const currentPrompt = resumingSteering || params.message === undefined
      ? undefined
      : await this.projectRequiredImages(params.userPrompt ?? params.message, turnSignal);

    // Layer 1 prunes individual historical tool results, not the current message.
    if (compaction.enabled) {
      messages = pruneToolResults(messages, compaction, inputBudgetTokens, (info) => {
        this.emit(turnCtx, {
          type: 'tool_result_pruned',
          toolUseId: info.toolUseId ?? `index:${info.index}`,
          originalChars: info.originalChars,
          prunedChars: info.prunedChars,
        });
      });
    }

    let usageAnchor: PromptUsageAnchor | undefined;
    const applyContextBudget = (
      tools: readonly ToolDefinition[],
      currentPrompt?: string | ChatContentBlock[],
      thresholdTokens = inputBudgetTokens,
    ) => {
      const check = () => checkContextBudget({
        messages,
        systemPrompt: params.systemPrompt,
        tools,
        currentPrompt,
        usageAnchor,
        inputBudgetTokens: thresholdTokens,
        config: compaction,
      });
      let budget = check();
      if (!compaction.enabled) {
        if (budget.overflowTokens > 0) {
          throw new Error(params.inputTokenLimit === undefined
            ? 'Model input with required images exceeds the context budget and compaction is disabled.'
            : 'Model input exceeds the effective input token limit and compaction is disabled.');
        }
        return;
      }
      if (budget.route === 'truncate_tool_results_only') {
        messages = pruneToolResultsAggregate(messages, inputBudgetTokens, compaction);
        budget = check();
      }

      logger.debug('context budget route', {
        sessionKey: params.sessionId,
        turnId: params.turnId,
        route: budget.route,
        estimateSource: budget.estimateSource,
        estimatedTokens: budget.estimatedTokens,
        availableTokens: budget.availableTokens,
      });

      if (budget.route === 'compact' || budget.route === 'truncate_tool_results_only') {
        throw new ContextOverflowError(
          `Preemptive compaction required: estimated ${budget.estimatedTokens} tokens `
          + `exceeds budget ${budget.availableTokens} tokens`,
          'preemptive',
        );
      }
    };

    const preflightImageCount = assertModelImageBudget(
      currentPrompt === undefined ? messages : [...messages, { role: 'user', content: currentPrompt }],
      params.resolvedModel.protocol,
    ).count;
    // Keep the initiating input outside persisted history until preflight fits.
    if (compaction.enabled || preflightImageCount > 0 || params.inputTokenLimit !== undefined) {
      applyContextBudget(
        visibleTools(),
        currentPrompt,
      );
    }

    if (currentPrompt !== undefined && params.message !== undefined) {
      await this.sessionManager.appendMessage(params.sessionId, {
        turnId: params.turnId,
        role: 'user',
        content: params.message,
        ...(params.originMessageId ? { messageId: params.originMessageId } : {}),
        ...(params.reasoningPreference === undefined
          ? {}
          : { reasoning: params.reasoningPreference }),
      });
      messages = [...messages, { role: 'user', content: currentPrompt }];
    }

    // Main LLM and tool-use loop.
    let totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let totalToolRounds = 0;
    let lastContent: ChatContentBlock[] = [];
    let lastStopReason = 'end_turn';
    let llmCallCount = 0;
    let hasMoreToolCalls = true; // Ensures at least one LLM call.
    let steeringOpen = params.steeringSource !== undefined;
    let completionReserveHeld = false;
    let nextCallConsumesReserve = false;
    let selectedHistoryImages = new Map<ChatContentBlock, ModelImageBlock>();
    let suppressHistoryImages = false;
    let lastSkippedImages = '';
    const { providerId, modelId } = params.resolvedModel.identity;
    const toolFramework = new DefaultAsyncToolExecutionFramework({
      sessionManager: this.sessionManager,
      runtimeState: this.toolExecutionRuntimeState,
      sessionExecutions: this.sessionExecutions,
      originModelReference: Object.freeze({ providerId, modelId }),
      reportDetachedFailure: ({ executionId, type, error }) => {
        logger.error('Detached Tool execution failed', { executionId, failureType: type, error: error.message });
      },
    });
    let attemptFailure: Error | undefined;

    try {
      while (hasMoreToolCalls) {
        let steeringClaimedWhileWaiting = false;
        // Check for abort before every LLM call (core-abort-spec.md section 7.2).
        if (params.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        if (params.maxLlmCalls !== undefined && llmCallCount >= params.maxLlmCalls) {
          const text = this.extractText(lastContent);
          return {
            text,
            content: lastContent,
            stopReason: 'max_llm_calls',
            usage: totalUsage,
            toolRounds: totalToolRounds,
          };
        }

        toolFramework.setObserving(false);
        const tools = visibleTools();
        const imageUsage = assertModelImageBudget(messages, params.resolvedModel.protocol);
        if (compaction.enabled && llmCallCount > 0 && !toolFramework.hasUnsettledWork()) {
          applyContextBudget(tools, undefined, Math.floor(inputBudgetTokens * INNER_LOOP_OVERFLOW_THRESHOLD));
        } else if (
          !compaction.enabled
          && llmCallCount > 0
          && (imageUsage.count > 0
            || (params.inputTokenLimit !== undefined && !toolFramework.hasUnsettledWork()))
        ) {
          applyContextBudget(tools);
        }
        let requestMessages = messages;
        if (historyImages?.candidates.size && !suppressHistoryImages) {
          const selection = await this.selectHistoryImages({
            messages,
            candidates: historyImages.candidates,
            previouslySelected: selectedHistoryImages,
            imageUsage,
            protocol: params.resolvedModel.protocol,
            signal: turnSignal,
            fitsContext: (modelMessages) => checkContextBudget({
              messages: modelMessages,
              systemPrompt: params.systemPrompt,
              tools,
              usageAnchor,
              inputBudgetTokens,
              config: compaction,
            }).route === 'fits',
          });
          requestMessages = selection.messages;
          selectedHistoryImages = selection.selected;
          const skipKey = selection.skipped.join(',');
          if (skipKey && skipKey !== lastSkippedImages) {
            this.emit(turnCtx, { type: 'history_images_omitted', count: selection.skipped.length });
          }
          lastSkippedImages = skipKey;
        }
        const promptSnapshot = compaction.enabled
          ? capturePromptSnapshot({ messages: requestMessages, systemPrompt: params.systemPrompt, tools })
          : undefined;

        const assistantMessageId = randomUUID();
        const llmRound = llmCallCount;
        this.emit(turnCtx, {
          type: 'llm_call', round: llmRound, messageId: assistantMessageId,
        });
        llmCallCount++;
        const consumesCompletionReserve = nextCallConsumesReserve;
        nextCallConsumesReserve = false;

        // Stream the LLM response, normalizing API overflow and abort behavior.
        const llmResult = await this.callLLMStream(turnCtx, {
          messageId: assistantMessageId,
          system: params.systemPrompt,
          messages: requestMessages,
          tools,
          ...(params.reasoningPolicy === undefined
            ? {}
            : { reasoning: params.reasoningPolicy }),
        }, params.resolvedModel, params.signal).catch((error: unknown) => {
          if (!(error instanceof ContextOverflowError) || selectedHistoryImages.size === 0) throw error;
          logger.info('Retrying model input without optional history images after overflow', {
            sessionKey: params.sessionId, turnId: params.turnId, count: selectedHistoryImages.size,
          });
          if (params.maxLlmCalls !== undefined && llmCallCount >= params.maxLlmCalls) {
            throw new Error('Model input overflowed with optional images and no retry call remains.', { cause: error });
          }
          this.emit(turnCtx, { type: 'history_images_omitted', count: selectedHistoryImages.size });
          suppressHistoryImages = true;
          selectedHistoryImages.clear();
          nextCallConsumesReserve = consumesCompletionReserve;
          return undefined;
        });
        if (!llmResult) continue;

        totalUsage = {
          inputTokens: totalUsage.inputTokens + llmResult.usage.inputTokens,
          outputTokens: totalUsage.outputTokens + llmResult.usage.outputTokens,
        };

        lastContent = llmResult.content;
        lastStopReason = llmResult.stopReason;
        if (lastStopReason !== 'aborted' && lastStopReason !== 'error') {
          pendingSteering.clear();
        }
        if (promptSnapshot && lastStopReason !== 'aborted' && lastStopReason !== 'error') {
          usageAnchor = { prompt: promptSnapshot, inputTokens: llmResult.usage.inputTokens };
        }
        if (consumesCompletionReserve) completionReserveHeld = false;

        // Partial-stream branch: callLLMStream returns stopReason='aborted'.
        //
        // Invariant: params.signal is aborted here. If SDK-internal failures later
        // produce this result without flipping the signal, reassess IO handling.
        //
        // Persist a partial assistant only after receiving content. An abort before
        // content leaves the trailing user for the next Turn to sanitize.
        //
        // appendMessage uses normal IO handling; the section 7.1 signal fallback
        // preserves "abort never throws". The next Turn repairs orphan tool_use
        // blocks from persisted state.
        if (lastStopReason === 'aborted') {
          if (llmResult.content.length > 0) {
            messages.push({
              role: 'assistant',
              content: llmResult.content,
              ...(llmResult.invocation === undefined
                ? {}
                : { invocation: llmResult.invocation }),
            });
            await this.sessionManager.appendMessage(params.sessionId, {
              turnId: params.turnId,
              role: 'assistant',
              messageId: assistantMessageId,
              llmRound,
              content: llmResult.content,
              ...(llmResult.invocation === undefined
                ? {}
                : { invocation: llmResult.invocation }),
              abortMeta: { partial: true, stopReason: 'aborted' },
            });
          }
          throw new DOMException('Aborted', 'AbortError');
        }

        toolFramework.setObserving(true);
        const toolUseBlocks = llmResult.toolCalls;
        const lacksCompletionReserve = toolUseBlocks.length > 0
          && params.maxLlmCalls !== undefined
          && llmCallCount >= params.maxLlmCalls;

        messages.push({
          role: 'assistant',
          content: llmResult.content,
          ...(llmResult.invocation === undefined
            ? {}
            : { invocation: llmResult.invocation }),
        });

        await this.sessionManager.appendMessage(params.sessionId, {
          turnId: params.turnId,
          role: 'assistant',
          messageId: assistantMessageId,
          llmRound,
          content: llmResult.content,
          ...(llmResult.invocation === undefined
            ? {}
            : { invocation: llmResult.invocation }),
          ...(lacksCompletionReserve ? { turnStopReason: 'max_llm_calls' as const } : {}),
        });

        // Abort was handled above, so only a normal error can return here.
        if (lastStopReason === 'error') {
          const text = this.extractText(lastContent);
          return { text, content: lastContent, stopReason: lastStopReason, usage: totalUsage, toolRounds: totalToolRounds };
        }

        for (const toolUse of toolUseBlocks) {
          const eventInput = toolUse.input.state === 'ready' ? toolUse.input.value : {};
          this.emit(turnCtx, {
            type: 'tool_call_requested',
            messageId: assistantMessageId,
            callId: toolUse.callId,
            name: toolUse.name,
            input: eventInput,
          });
        }

        if (toolUseBlocks.length === 0) {
          // Exit when the model requests no tools.
          hasMoreToolCalls = false;
        } else if (lacksCompletionReserve) {
          const unavailableBlocks: ChatContentBlock[] = toolUseBlocks.map((toolUse) => ({
            type: 'tool_result',
            tool_use_id: toolUse.callId,
            content: this.maxLlmCallsUnavailableContent(toolUse.name),
            status: 'error',
          }));
          for (const toolUse of toolUseBlocks) {
            this.emit(turnCtx, {
              type: 'tool_result',
              callId: toolUse.callId,
              name: toolUse.name,
              result: {
                status: 'error',
                content: this.maxLlmCallsUnavailableContent(toolUse.name),
              },
            });
          }
          const persistedUnavailable = await this.sessionManager.appendMessage(params.sessionId, {
            turnId: params.turnId,
            role: 'toolResult',
            content: unavailableBlocks,
          });
          messages.push({
            role: 'user',
            content: this.requireModelContent(persistedUnavailable.message.content),
          });
          totalToolRounds++;
          return {
            text: this.extractText(lastContent),
            content: lastContent,
            stopReason: 'max_llm_calls',
            usage: totalUsage,
            toolRounds: totalToolRounds,
          };
        } else {
          completionReserveHeld = true;
          const admissions = await this.admitToolBatch(
            toolUseBlocks,
            params,
            turnSignal,
            toolFramework,
            (admission) => {
              if (admission.kind === 'accepted') {
                this.emit(turnCtx, {
                  type: 'tool_use',
                  callId: admission.toolUse.callId,
                  executionId: admission.executionId,
                  name: admission.toolUse.name,
                  input: admission.effectiveInput,
                });
                return;
              }
              this.emit(turnCtx, {
                type: 'tool_result',
                callId: admission.toolUse.callId,
                name: admission.toolUse.name,
                result: this.toPublicToolResult(admission.result, false),
              });
            },
          );
          const toolResultBlocks: ChatContentBlock[] = [];
          const immediateCalls: CompletedToolCall[] = [];
          for (const admission of admissions) {
            if (admission.kind === 'accepted') {
              toolResultBlocks.push({
                type: 'execution_accepted',
                tool_use_id: admission.toolUse.callId,
                execution_id: admission.executionId,
              });
              continue;
            }
            const completed: CompletedToolCall = {
              toolUse: admission.toolUse,
              result: admission.result,
              effectiveInput: admission.effectiveInput,
              implementationStarted: false,
            };
            immediateCalls.push(completed);
            toolResultBlocks.push({
              type: 'tool_result',
              tool_use_id: admission.toolUse.callId,
              content: admission.result.content,
              status: this.toPublicToolResult(admission.result, false).status,
            });
          }

          const immediateBlocks = toolResultBlocks.filter(
            (block): block is Extract<ChatContentBlock, { type: 'tool_result' }> => (
              block.type === 'tool_result'
            ),
          );
          let effectiveToolResultBlocks = toolResultBlocks;
          if (immediateBlocks.length > 0) {
            const persisted = await this.sessionManager.appendMessage(params.sessionId, {
              turnId: params.turnId,
              role: 'toolResult',
              content: immediateBlocks,
            });
            const persistedContent = persisted.message.content;
            if (!Array.isArray(persistedContent)) {
              throw new TypeError('Persisted Tool Result batch must contain content blocks.');
            }
            const persistedByCallId = new Map(
              persistedContent
                .filter(
                  (block): block is Extract<ChatContentBlock, { type: 'tool_result' }> => (
                    block.type === 'tool_result'
                  ),
                )
                .map((block) => [block.tool_use_id, block] as const),
            );
            effectiveToolResultBlocks = toolResultBlocks.map((block) => (
              block.type === 'tool_result'
                ? persistedByCallId.get(block.tool_use_id) ?? block
                : block
            ));
          }
          // Provider adapters encode canonical Tool Results using their wire-specific role.
          messages.push({ role: 'user', content: effectiveToolResultBlocks });

          if (params.hookProjection.afterToolCall.length > 0 && immediateCalls.length > 0) {
            await Promise.all(immediateCalls.map((execution) => runAfterToolCall(
              params.hookProjection.afterToolCall,
              {
                toolName: execution.toolUse.name,
                input: execution.effectiveInput,
                result: execution.result,
                durationMs: execution.durationMs,
                implementationStarted: execution.implementationStarted,
                turnId: params.turnId,
                sessionId: params.sessionId,
              },
              turnSignal,
            )));
          }

          if (turnSignal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

          // Reapply Layer 1 after appending new tool results.
          if (compaction.enabled) {
            messages = pruneToolResults(messages, compaction, inputBudgetTokens);
          }

          totalToolRounds++;
        }

        if (toolFramework.hasUnsettledWork()) {
          const steeringMayUseBudget = params.maxLlmCalls === undefined
            || (completionReserveHeld
              ? llmCallCount + 1 < params.maxLlmCalls
              : llmCallCount < params.maxLlmCalls);
          const progress = await this.waitForToolProgress(
            toolFramework,
            params,
            turnSignal,
            messages,
            turnCtx,
            steeringMayUseBudget,
            pendingSteering,
          );
          steeringClaimedWhileWaiting = progress.steering;
          hasMoreToolCalls = progress.steering || progress.completion || toolUseBlocks.length > 0;
          if (!progress.steering && hasMoreToolCalls) nextCallConsumesReserve = true;
        } else if (toolUseBlocks.length > 0 && !lacksCompletionReserve) {
          nextCallConsumesReserve = true;
        }

        if (turnSignal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const steeringMayUseBudget =
          params.maxLlmCalls === undefined
          || (completionReserveHeld
            ? llmCallCount + 1 < params.maxLlmCalls
            : llmCallCount < params.maxLlmCalls);
        if (!steeringClaimedWhileWaiting && steeringOpen && steeringMayUseBudget) {
          const claimedMessages = params.steeringSource?.claimReady() ?? [];
          if (turnSignal.aborted) {
            for (const item of claimedMessages) {
              if ('kind' in item) this.sessionExecutions.retire(item.completion.executionId);
            }
            throw new DOMException('Aborted', 'AbortError');
          }
          if (claimedMessages.length === 0) {
            if (!params.steeringSource?.includesHostCompletions) steeringOpen = false;
          } else {
            await this.prepareAndAppendInjectedMessages(params, messages, claimedMessages, pendingSteering);
            hasMoreToolCalls = true;
          }
        }
      }

      const text = this.extractText(lastContent);
      return { text, content: lastContent, stopReason: lastStopReason, usage: totalUsage, toolRounds: totalToolRounds };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      attemptFailure = error;
      try {
        // Abort exit leaves orphan repair to the next Turn and returns gracefully.
        if (this.isAbortError(err, params.signal)) {
          // Preserve diagnostics when only the signal fallback classified the error.
          this.logIfSwallowedByAbortFallback(err, params.sessionId);
          await this.drainToolFrameworkAfterAbort(toolFramework, params, turnCtx, turnSignal);
          return this.buildAbortedResult(lastContent, {
            usage: totalUsage,
            toolRounds: totalToolRounds,
          });
        }
        if (toolFramework.hasUnsettledWork()) {
          await this.waitForToolProgress(
            toolFramework,
            params,
            turnSignal,
            messages,
            turnCtx,
            false,
          );
        }
      } catch (drainError) {
        attemptFailure = combineTurnFailures('Turn and Tool drain failed', error, drainError);
        throw attemptFailure;
      }
      if (err instanceof ContextOverflowError || err instanceof AgentExecutionFailure) {
        throw err;
      }
      attemptFailure = new AgentExecutionFailure(error.message, totalUsage, { cause: error });
      throw attemptFailure;
    } finally {
      try {
        toolFramework.releaseTurn();
      } catch (releaseError) {
        if (attemptFailure) {
          throw combineTurnFailures('Turn and Tool handoff failed', attemptFailure, releaseError);
        }
        throw releaseError;
      }
    }
  }

  // ── Compaction ────────────────────────────────────────────

  /**
   * Summarize Session history with the LLM and persist the result.
   *
   * Loads current history, creates a summary, persists a CompactionRecord,
   * and emits compaction_start and compaction_end.
   *
   * The next loadHistory call applies the persisted retained boundary and injects the summary.
   *
   * @param trigger Compaction cause.
   */
  private async compactHistory(
    turnCtx: TurnContext,
    params: RunParams,
    compaction: CompactionConfig,
    trigger: 'preemptive' | 'overflow' | 'manual',
    pendingSteering: ReadonlyMap<string, ChatMessage>,
    sharedBudget: Pick<
      CompactionBudgetContext,
      'mainBudgetTokens' | 'summaryInputBudgetTokens' | 'summaryOutputTokenLimit' | 'invocations'
    >,
  ): Promise<void> {
    this.sanitizeSessionTail(turnCtx, pendingSteering);

    const turnSignal = params.signal ?? new AbortController().signal;
    // Provenance is collected before model compatibility filtering so pending
    // inputs can still be protected by their persisted identity afterwards.
    const origins: LoadedMessageOrigin[] = [];
    const rawHistory = await this.loadHistory(
      params.sessionId,
      compaction,
      pendingSteering,
      undefined,
      undefined,
      turnSignal,
      origins,
    );
    // Model compatibility is resolved here, before Compaction sees history.
    // Compaction never inspects model identity or decides about Thinking replay.
    const messages = filterIncompatibleThinking(rawHistory, params.resolvedModel);
    const protectedMessages = new Set<ChatMessage>();
    for (let index = 0; index < rawHistory.length; index++) {
      const message = rawHistory[index]!;
      const origin = origins[index];
      if (!origin) continue;
      if (origin.kind === 'host') {
        // Delivery of persisted Host facts is not proven by a position alone.
        protectedMessages.add(message);
      } else if (
        origin.kind === 'record'
        && origin.role === 'user'
        && (pendingSteering.has(origin.recordId ?? '') || origin.turnId === params.turnId)
      ) {
        // The initiating input and claimed steering are fixed, never summarized.
        protectedMessages.add(message);
      } else if (origin.kind === 'tool-pair' && origin.turnId === params.turnId) {
        protectedMessages.add(message);
      }
    }
    const protectedMessageIndexes = messages.flatMap((message, index) =>
      protectedMessages.has(message) ? [index] : []);

    // Preflight Compaction happens before the initiating input is persisted;
    // include its prepared projection in fit checks without making it history.
    let currentPrompt: string | ChatContentBlock[] | undefined;
    if (params.message !== undefined) {
      const persisted = this.sessionManager.getMessages(params.sessionId).some(record =>
        record.turnId === params.turnId
        && record.messageId === params.originMessageId
        && record.message.role === 'user');
      if (!persisted) {
        currentPrompt = await this.projectRequiredImages(params.userPrompt ?? params.message, turnSignal);
      }
    }
    const tools = [...params.toolProjection.visibleDefinitions(params.toolPolicy)]
      .filter(tool => tool.name !== 'read_image' || supportsModelReadImage(params));
    const estimatedTokens = estimatePromptTokens({
      messages,
      ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
      tools,
      ...(currentPrompt === undefined ? {} : { currentPrompt }),
    });

    if (params.hookProjection.beforeCompaction.length > 0) {
      await runBeforeCompaction(params.hookProjection.beforeCompaction, {
        trigger,
        estimatedTokens,
        turnId: params.turnId,
        sessionId: params.sessionId,
      }, turnSignal);
      if (turnSignal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
    }

    // Generate the LLM summary. Start is emitted only after pre-call planning
    // succeeds; planning rejection therefore cannot look like started work.
    const compactResult = await compactMessages({
      sessionId: turnCtx.sessionId,
      messages,
      config: pendingSteering.size === 0 ? compaction : {
        ...compaction,
        // Retain the preceding user turn too, including any owning Tool exchange.
        keepRecentTurns: Math.max(
          compaction.keepRecentTurns,
          [...pendingSteering.values()].filter(message => message.role === 'user').length + 1,
        ),
      },
      llmClient: params.resolvedModel.invocationPort,
      model: params.resolvedModel.identity.modelId,
      trigger,
      budget: {
        ...sharedBudget,
        signal: turnSignal,
        ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
        tools,
        ...(currentPrompt === undefined ? {} : { currentPrompt }),
        protectedMessageIndexes,
      },
      onPlanReady: () => this.emit(turnCtx, { type: 'compaction_start', trigger, estimatedTokens }),
    });
    if (turnSignal.aborted) throw new DOMException('Aborted', 'AbortError');

    // Locate the retained Session message, excluding the generated summary.
    const keptCount = compactResult.messages.length - 1;
    if (keptCount === 0) {
      // The Transcript can represent zero retention, but Runner must not use it
      // until post-marker Host facts and commit settlement are wired too.
      throw new Error(
        'Compaction produced no retained messages; durable zero-retained commit is not enabled yet.',
      );
    }
    const allMessages = this.sessionManager.getMessages(params.sessionId);
    const boundary: CompactionBoundary = {
      kind: 'messages',
      firstKeptEntryId: allMessages[Math.max(0, allMessages.length - keptCount)]!.id,
    };

    // Persist the Compaction record in the Transcript.
    await this.sessionManager.appendCompactionRecord(
      params.sessionId,
      compactResult.record,
      boundary,
    );

    logger.info('compaction wrote record', {
      sessionKey: params.sessionId,
      turnId: params.turnId,
      trigger,
      ...(boundary.kind === 'messages' ? { firstKeptEntryId: boundary.firstKeptEntryId } : { boundary: 'none' }),
      tokensBefore: compactResult.stats.tokensBefore,
      tokensAfter: compactResult.stats.tokensAfter,
      droppedMessages: compactResult.stats.droppedMessages,
    });

    if (params.hookProjection.afterCompaction.length > 0) {
      await runAfterCompaction(params.hookProjection.afterCompaction, {
        trigger,
        tokensBefore: compactResult.stats.tokensBefore,
        tokensAfter: compactResult.stats.tokensAfter,
        droppedMessages: compactResult.stats.droppedMessages,
        turnId: params.turnId,
        sessionId: params.sessionId,
      }, turnSignal);
    }

    this.emit(turnCtx, {
      type: 'compaction_end',
      tokensBefore: compactResult.stats.tokensBefore,
      tokensAfter: compactResult.stats.tokensAfter,
      droppedMessages: compactResult.stats.droppedMessages,
    });

  }

  // ── Compaction-aware history loading ─────────────────────

  /**
   * Load Session history in the LLM client's ChatMessage format.
   *
   * With an applicable Compaction record, retain messages from its explicit
   * boundary onward and prepend the summary.
   *
   * toolResult records become user-role messages for the Anthropic API.
   */
  private async loadHistory(
    sessionKey: string,
    compaction: CompactionConfig,
    pendingSteering?: ReadonlyMap<string, ChatMessage>,
    requiredTurnId?: string,
    historyImages?: { currentTurnId: string; candidates: Map<ChatContentBlock, ModelImageReference> },
    signal?: AbortSignal,
    origins?: LoadedMessageOrigin[],
  ): Promise<ChatMessage[]> {
    const lifecycleRecords = this.sessionManager.getAsyncToolRecords(sessionKey);
    // Session resolves the latest marker on the active branch and applies its
    // explicit retained or zero-retained boundary before Runner projects text.
    const compacted = this.sessionManager.getCompactedMessages(sessionKey);
    const compactionRecord = compacted?.record ?? null;
    const effectiveRecords = compacted?.messages
      ?? this.sessionManager.getMessages(sessionKey);

    // Preserve old empty aborted-assistant records on disk but omit their invalid
    // content from Provider input.
    const acceptedByParent = new Map<string, typeof lifecycleRecords>();
    const completionsByParent = new Map<string, typeof lifecycleRecords>();
    for (const record of lifecycleRecords) {
      if (record.type === 'tool_execution_accepted' && record.parentId) {
        const current = acceptedByParent.get(record.parentId) ?? [];
        acceptedByParent.set(record.parentId, [...current, record]);
      } else if ((record.type === 'host_task_completion' || record.type === 'turn_aborted') && record.parentId) {
        const current = completionsByParent.get(record.parentId) ?? [];
        completionsByParent.set(record.parentId, [...current, record]);
      }
    }

    const optionalTurns = new Set<string>();
    if (historyImages) {
      for (let index = effectiveRecords.length - 1; index >= 0 && optionalTurns.size < 2; index--) {
        const record = effectiveRecords[index]!;
        if (record.message.role === 'user' && record.turnId !== historyImages.currentTurnId) {
          optionalTurns.add(record.turnId);
        }
      }
    }

    const messages: ChatMessage[] = [];
    if (!compactionRecord) {
      // Facts written before the first message are anchored to the Session root.
      const rootParent = effectiveRecords[0]?.parentId ?? this.sessionManager.getLeafId(sessionKey);
      if (rootParent) this.appendPersistedHostCompletions(messages, completionsByParent.get(rootParent), compaction, origins);
    }
    for (let index = 0; index < effectiveRecords.length; index++) {
      const record = effectiveRecords[index]!;
      if (isEmptyAbortedAssistant(record)) {
        this.appendPersistedHostCompletions(messages, completionsByParent.get(record.id), compaction, origins);
        continue;
      }
      if (record.message.role === 'toolResult') {
        const content = this.projectHistoryBaseline(record.message.content);
        if (content.length > 0) {
          messages.push({ role: 'user', content });
          origins?.push({ kind: 'record', recordId: record.id, turnId: record.turnId, role: 'toolResult' });
        }
        this.appendPersistedHostCompletions(messages, completionsByParent.get(record.id), compaction, origins);
        continue;
      }

      const message: ChatMessage = pendingSteering?.get(record.id) ?? {
        role: record.message.role,
        content: record.message.role === 'user'
          ? record.turnId === requiredTurnId
            ? await this.projectRequiredImages(record.message.content, signal, true)
            : this.projectHistoryBaseline(
                record.message.content,
                optionalTurns.has(record.turnId) ? historyImages?.candidates : undefined,
              )
          : this.projectHistoryBaseline(record.message.content),
        ...(record.message.role === 'assistant' && record.message.invocation !== undefined
          ? { invocation: record.message.invocation }
          : {}),
      };
      if (typeof message.content === 'string' || message.content.length > 0) {
        messages.push(message);
        origins?.push({ kind: 'record', recordId: record.id, turnId: record.turnId, role: message.role });
      }

      const accepted = acceptedByParent.get(record.id)?.filter(
        (candidate) => candidate.type === 'tool_execution_accepted',
      ) ?? [];
      if (accepted.length > 0 && record.message.role === 'assistant') {
        const next = effectiveRecords[index + 1];
        const immediateBlocks = next?.parentId === record.id
          && next.message.role === 'toolResult'
          && Array.isArray(next.message.content)
          ? next.message.content.filter(
              (block): block is Extract<ContentBlock, { type: 'tool_result' }> => (
                block.type === 'tool_result'
              ),
            )
          : [];
        const acceptedByCallId = new Map(accepted.map((candidate) => [
          candidate.callId,
          candidate,
        ]));
        const immediateByCallId = new Map(immediateBlocks.map((block) => [
          block.tool_use_id,
          block,
        ]));
        const toolUses = Array.isArray(record.message.content)
          ? record.message.content.filter(
              (block): block is Extract<ContentBlock, { type: 'tool_use' }> => (
                block.type === 'tool_use'
              ),
            )
          : [];
        const paired: ChatContentBlock[] = [];
        for (const toolUse of toolUses) {
          const acceptedRecord = acceptedByCallId.get(toolUse.id);
          if (acceptedRecord) {
            paired.push({
              type: 'execution_accepted',
              tool_use_id: toolUse.id,
              execution_id: acceptedRecord.executionId,
            });
            continue;
          }
          const immediate = immediateByCallId.get(toolUse.id);
          if (immediate) paired.push(immediate);
        }
        if (paired.length > 0) {
          messages.push({ role: 'user', content: paired });
          origins?.push({ kind: 'tool-pair', recordId: record.id, turnId: record.turnId });
        }
        if (immediateBlocks.length > 0) {
          index++;
          this.appendPersistedHostCompletions(messages, completionsByParent.get(next!.id), compaction, origins);
        }
      }
      this.appendPersistedHostCompletions(messages, completionsByParent.get(record.id), compaction, origins);
    }

    // Prepend the summary so the LLM retains compacted context.
    if (compactionRecord) {
      messages.unshift({
        role: 'user',
        content: `[Previous conversation summary]\n\n${compactionRecord.summary}\n\n[End of summary. The conversation continues below.]`,
      });
      origins?.unshift({ kind: 'summary' });
    }

    return messages;
  }

  private appendPersistedHostCompletions(
    messages: ChatMessage[],
    records: ReturnType<SessionManager['getAsyncToolRecords']> | undefined,
    compaction: CompactionConfig,
    origins?: LoadedMessageOrigin[],
  ): void {
    const completions = records?.filter(
      (record) => record.type === 'host_task_completion' || record.type === 'turn_aborted',
    ) ?? [];
    if (completions.length === 0) return;
    origins?.push({ kind: 'host' });
    messages.push({
      role: 'user',
      origin: 'host',
      content: completions
        .map((record) => record.type === 'host_task_completion'
          ? this.hostCompletionDelivery.render(record.completion, compaction)
          : record.type === 'turn_aborted' ? renderTurnAborted(record.turnId) : '')
        .join('\n\n'),
    });
  }

  // ── Internal methods ──────────────────────────────────────

  /**
   * Stream an LLM call while emitting events and collecting its result.
   *
   * Context-overflow API errors become ContextOverflowError for the outer retry.
   * Abort flushes buffered text and returns stopReason='aborted' for runAttempt's
   * partial-stream handling.
   *
   * AnthropicClient yields tool_use only at content_block_stop, after input is
   * parsed, so incomplete tool-use blocks never reach ModelStreamEvent.
   */
  private async callLLMStream(
    turnCtx: TurnContext,
    params: {
      messageId: string;
      system?: string;
      messages: ChatMessage[];
      tools?: ToolDefinition[];
      reasoning?: import('../model-invocation/index.js').ResolvedReasoningPolicy;
    },
    resolvedModel: ResolvedModel,
    signal?: AbortSignal,
  ): Promise<{
    content: ChatContentBlock[];
    toolCalls: ToolCall[];
    stopReason: string;
    usage: TokenUsage;
    invocation?: AssistantInvocation;
  }> {
    const collector = new ModelStreamCollector();
    const toolCallIds = new Set<string>();
    let stopReason = 'end_turn';
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let streamInvocationId: string | undefined;
    const visibleThinking = new Set<string>();

    try {
      for await (const event of resolvedModel.invocationPort.chatStream({
        sessionId: turnCtx.sessionId,
        model: resolvedModel.identity.modelId,
        invocationId: randomUUID(),
        system: params.system,
        messages: params.messages,
        tools: params.tools,
        ...(resolvedModel.invocationDefaults.outputTokenLimit === undefined
          ? {}
          : { outputTokenLimit: resolvedModel.invocationDefaults.outputTokenLimit }),
        ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
        signal,
      })) {
        if (event.type === 'tool_call') {
          if (event.call.callId.trim() === '' || event.call.name.trim() === '') {
            throw new Error('Canonical Tool Call id and name must be non-empty.');
          }
          if (toolCallIds.has(event.call.callId)) {
            throw new Error(`Duplicate canonical Tool Call id "${event.call.callId}".`);
          }
          toolCallIds.add(event.call.callId);
        }
        collector.push(event);
        switch (event.type) {
          case 'message_start':
            streamInvocationId = event.invocation?.id;
            break;

          case 'thinking_start':
            break;

          case 'thinking_delta': {
            if (!streamInvocationId) {
              throw new Error('Thinking delta is missing invocation identity.');
            }
            const thinkingId = `${streamInvocationId}:${event.blockId}`;
            if (event.text && !visibleThinking.has(thinkingId)) {
              visibleThinking.add(thinkingId);
              this.emit(turnCtx, {
                type: 'thinking_start', thinkingId, messageId: params.messageId,
              });
            }
            if (event.text) {
              this.emit(turnCtx, {
                type: 'thinking_delta', thinkingId, text: event.text, messageId: params.messageId,
              });
            }
            break;
          }

          case 'thinking_end': {
            if (!streamInvocationId) {
              throw new Error('Thinking end is missing invocation identity.');
            }
            const thinkingId = `${streamInvocationId}:${event.blockId}`;
            const text = this.projectThinkingCompletion(event.completion);
            if (text && !visibleThinking.has(thinkingId)) {
              visibleThinking.add(thinkingId);
              this.emit(turnCtx, {
                type: 'thinking_start', thinkingId, messageId: params.messageId,
              });
            }
            if (visibleThinking.has(thinkingId)) {
              this.emit(turnCtx, {
                type: 'thinking_end',
                messageId: params.messageId,
                thinkingId,
                text,
                status: event.completion.status,
              });
            }
            break;
          }

          case 'text_delta':
            this.emit(turnCtx, {
              type: 'text_delta', text: event.text, messageId: params.messageId,
            });
            break;

          case 'tool_call':
            break;

          case 'message_end':
            stopReason = event.stopReason;
            usage = event.usage;
            break;

          case 'error':
            break;
        }
      }
    } catch (err) {
      // Abort takes precedence over overflow and returns for partial persistence.
      if (this.isAbortError(err, signal)) {
        this.logIfSwallowedByAbortFallback(err, turnCtx.sessionId);
        const partial = collector.finishPartial('aborted');
        return {
          content: partial.content,
          toolCalls: [...partial.toolCalls],
          stopReason: 'aborted',
          usage, // Best effort: an abort before message_end may hide billed usage.
          ...(partial.invocation === undefined ? {} : { invocation: partial.invocation }),
        };
      }
      throw err;
    }

    const result = collector.finish();
    return {
      content: result.content,
      toolCalls: [...result.toolCalls],
      stopReason,
      usage,
      ...(result.invocation === undefined ? {} : { invocation: result.invocation }),
    };
  }

  private projectThinkingCompletion(completion: ThinkingCompletion): string {
    return completion.text;
  }

  private toPublicRunResult(
    result: Omit<InternalRunResult, 'compacted'>,
    compacted: boolean,
  ): RunResult {
    return {
      ...result,
      content: projectContentForPresentation(result.content),
      compacted,
    };
  }

  private withReviewerUsage(result: RunResult, params: RunParams): RunResult {
    const reviewer = params.toolAuthorization?.getReviewerUsage();
    if (!reviewer || reviewer.calls === 0) return result;
    return {
      ...result,
      reviewer,
      usage: {
        inputTokens: result.usage.inputTokens + reviewer.usage.inputTokens,
        outputTokens: result.usage.outputTokens + reviewer.usage.outputTokens,
      },
    };
  }

  private async admitToolBatch(
    toolUses: readonly ToolCall[],
    params: RunParams,
    turnSignal: AbortSignal,
    framework: AsyncToolExecutionFramework,
    onSettled: (admission: ToolAdmission) => void,
  ): Promise<ToolAdmission[]> {
    const admissionTasks: Array<Promise<ToolAdmission>> = [];
    for (const toolUse of toolUses) {
      const prepared = await this.prepareToolAdmission(toolUse, params, turnSignal);
      const task = prepared.kind === 'immediate'
        ? Promise.resolve(prepared)
        : this.completeToolAdmission(prepared, params, turnSignal, framework);
      admissionTasks.push(task.then((admission) => {
        onSettled(admission);
        return admission;
      }));
    }

    return Promise.all(admissionTasks);
  }

  private async prepareToolAdmission(
    toolUse: ToolCall,
    params: RunParams,
    turnSignal: AbortSignal,
  ): Promise<ImmediateToolAdmission | PreparedToolAdmission> {
    if (turnSignal.aborted) {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'not_executed',
          `Tool "${toolUse.name}" was not executed because the Turn was aborted.`,
        ),
        effectiveInput: businessInputForObserver(toolUse.input),
        implementationStarted: false,
      };
    }

    if (toolUse.input.state === 'invalid') {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'invalid_input',
          `Invalid input for tool "${toolUse.name}": ${toolUse.input.reason}.`,
        ),
        effectiveInput: {},
        implementationStarted: false,
      };
    }

    const resolvedTool = params.toolProjection.resolve(toolUse.name);
    if (!resolvedTool) {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'unknown_tool',
          `Unknown tool: "${toolUse.name}".`,
        ),
        effectiveInput: businessInputForObserver(toolUse.input),
        implementationStarted: false,
      };
    }

    const rawInput = { ...toolUse.input.value };
    const envelopeValidation = validateModelToolEnvelope(rawInput, resolvedTool.capabilities);
    if (!envelopeValidation.valid) {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'invalid_input',
          formatInvalidToolInputGuidance(
            toolUse.name, resolvedTool.validator.schema, resolvedTool.capabilities,
          ),
        ),
        effectiveInput: {},
        implementationStarted: false,
      };
    }

    const businessInput = rawInput.input;
    if (businessInput === null || typeof businessInput !== 'object' || Array.isArray(businessInput)) {
      throw new Error('Validated Tool envelope must contain an input object.');
    }
    let yieldAfterMs: number | undefined;
    if (resolvedTool.capabilities?.yield === true) {
      const control = rawInput.control;
      if (control !== undefined && (control === null || typeof control !== 'object' || Array.isArray(control))) {
        throw new Error('Validated Tool control must be an object.');
      }
      const wait = control && 'yieldAfterMs' in control ? control.yieldAfterMs : undefined;
      if (wait !== undefined && typeof wait !== 'number') {
        throw new Error('Validated Tool yieldAfterMs must be a number.');
      }
      yieldAfterMs = wait ?? DEFAULT_YIELD_AFTER_MS;
    }
    let effectiveInput = { ...businessInput };
    try {
      const beforeResult = await runBeforeToolCall(params.hookProjection.beforeToolCall, {
        toolName: toolUse.name,
        input: effectiveInput,
        turnId: params.turnId,
        sessionId: params.sessionId,
        signal: turnSignal,
      });
      effectiveInput = beforeResult.input;
      if (beforeResult.action === 'deny') {
        return {
          kind: 'immediate',
          toolUse,
          result: this.canonicalToolResult(
            toolUse.callId,
            'denied',
            `Tool blocked: ${beforeResult.reason}`,
          ),
          effectiveInput,
          implementationStarted: false,
        };
      }
    } catch (error) {
      const outcome: ToolResultOutcome = this.isAbortError(error, turnSignal)
        ? 'aborted'
        : 'failed';
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          outcome,
          `Tool interceptor failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        effectiveInput,
        implementationStarted: false,
      };
    }

    return {
      kind: 'prepared',
      toolUse: { ...toolUse, input: toolUse.input },
      resolvedTool,
      effectiveInput,
      ...(yieldAfterMs === undefined ? {} : { yieldAfterMs }),
    };
  }

  private async completeToolAdmission(
    prepared: PreparedToolAdmission,
    params: RunParams,
    turnSignal: AbortSignal,
    framework: AsyncToolExecutionFramework,
  ): Promise<ToolAdmission> {
    const { toolUse, resolvedTool } = prepared;
    const validation = resolvedTool.validator.validate(prepared.effectiveInput);
    if (!validation.valid) {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'invalid_input',
          formatInvalidToolInputGuidance(
            toolUse.name, resolvedTool.validator.schema, resolvedTool.capabilities,
          ),
        ),
        effectiveInput: prepared.effectiveInput,
        implementationStarted: false,
      };
    }
    const control = toolUse.name === TOOL_CTL_NAME
      ? parseToolControlOperation(prepared.effectiveInput)
      : undefined;
    if (control?.op === 'invalid') {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'invalid_input',
          `Invalid input for tool "${toolUse.name}": ${control.message}`,
        ),
        effectiveInput: prepared.effectiveInput,
        implementationStarted: false,
      };
    }
    let effectiveInput: Record<string, unknown>;
    try {
      effectiveInput = structuredClone(prepared.effectiveInput);
    } catch {
      logger.error('Tool input could not be captured for authorization', {
        sessionId: params.sessionId, turnId: params.turnId, toolName: toolUse.name,
      });
      return {
        kind: 'immediate', toolUse, effectiveInput: prepared.effectiveInput, implementationStarted: false,
        result: this.canonicalToolResult(toolUse.callId, 'failed', 'Tool input could not be captured for authorization.'),
      };
    }

    const rejected = (outcome: ToolResultOutcome, content: string): ImmediateToolAdmission => ({
      kind: 'immediate', toolUse, effectiveInput, implementationStarted: false,
      result: this.canonicalToolResult(toolUse.callId, outcome, content),
    });
    if (params.toolPolicy.isDenied(toolUse.name)) {
      return rejected('denied', `Tool "${toolUse.name}" is denied by Application policy.`);
    }
    if (toolUse.name === 'read_image' && !supportsModelReadImage(params)) {
      return rejected('unavailable', 'This model route does not support receiving images from tools.');
    }
    if (prepared.yieldAfterMs !== undefined && (params.subagentDepth ?? 0) === 0
      && !this.sessionExecutions.hasCompletionHandoff()) {
      return rejected('unavailable', 'Yield requires Session completion delivery.');
    }
    if (turnSignal.aborted) {
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'not_executed',
          `Tool "${toolUse.name}" was not executed because the Turn was aborted.`,
        ),
        effectiveInput,
        implementationStarted: false,
      };
    }

    try {
      const receipt = await framework.submit({
        callId: toolUse.callId,
        toolName: toolUse.name,
        unitId: resolvedTool.unitId,
        input: effectiveInput,
        execute: resolvedTool.execute,
        ...(prepared.yieldAfterMs === undefined ? {} : { yieldAfterMs: prepared.yieldAfterMs }),
      }, {
        sessionId: params.sessionId,
        turnId: params.turnId,
        subagentDepth: params.subagentDepth ?? 0,
        signal: turnSignal,
        retainGeneration: params.retainExecutionGeneration,
        authorize: (request, executionId, signal) => {
          if (!params.toolAuthorization) {
            return Promise.reject(new ToolAuthorizationError(
              randomUUID(), 'approval_unavailable', 'Tool authorization capability is unavailable.',
            ));
          }
          return params.toolAuthorization.authorize({
            sessionId: params.sessionId, turnId: params.turnId, callId: toolUse.callId,
            executionId, toolName: toolUse.name, unitId: resolvedTool.unitId, input: effectiveInput,
          }, request, signal);
        },
      });
      return {
        kind: 'accepted',
        toolUse,
        executionId: receipt.executionId,
        effectiveInput,
      };
    } catch (error) {
      if (!(error instanceof ToolExecutionUnavailableError)) throw error;
      return {
        kind: 'immediate',
        toolUse,
        result: this.canonicalToolResult(
          toolUse.callId,
          'unavailable',
          error.message,
        ),
        effectiveInput,
        implementationStarted: false,
      };
    }
  }

  private async waitForToolProgress(
    framework: AsyncToolExecutionFramework,
    params: RunParams,
    turnSignal: AbortSignal,
    messages: ChatMessage[],
    turnCtx: TurnContext,
    allowSteering: boolean,
    pendingSteering?: Map<string, ChatMessage>,
  ): Promise<{ steering: boolean; completion: boolean }> {
    const hostCompletions: Array<string | [text: string, image: ModelImageBlock]> = [];
    while (framework.hasUnsettledWork()) {
      const event = params.steeringSource && allowSteering
        ? await this.waitForFrameworkOrSteering(framework, params.steeringSource, turnSignal)
        : {
            type: 'framework' as const,
            event: await framework.waitForNextEvent(turnSignal),
          };

      if (event.type === 'steering') {
        const claimed = params.steeringSource?.claimReady() ?? [];
        if (claimed.length === 0) continue;
        framework.setObserving(false);
        const completion = hostCompletions.length > 0;
        this.appendHostCompletionBatch(messages, hostCompletions);
        await this.prepareAndAppendInjectedMessages(params, messages, claimed, pendingSteering);
        return { steering: true, completion };
      }

      if (event.event.type === 'execution_yielded') continue;
      hostCompletions.push(await this.handleFrameworkEvent(
        event.event,
        params,
        turnSignal,
        turnCtx,
      ));
    }

    const completion = hostCompletions.length > 0;
    this.appendHostCompletionBatch(messages, hostCompletions);
    return { steering: false, completion };
  }

  private async recoverPersistedToolLifecycle(sessionId: string): Promise<void> {
    const activeMessageIds = new Set(
      this.sessionManager.getMessages(sessionId).map((record) => record.id),
    );
    const records = this.sessionManager.getAsyncToolRecords(sessionId);
    const accepted = records.filter(
      (record): record is ToolExecutionAcceptedRecord => (
        record.type === 'tool_execution_accepted'
        && record.parentId !== null
        && activeMessageIds.has(record.parentId)
      ),
    );

    for (const acceptance of accepted) {
      if (this.sessionExecutions.has(sessionId, acceptance.executionId)
        || this.sessionExecutions.isCompletionSuppressed(sessionId, acceptance.executionId)) continue;
      let terminal = records.find(
        (record) => record.type === 'tool_execution_terminal'
          && record.executionId === acceptance.executionId,
      );
      if (!terminal) {
        await this.sessionManager.appendToolExecutionTerminal(sessionId, {
          executionId: acceptance.executionId,
          outcome: 'outcome_unknown',
          reason: 'host_recovery',
          content: `Tool "${acceptance.toolName}" did not retain a terminal outcome across Host recovery.`,
        });
        terminal = this.sessionManager.getAsyncToolRecords(sessionId).find(
          (record) => record.type === 'tool_execution_terminal'
            && record.executionId === acceptance.executionId,
        );
      }

      if (!terminal || terminal.type !== 'tool_execution_terminal') {
        throw new Error(
          `Tool execution "${acceptance.executionId}" recovery did not persist a terminal fact.`,
        );
      }

      const hasCompletion = this.sessionManager.getAsyncToolRecords(sessionId).some(
        (record) => record.type === 'host_task_completion'
          && record.completion.executionId === acceptance.executionId,
      );
      if (hasCompletion) continue;
      await this.sessionManager.appendHostTaskCompletion(sessionId, {
        turnId: acceptance.turnId,
        completion: {
          executionId: acceptance.executionId,
          toolName: acceptance.toolName,
          status: terminal.outcome,
          content: terminal.content,
          ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
        },
      });
    }
  }

  private async waitForFrameworkOrSteering(
    framework: AsyncToolExecutionFramework,
    steeringSource: NonNullable<RunParams['steeringSource']>,
    turnSignal: AbortSignal,
  ): Promise<
    | { readonly type: 'framework'; readonly event: TurnExecutionEvent }
    | { readonly type: 'steering' }
  > {
    if (turnSignal.aborted) throw new DOMException('Aborted', 'AbortError');
    const frameworkController = new AbortController();
    const steeringController = new AbortController();
    const onTurnAbort = () => {
      frameworkController.abort(turnSignal.reason);
      steeringController.abort(turnSignal.reason);
    };
    turnSignal.addEventListener('abort', onTurnAbort, { once: true });
    try {
      const frameworkWait = framework.waitForNextEvent(frameworkController.signal).then((event) => ({
        type: 'framework' as const,
        event,
      }));
      const winner = await Promise.race([
        frameworkWait,
        steeringSource.waitUntilPotentiallyReady(steeringController.signal).then(() => ({
          type: 'steering' as const,
        })),
      ]);
      if (winner.type === 'framework') steeringController.abort();
      else {
        frameworkController.abort();
        try {
          // A terminal event already claimed by the wait cannot be discarded
          // merely because steering won the Promise race.
          return await frameworkWait;
        } catch (error) {
          if (!frameworkController.signal.aborted
            || !(error instanceof Error) || error.name !== 'AbortError') throw error;
          if (turnSignal.aborted) throw error;
        }
      }
      return winner;
    } finally {
      turnSignal.removeEventListener('abort', onTurnAbort);
    }
  }

  private async handleFrameworkEvent(
    event: TurnExecutionEvent,
    params: RunParams,
    turnSignal: AbortSignal,
    turnCtx: TurnContext,
  ): Promise<string | [text: string, image: ModelImageBlock]> {
    if (event.type === 'execution_persistence_failed'
      || event.type === 'execution_invariant_failed') {
      throw event.error;
    }
    if (event.type === 'execution_yielded') {
      throw new Error('Yield events do not carry a terminal completion.');
    }

    try {
      const result = this.canonicalToolResult(event.callId, event.outcome, event.content);
      this.emit(turnCtx, {
        type: 'tool_result',
        callId: event.callId,
        executionId: event.executionId,
        name: event.toolName,
        result: this.toPublicToolResult(result, true),
      });
      if (params.hookProjection.afterToolCall.length > 0) {
        await runAfterToolCall(params.hookProjection.afterToolCall, {
          toolName: event.toolName,
          input: { ...event.input },
          result,
          durationMs: event.durationMs,
          implementationStarted: event.implementationStarted,
          turnId: params.turnId,
          sessionId: params.sessionId,
        }, turnSignal);
      }

      const completion = {
        executionId: event.executionId,
        toolName: event.toolName,
        status: event.outcome,
        content: event.content,
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      };
      await this.hostCompletionDelivery.persist(params.sessionId, completion, params.turnId);
      const text = this.hostCompletionDelivery.render(completion, params.compaction);
      if (event.modelImage && event.toolName === 'read_image' && supportsModelReadImage(params)) {
        return [
          `${text}\nThe next image is the result of tool call ${JSON.stringify(event.callId)}.`,
          event.modelImage,
        ];
      }
      return text;
    } finally {
      this.sessionExecutions.retire(event.executionId);
    }
  }

  private appendHostCompletionBatch(
    messages: ChatMessage[],
    completions: Array<string | [text: string, image: ModelImageBlock]>,
  ): void {
    if (completions.length === 0) return;
    messages.push({
      role: 'user',
      origin: 'host',
      content: completions.every(completion => typeof completion === 'string')
        ? completions.join('\n\n')
        : completions.flatMap<ChatContentBlock>(completion => typeof completion === 'string'
          ? [{ type: 'text', text: completion }]
          : [{ type: 'text', text: completion[0] }, completion[1]]),
    });
    completions.length = 0;
  }

  private canonicalToolResult(
    callId: string,
    outcome: ToolResultOutcome,
    content: string,
  ): CanonicalToolResult {
    return Object.freeze({ callId, outcome, content });
  }

  private maxLlmCallsUnavailableContent(toolName: string): string {
    return `Tool "${toolName}" was not executed because the Model-call limit left no completion call.`;
  }

  private async drainToolFrameworkAfterAbort(
    framework: AsyncToolExecutionFramework,
    params: RunParams,
    turnCtx: TurnContext,
    turnSignal: AbortSignal,
  ): Promise<void> {
    const drainSignal = new AbortController().signal;
    await this.persistTurnAbort(params);
    while (framework.hasUnsettledWork()) {
      const event = await framework.waitForNextEvent(drainSignal);
      if (event.type === 'execution_terminal') {
        await this.handleFrameworkEvent(event, params, turnSignal, turnCtx);
      } else if (event.type !== 'execution_yielded') {
        logger.error('Tool Framework failed while draining an aborted Turn', {
          sessionId: params.sessionId,
          executionId: event.executionId,
          error: event.error.message,
          failureType: event.type,
        });
        return;
      }

    }
  }

  private async persistTurnAbort(params: RunParams): Promise<void> {
    try {
      await this.sessionManager.appendTurnAborted(params.sessionId, params.turnId);
    } catch (error) {
      logger.error('Turn abort could not be persisted', {
        sessionId: params.sessionId,
        turnId: params.turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private toPublicToolResult(
    result: CanonicalToolResult,
    admitted: boolean,
  ): ToolResult {
    const status = result.outcome === 'success'
      ? 'success' as const
      : result.outcome === 'denied'
        ? 'denied' as const
        : result.outcome === 'aborted'
          || result.outcome === 'outcome_unknown'
          || (admitted && result.outcome === 'not_executed')
          ? 'aborted' as const
          : 'error' as const;
    return {
      content: result.content,
      status,
    };
  }

  private async projectRequiredImages(
    content: string | ContentBlock[],
    signal: AbortSignal = new AbortController().signal,
    fromHistory = false,
  ): Promise<string | ChatContentBlock[]> {
    if (typeof content === 'string') return content;
    const projected: ChatContentBlock[] = [];
    for (const block of content) {
      if (fromHistory && block.type === 'image') continue;
      if (block.type === 'image_file') {
        projected.push(await this.readModelImage(block, signal));
        // Keep the reusable local path visible to the Model without persisting image bytes.
        projected.push({ type: 'text', text: `Image file: ${block.path}` });
        continue;
      }
      projected.push(block);
    }
    return projected;
  }

  private async readModelImage(
    reference: ImageFileReference,
    signal: AbortSignal,
  ): Promise<ModelImageBlock> {
    const bytes = await this.sessionManager.readSessionImageFile(reference, signal);
    return prepareModelImage(bytes);
  }

  private projectHistoryBaseline(
    content: string | ContentBlock[],
    candidates?: Map<ChatContentBlock, ModelImageReference>,
  ): string | ChatContentBlock[] {
    if (typeof content === 'string') return content;
    return content.flatMap((block): ChatContentBlock[] => {
      if (block.type === 'image') return [];
      if (block.type !== 'image_file') return [block];
      const placeholder = { type: 'text', text: '[Image omitted from model context.]' } as const;
      candidates?.set(placeholder, block);
      return [placeholder];
    });
  }

  private async selectHistoryImages(options: {
    messages: ChatMessage[];
    candidates: ReadonlyMap<ChatContentBlock, ModelImageReference>;
    previouslySelected: ReadonlyMap<ChatContentBlock, ModelImageBlock>;
    imageUsage: { count: number; bytes: number };
    protocol: string;
    signal: AbortSignal;
    fitsContext: (messages: ChatMessage[]) => boolean;
  }) {
    const {
      messages, candidates, previouslySelected, imageUsage, protocol, fitsContext, signal,
    } = options;
    const projected = [...messages];
    const selected = new Map<ChatContentBlock, ModelImageBlock>();
    const skipped: string[] = [];
    let { count, bytes } = imageUsage;
    const baselineFits = fitsContext(messages);
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (typeof message.content === 'string') continue;
      let content = message.content;
      let insertedPathHints = 0;
      for (const [blockIndex, placeholder] of message.content.entries()) {
        const reference = candidates.get(placeholder);
        if (!reference) continue;
        if (!baselineFits || count >= MODEL_REQUEST_MAX_IMAGES || bytes + 4 > MODEL_REQUEST_MAX_ENCODED_BYTES) {
          skipped.push(this.modelImageReferenceKey(reference));
          continue;
        }
        let image: ModelImageBlock;
        try {
          image = previouslySelected.get(placeholder) ?? await this.readModelImage(reference, signal);
        } catch (error) {
          skipped.push(this.modelImageReferenceKey(reference));
          logger.warn('Unable to project optional history image', {
            imageReference: this.modelImageReferenceKey(reference), error,
          });
          continue;
        }
        const nextBytes = bytes + modelImageEncodedBytes(image, protocol);
        if (nextBytes > MODEL_REQUEST_MAX_ENCODED_BYTES) {
          skipped.push(this.modelImageReferenceKey(reference));
          continue;
        }
        const next = content.slice();
        const projectedIndex = blockIndex + insertedPathHints;
        next[projectedIndex] = image;
        if (reference.type === 'image_file') {
          // Optional replay should retain the path so the Model can reread it later.
          next.splice(projectedIndex + 1, 0, { type: 'text', text: `Image file: ${reference.path}` });
        }
        const previous = projected[index]!;
        projected[index] = { ...message, content: next };
        // Test the projection without invoking any pruning or compaction.
        if (!fitsContext(projected)) {
          projected[index] = previous;
          skipped.push(this.modelImageReferenceKey(reference));
          continue;
        }
        content = next;
        if (reference.type === 'image_file') insertedPathHints++;
        selected.set(placeholder, image);
        count++;
        bytes = nextBytes;
      }
    }
    return { messages: selected.size ? projected : messages, selected, skipped };
  }

  private modelImageReferenceKey(reference: ModelImageReference): string {
    return reference.path;
  }

  private requireModelContent(content: string | ContentBlock[]): string | ChatContentBlock[] {
    if (typeof content === 'string') return content;
    return content.map((block) => {
      // Transcript references are not Provider blocks and must be projected before replay.
      if (block.type === 'image_file') {
        throw new Error('Session image file has not been projected for model input.');
      }
      return block;
    });
  }

  /** Extract plain text from content blocks. */
  private extractText(content: ChatContentBlock[]): string {
    return content
      .filter((b): b is Extract<ChatContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');
  }

  private async prepareAndAppendInjectedMessages(
    params: RunParams,
    targetMessages: ChatMessage[],
    claimed: SessionInput[],
    pendingSteering?: Map<string, ChatMessage>,
  ): Promise<void> {
    try {
      const users = claimed.filter((item): item is SteeringMessage => !('kind' in item));
      const preparedUsers = params.prepareSteeringMessages && users.length > 0
        ? await params.prepareSteeringMessages(users)
        : users;
      const hasHost = claimed.some(item => 'kind' in item);
      if (hasHost && preparedUsers.length !== users.length) {
        throw new Error('Steering preparation must preserve the number of claimed user messages.');
      }
      let nextUser = 0;
      const prepared = hasHost
        ? claimed.map(item => 'kind' in item ? item : preparedUsers[nextUser++]!)
        : preparedUsers;
      await this.appendInjectedMessages(params, targetMessages, prepared, pendingSteering);
    } catch (error) {
      // Claimed but unpersisted completions must remain eligible for recovery.
      for (const item of claimed) {
        if ('kind' in item) this.sessionExecutions.retire(item.completion.executionId);
      }
      throw error;
    }
  }

  private async appendInjectedMessages(
    params: RunParams,
    targetMessages: ChatMessage[],
    injectedMessages: SessionInput[],
    pendingSteering?: Map<string, ChatMessage>,
  ): Promise<void> {
    const batch: Array<
      | { kind: 'user'; persisted: Omit<SteeringMessage, 'userPrompt'>; modelMessage: ChatMessage }
      | { kind: 'host'; completion: HostTaskCompletion; modelMessage: ChatMessage }
    > = [];
    for (const injected of injectedMessages) {
      if ('kind' in injected) {
        batch.push({
          kind: 'host', completion: injected.completion,
          modelMessage: {
            role: 'user', origin: 'host',
            content: this.hostCompletionDelivery.render(injected.completion, params.compaction),
          },
        });
        continue;
      }
      const { reasoning, messageId, userPrompt, ...message } = injected;
      if (message.origin === 'host') {
        throw new TypeError('Trusted Host messages cannot enter through steering injection.');
      }
      const content = await this.projectRequiredImages(
        userPrompt ?? message.content,
        params.signal ?? new AbortController().signal,
      );
      batch.push({ kind: 'user', persisted: { ...message, reasoning, messageId }, modelMessage: { ...message, content } });
      assertModelImageBudget([...targetMessages, ...batch.map(entry => entry.modelMessage)], params.resolvedModel.protocol);
    }
    if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    for (const item of batch) {
      if (item.kind === 'host') {
        await this.hostCompletionDelivery.consume(params.sessionId, item.completion);
        targetMessages.push(item.modelMessage);
        continue;
      }
      const { persisted, modelMessage } = item;
      const { reasoning, messageId, role, content } = persisted;
      const record = await this.sessionManager.appendMessage(params.sessionId, {
        turnId: params.turnId,
        ...(messageId === undefined ? {} : { messageId }),
        role,
        content,
        ...(reasoning === undefined ? {} : { reasoning }),
      });
      targetMessages.push(modelMessage);
      pendingSteering?.set(record.id, modelMessage);
    }
  }

  /**
  * Emit an AgentEvent with explicit Turn context so nested and concurrent runs
  * are tagged independently without instance-level current-run state.
   */
  private emit(turnCtx: TurnContext, event: AgentEventInput): void {
    if (!this.onEvent) return;
    const correlated = event.type === 'run_start'
      || event.type === 'run_end'
      || event.type === 'error';
    this.onEvent({
      ...event,
      sessionId: turnCtx.sessionId,
      turnId: turnCtx.turnId,
      ...(correlated ? { requestId: turnCtx.requestId } : {}),
    } as AgentEvent);
  }
}

/**
 * Internal emit input with event identity omitted. The distributive conditional
 * retains each variant's discriminator; emit injects identity from TurnContext.
 */
type AgentEventInput = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, 'sessionId' | 'turnId' | 'requestId'>
    : never
  : never;
