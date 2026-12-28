import { Buffer } from 'node:buffer';
import { TOOL_CTL_NAME, parseToolControlOperation } from '../../tools/tool-control.js';
import type { Tool } from '../../tools/types.js';
import type { SessionExecution, SessionExecutions } from './session-executions.js';

const SNAPSHOT_LIMIT = 15_000;
const SNAPSHOT_MARKER = '\n[Host truncated snapshot content]\n';

function boundSnapshot(raw: string): NonNullable<SessionExecution['snapshotCopy']> {
  const truncated = raw.length > SNAPSHOT_LIMIT;
  let content = raw;
  if (truncated) {
    let headEnd = 10_000;
    const lastHeadUnit = raw.charCodeAt(headEnd - 1);
    if (lastHeadUnit >= 0xd800 && lastHeadUnit <= 0xdbff) headEnd--;
    let tailStart = raw.length - Math.min(5_000, SNAPSHOT_LIMIT - headEnd - SNAPSHOT_MARKER.length);
    const firstTailUnit = raw.charCodeAt(tailStart);
    if (firstTailUnit >= 0xdc00 && firstTailUnit <= 0xdfff) tailStart++;
    content = raw.slice(0, headEnd) + SNAPSHOT_MARKER + raw.slice(tailStart);
  }
  // Materialize the bounded string without retaining a provider's larger backing string.
  const copy = Buffer.from(content, 'utf16le').toString('utf16le');
  return truncated ? { content: copy, contentTruncated: true } : { content: copy };
}

function readSnapshot(entry: SessionExecution) {
  if (entry.terminalCandidate) return entry.snapshotCopy;
  if (!entry.snapshotProvider || entry.promiseSettled) return undefined;
  let raw: unknown;
  try {
    raw = entry.snapshotProvider();
  } catch {
    return { contentError: 'Snapshot provider threw an error.' };
  }
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return { contentError: 'Snapshot provider returned a non-string value.' };
  const copy = boundSnapshot(raw);
  if (!entry.retired) entry.snapshotCopy = copy;
  return copy;
}

function isAddressable(entry: SessionExecution, sessionId: string): boolean {
  return entry.sessionId === sessionId && !entry.admissionPending && !entry.retired;
}

export function createToolControl(
  executions: SessionExecutions,
  isAwaitingDecision: (sessionId: string, executionId: string) => boolean,
  reportCancellationFailure: (failure: { sessionId: string; executionId: string; error: string }) => void,
): Tool['execute'] {
  function lookup(sessionId: string, executionId: string): SessionExecution | undefined {
    const entry = executions.get(executionId);
    return entry && isAddressable(entry, sessionId) ? entry : undefined;
  }

  function liveStatus({ sessionId, executionId, cancellationReason }: SessionExecution) {
    return !cancellationReason && isAwaitingDecision(sessionId, executionId) ? 'waiting_approval' : 'active';
  }

  return async (input, { sessionId }) => {
    const operation = parseToolControlOperation(input);
    switch (operation.op) {
      case 'invalid':
        throw new Error(`Invalid tool_ctl admission: ${operation.message}`);
      case 'list': {
        const entries = executions.entries()
          .filter(entry => isAddressable(entry, sessionId) && entry.call.toolName !== TOOL_CTL_NAME
            && !entry.terminalCandidate && !entry.promiseSettled)
          .map(entry => ({
            executionId: entry.executionId,
            toolName: entry.call.toolName,
            status: liveStatus(entry),
          }));
        return { outcome: 'success', content: JSON.stringify({ executions: entries }) };
      }
      case 'abort': {
        const results = await Promise.all(operation.executionIds.map(async executionId => {
          const entry = lookup(sessionId, executionId);
          if (!entry) return { executionId, reason: 'unavailable' };
          if (entry.terminalCandidate || entry.promiseSettled || entry.cancellationReason) return undefined;
          try {
            await entry.cancel('tool_ctl');
            return undefined;
          } catch (error) {
            reportCancellationFailure({
              sessionId, executionId, error: error instanceof Error ? error.message : String(error),
            });
            return { executionId, reason: 'internal_error' };
          }
        }));
        return {
          outcome: 'success',
          content: JSON.stringify({ notAccepted: results.filter(result => result !== undefined) }),
        };
      }
      case 'snapshot': {
        const { executionId } = operation;
        const entry = lookup(sessionId, executionId);
        if (!entry) return { outcome: 'failed', content: JSON.stringify({ executionId, reason: 'unavailable' }) };
        const status = entry.terminalCandidate?.outcome ?? liveStatus(entry);
        return { outcome: 'success', content: JSON.stringify({ executionId, status, ...readSnapshot(entry) }) };
      }
    }
  };
}
