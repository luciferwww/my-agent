import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CurrentCallApprovalCapability } from '../../core/approval/index.js';
import type {
  ToolAuthorizationEvaluationPort,
  ToolAuthorizationPort,
  ToolAuthorizationAssessment,
} from '../../core/tools/authorization.js';
import {
  authorizationCancellationResult,
  captureToolAuthorizationRequest,
  ToolAuthorizationError,
  type AuthorizationResult,
  type ToolAuthorizationOperation,
} from '../../core/tools/operation-authorization.js';
import type { SessionManager } from '../../core/session/SessionManager.js';
import { Logger } from '../../platform/logger/index.js';
import type { FilesystemPlan } from '../../builtins/tools/environment/common/filesystem-plan.js';
import {
  createFilesystemPolicy, FilesystemPolicyDeniedError, pathIdentity,
} from '../../builtins/tools/environment/common/filesystem-policy.js';

const log = Logger.get('ToolAuthorization');

export function createToolAuthorizationPort(options: {
  readonly evaluator: ToolAuthorizationEvaluationPort;
  readonly approval: CurrentCallApprovalCapability;
  readonly canRequestApproval: () => boolean;
  readonly sessionManager: Pick<SessionManager, 'appendToolAuthorizationRequest' | 'finalizeToolAuthorization'>;
  readonly resolveFilesystemPlan?: () => Promise<FilesystemPlan | undefined>;
}): ToolAuthorizationPort {
  return {
    evaluate: (call, signal) => options.evaluator.evaluate(call, signal),
    getReviewerUsage: () => options.evaluator.getReviewerUsage(),
    async authorize(call, request, signal) {
      const requestId = randomUUID();
      let humanRequested = false;
      let scopeRecorded = false;
      const finalization: { result?: AuthorizationResult } = {};
      const checkCancellation = () => {
        if (!signal.aborted) return;
        const result = authorizationCancellationResult(signal);
        throw new ToolAuthorizationError(requestId, result.code, result.message);
      };
      const finish = async (result: AuthorizationResult, isCurrent: () => boolean, rejecting = false) => {
        const finalized = await options.sessionManager.finalizeToolAuthorization(call.sessionId, {
          requestId, executionId: call.executionId,
        }, record => {
          if (rejecting) {
            if (signal.aborted) result = authorizationCancellationResult(signal);
          } else {
            checkCancellation();
            if (!isCurrent()) return false;
          }
          const commit = (actual = result) => {
            record(actual);
            finalization.result = actual;
          };
          if (humanRequested && !options.approval.complete(requestId, result, commit)) {
            if (result.code === 'approved') {
              throw new ToolAuthorizationError(requestId, 'aborted', 'Authorization request is no longer active.');
            }
            commit();
          } else if (!humanRequested) {
            commit();
          }
          return true;
        });
        if (!finalized) return undefined;
        const actual = finalization.result;
        if (!actual) throw new Error('Authorization finalization produced no result.');
        log.info('Tool authorization finalized', {
          requestId, executionId: call.executionId, code: actual.code,
          ...(actual.code === 'approved' ? { source: actual.source } : {}),
        });
        return actual;
      };
      const release = () => {
        const result = finalization.result;
        if (!result) throw new Error('Authorization finalization produced no result.');
        if (result.code !== 'approved') {
          throw new ToolAuthorizationError(requestId, result.code, result.message);
        }
      };
      try {
        checkCancellation();
        const snapshot = captureToolAuthorizationRequest(request, requestId);
        if (snapshot.operations.some(operation => operation.action === 'tool_call'
          && !isDeepStrictEqual(operation.input, call.input))) {
          throw new ToolAuthorizationError(
            requestId, 'invalid_request', 'Opaque operation input must match the complete effective Tool input.',
          );
        }
        const bound = { ...call, operations: snapshot.operations };
        // Record scope before any release; it is not an approval fact.
        await options.sessionManager.appendToolAuthorizationRequest(call.sessionId, {
          requestId, executionId: call.executionId, operations: snapshot.operations,
        });
        scopeRecorded = true;
        checkCancellation();
        const checkFilesystem = async () => {
          if (!options.resolveFilesystemPlan || !snapshot.operations.some(operation =>
            operation.action === 'read' || operation.action === 'write')) return;
          try {
            await assertFilesystemOperations(await options.resolveFilesystemPlan(), snapshot.operations);
          } catch (error) {
            if (!(error instanceof FilesystemPolicyDeniedError)) throw error;
            throw new ToolAuthorizationError(requestId, 'policy_denied', error.message, { cause: error });
          }
          checkCancellation();
        };

        for (;;) {
          const assessment = await new Promise<ToolAuthorizationAssessment>((resolve, reject) => {
            const onAbort = () => {
              signal.removeEventListener('abort', onAbort);
              const result = authorizationCancellationResult(signal);
              reject(new ToolAuthorizationError(requestId, result.code, result.message));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            Promise.resolve().then(async () => {
              checkCancellation();
              await checkFilesystem();
              return options.evaluator.evaluate(bound, signal);
            }).then(result => {
              signal.removeEventListener('abort', onAbort);
              resolve(result);
            }, error => {
              signal.removeEventListener('abort', onAbort);
              reject(error);
            });
          });
          checkCancellation();
          if (!assessment.isCurrent()) continue;
          if (assessment.kind === 'blocked') {
            if (!await finish({
              code: assessment.outcome === 'denied' ? 'policy_denied' : 'failed',
              message: assessment.reason,
            }, assessment.isCurrent)) continue;
            return release();
          }
          if (assessment.kind === 'allow') {
            const source = assessment.authorization.source;
            if (!await finish({
              code: 'approved', source,
              ...(assessment.authorization.reason === undefined ? {} : { message: assessment.authorization.reason }),
            }, assessment.isCurrent)) continue;
            return release();
          }
          const reason = assessment.kind === 'review_failed' ? assessment.message : assessment.reason;
          if (!options.canRequestApproval()) {
            if (!await finish({
              code: 'approval_unavailable',
              message: reason ?? 'No eligible Channel can receive this authorization request.',
            }, assessment.isCurrent)) continue;
            return release();
          }
          humanRequested = true;
          const candidate = await options.approval.request({
            id: requestId, sessionId: call.sessionId, turnId: call.turnId,
            callId: call.callId, executionId: call.executionId, toolName: call.toolName,
            operations: snapshot.operations,
            ...(reason === undefined ? {} : { reason }),
          }, signal);
          checkCancellation();
          if (candidate.code === 'approved' && !assessment.isCurrent()) continue;
          if (candidate.code === 'approved') await checkFilesystem();
          if (!await finish(candidate, candidate.code === 'approved' ? assessment.isCurrent : () => true)) continue;
          return release();
        }
      } catch (cause) {
        if (finalization.result && finalization.result.code !== 'approved') {
          if (cause instanceof ToolAuthorizationError) throw cause;
          throw new ToolAuthorizationError(requestId, finalization.result.code, finalization.result.message, { cause });
        }
        let error = signal.aborted
          ? (() => {
            const result = authorizationCancellationResult(signal);
            return new ToolAuthorizationError(requestId, result.code, result.message, { cause });
          })()
          : cause instanceof ToolAuthorizationError ? cause
            : new ToolAuthorizationError(requestId, 'failed', 'Tool authorization processing failed.', { cause });
        if (scopeRecorded && !finalization.result) {
          try {
            const result = await finish({ code: error.code, message: error.message }, () => true, true);
            if (result && result.code !== 'approved') {
              error = new ToolAuthorizationError(requestId, result.code, result.message, { cause });
            }
          } catch (recordingError) {
            log.error('Authorization final result could not be recorded', {
              requestId, executionId: call.executionId,
              error: recordingError instanceof Error ? recordingError.message : String(recordingError),
            });
          }
        }
        if (humanRequested && !finalization.result) options.approval.complete(requestId, { code: error.code, message: error.message });
        log.warn('Tool authorization rejected', {
          requestId, executionId: call.executionId, code: error.code,
        });
        throw error;
      }
    },
  };
}

async function assertFilesystemOperations(plan: FilesystemPlan | undefined, operations: readonly ToolAuthorizationOperation[]) {
  const policy = createFilesystemPolicy(plan);
  if (!policy) return;
  for (const operation of operations) {
    if (operation.action === 'read') {
      for (const target of operation.targets) await policy.assert(target.path, 'read');
    } else if (operation.action === 'write') {
      // Earlier deletions in the batch can replace a link with an ordinary entry.
      const removed = new Set<string>();
      const target = (path: string) => removed.has(pathIdentity(path)) ? 'entry' : 'follow';
      for (const file of operation.files) {
        if (file.operation === 'delete') {
          await policy.assert(file.path, 'write', 'entry');
          removed.add(pathIdentity(file.path));
        } else if (file.operation === 'edit' && file.moveTo) {
          await policy.assert(file.path, 'read', target(file.path));
          await policy.assert(file.path, 'write', 'entry');
          await policy.assertWrite(file.moveTo, target(file.moveTo));
          removed.add(pathIdentity(file.path));
        } else if (file.operation === 'create') {
          await policy.assertWrite(file.path, target(file.path));
        } else {
          await policy.assert(file.path, 'write', target(file.path));
        }
      }
    }
  }
}

export function formatAuthorizationSummary(operations: readonly ToolAuthorizationOperation[]): string {
  const labels = { exec: 'Execute', read: 'Read', write: 'Write', webfetch: 'Fetch', tool_call: 'Call' };
  return operations.map(operation => {
    const target = operation.action === 'exec' ? operation.command
      : operation.action === 'read' ? operation.targets.map(item => item.path).join(', ')
        : operation.action === 'write' ? operation.files.map(item => (
          item.operation === 'edit' && item.moveTo ? `${item.path} -> ${item.moveTo}` : item.path
        )).join(', ')
          : operation.action === 'webfetch' ? operation.url : JSON.stringify(operation.input);
    return `${labels[operation.action]}: ${target}`;
  }).join('\n');
}
