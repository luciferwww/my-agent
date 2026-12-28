import type { SessionManager } from '../session/SessionManager.js';
import type { ToolExecutionAcceptedRecord } from '../session/types.js';
import type { HostTaskCompletion } from '../tools/execution.js';
import { renderHostTaskCompletion } from '../model-invocation/index.js';
import { DEFAULT_COMPACTION_CONFIG, type CompactionConfig } from './compaction-config.js';
import type { SessionExecutions } from './async-tools/session-executions.js';

/**
 * Owns Host completion consumption: resolving the append Turn, rendering with
 * the shared compaction fallback, and retiring consumed records so transcript
 * recovery can reconstruct completions that were never persisted.
 */
export class HostCompletionDelivery {
  constructor(
    private readonly sessionManager: SessionManager,
    private readonly sessionExecutions: SessionExecutions,
  ) {}

  render(completion: HostTaskCompletion, compaction?: CompactionConfig): string {
    return renderHostTaskCompletion(completion, compaction ?? DEFAULT_COMPACTION_CONFIG);
  }

  /**
   * Append a completion. Callers without an active Turn (Host-origin Turns and
   * claimed steering items) omit `turnId` so the accepting Turn recorded in the
   * transcript is used instead.
   */
  async persist(sessionId: string, completion: HostTaskCompletion, turnId?: string): Promise<void> {
    const resolvedTurnId = turnId ?? this.acceptedTurnId(sessionId, completion);
    await this.sessionManager.appendHostTaskCompletion(sessionId, {
      turnId: resolvedTurnId,
      completion,
    });
  }

  /** Persist and retire in `finally`, leaving failed appends to transcript recovery. */
  async consume(sessionId: string, completion: HostTaskCompletion, turnId?: string): Promise<void> {
    try {
      await this.persist(sessionId, completion, turnId);
    } finally {
      this.sessionExecutions.retire(completion.executionId);
    }
  }

  private acceptedTurnId(sessionId: string, completion: HostTaskCompletion): string {
    const accepted = this.sessionManager.getAsyncToolRecords(sessionId).find(
      (record): record is ToolExecutionAcceptedRecord => (
        record.type === 'tool_execution_accepted' && record.executionId === completion.executionId
      ),
    );
    if (!accepted) throw new Error(`Host completion "${completion.executionId}" has no accepted execution.`);
    return accepted.turnId;
  }
}
