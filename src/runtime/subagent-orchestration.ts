import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AgentExecutionFailure } from '../core/runner/index.js';
import type { AgentEvent, RunParams } from '../core/runner/index.js';
import { ModelResolutionError } from '../core/model-resolution/index.js';
import { ModelResolver, type ModelReference } from '../core/model-resolution/index.js';
import type { RegistrySnapshot } from '../core/registry/index.js';
import type { SessionManager } from '../core/session/SessionManager.js';
import { isCanonicalSessionId } from '../core/session/store.js';
import { resolveSubagentCapabilities } from '../core/subagent/capabilities.js';
import { deriveSubagentRequestRequirements } from '../core/subagent/request-requirements.js';
import type {
  SubagentDelegationPort,
  SubagentTerminalFailure,
  SubagentTerminalResult,
} from '../core/subagent/types.js';
import type { PreparedSubagentExecution, SubagentExecutor } from '../core/subagent/SubagentExecutor.js';
import type { ResolvedModel } from '../core/model-resolution/index.js';
import type { ToolAuthorizationPort } from '../core/tools/authorization.js';
import type { FilesystemPlan } from '../builtins/tools/environment/index.js';
import type { RootUserAuthorization } from './policy/smart-approval.js';
import type { ContextFile } from '../core/agent-context/types.js';
import { Logger } from '../platform/logger/index.js';
import type { SkillSummary } from '../core/skills/index.js';
import type { MessageRouteContext } from './scheduling/queue-types.js';
import type {
  CurrentCallApprovalCapability,
  SessionPermissionMode,
  SessionPermissionState,
} from '../core/approval/index.js';
import type { SandboxTurnRuntime } from './types.js';

const log = Logger.get('SubagentOrchestration');

export interface ActiveParentTurn {
  readonly requestId: string;
  readonly sessionId: string;
  readonly depth: number;
  readonly turnId: string;
  readonly rootTurnId: string;
  readonly signal: AbortSignal;
  readonly retainExecutionGeneration?: RunParams['retainExecutionGeneration'];
  readonly sandboxRuntime: SandboxTurnRuntime;
  readonly skills: readonly string[];
  readonly resolveFilesystemPlan?: () => Promise<FilesystemPlan | undefined>;
  readonly effectiveReference: ModelReference;
  readonly contextFiles: readonly ContextFile[];
  readonly registrySnapshot: RegistrySnapshot;
  readonly approvalCapability: CurrentCallApprovalCapability;
  readonly getSessionPermissionMode: () => SessionPermissionMode;
  readonly getPermissionState?: () => SessionPermissionState;
  readonly getUserAuthorization?: () => RootUserAuthorization | undefined;
  readonly appendUserAuthorization?: (content: RootUserAuthorization['request']) => void;
  readonly canRequestToolApproval?: () => boolean;
  registerChild(): () => void;
}

export function resolveActiveExchangeDirectory(
  agentHome: string,
  activeParents: ReadonlyMap<string, ActiveParentTurn>,
  execution: Pick<ActiveParentTurn, 'sessionId' | 'turnId'>,
): string | undefined {
  const turn = activeParents.get(execution.turnId);
  if (!turn || turn.sessionId !== execution.sessionId || turn.signal.aborted) return undefined;
  const root = activeParents.get(turn.rootTurnId);
  if (!root || root.depth !== 0 || root.requestId !== turn.requestId
    || root.signal.aborted || !isCanonicalSessionId(root.sessionId)) return undefined;
  return join(agentHome, 'work', root.sessionId, 'files', 'exchange');
}

export interface CreateSubagentDelegationPortParams {
  readonly activeParents: Map<string, ActiveParentTurn>;
  readonly routeContextByTurn: Map<string, MessageRouteContext>;
  readonly sessionManager: SessionManager;
  readonly captureExecutionPolicy: () => {
    readonly maxSubagentDepth: number;
    readonly maxLlmCallsPerTurn?: number;
  };
  readonly executor: SubagentExecutor;
  readonly captureSkills?: (agentId: string) => readonly string[];
  readonly getSkillsCatalog?: (names: readonly string[]) => Promise<readonly SkillSummary[]>;
  readonly onEvent: (event: AgentEvent) => void | Promise<void>;
  readonly createToolAuthorization?: (
    execution: PreparedSubagentExecution,
    model: ResolvedModel,
    parent: ActiveParentTurn,
  ) => ToolAuthorizationPort;
}

export class SubagentDelegationRejected extends Error {
  readonly kind = 'subagent_delegation_rejected' as const;
}

export function createSubagentDelegationPort(
  params: CreateSubagentDelegationPortParams,
): SubagentDelegationPort {
  return {
    async delegate(request): Promise<SubagentTerminalResult> {
      const parent = params.activeParents.get(request.parent.turnId);
      if (
        !parent
        || parent.sessionId !== request.parent.sessionId
        || parent.signal !== request.parentSignal
        || parent.signal.aborted
        || request.signal.aborted
      ) {
        throw new SubagentDelegationRejected('Subagent requires an active matching Parent Turn.');
      }

      const executionPolicy = params.captureExecutionPolicy();
      const skills = Object.freeze([...(params.captureSkills?.(request.profile.id) ?? [])]);
      const childDepth = parent.depth + 1;
      if (childDepth > executionPolicy.maxSubagentDepth) {
        throw new SubagentDelegationRejected(`Cannot spawn subagent: depth limit (maxDepth=${executionPolicy.maxSubagentDepth}) reached.`);
      }
      const capabilities = resolveSubagentCapabilities(childDepth, executionPolicy.maxSubagentDepth);
      const startedAt = Date.now();
      const releaseChild = parent.registerChild();
      const runId = randomUUID();
      const childTurnId = randomUUID();
      const childSessionId = randomUUID();
      const eventIdentity = {
        requestId: parent.requestId,
        runId,
        sessionId: childSessionId,
        turnId: childTurnId,
        depth: childDepth,
        subagentType: request.profile.id,
        lifecycle: 'blocking' as const,
        callerSessionId: parent.sessionId,
        parentTurnId: parent.turnId,
        parentToolUseId: request.parent.toolUseId,
      };

      let routeRegistered = false;
      let preparingRegistered = false;
      let transcriptAcquired = false;
      let presentationAttempted = false;
      let presentationStarted = false;
      let childRegistered = false;
      let result: SubagentTerminalResult | undefined;

      try {
        params.sessionManager.registerPreparingSubagentSession({
          sessionId: childSessionId,
          callerSessionId: parent.sessionId,
          createdAt: startedAt,
        });
        preparingRegistered = true;
        presentationAttempted = true;
        await params.sessionManager.beginSubagentPresentation(eventIdentity);
        presentationStarted = true;
        params.onEvent({ type: 'subagent_start', ...eventIdentity });

        const parentRoute = params.routeContextByTurn.get(parent.turnId);
        if (parentRoute) {
          params.routeContextByTurn.set(childTurnId, parentRoute);
          routeRegistered = true;
        }

        await params.sessionManager.createTransientSubagentTranscript({
          sessionId: childSessionId,
          callerSessionId: parent.sessionId,
          createdAt: startedAt,
        });
        preparingRegistered = false;
        transcriptAcquired = true;
        throwIfAborted(request.signal);

        const prepared = await params.executor.prepare({
          requestId: parent.requestId,
          profile: request.profile,
          description: request.description,
          prompt: request.prompt,
          parentContextFiles: parent.contextFiles,
          childDepth,
          canSpawn: capabilities.canSpawn,
          childSessionId,
          childTurnId,
          maxLlmCallsPerTurn: executionPolicy.maxLlmCallsPerTurn,
          signal: request.signal,
          retainExecutionGeneration: parent.retainExecutionGeneration,
          toolProjection: parent.registrySnapshot.tools,
          hookProjection: parent.registrySnapshot.hooks,
          approvalCapability: parent.approvalCapability,
          getSessionPermissionMode: parent.getSessionPermissionMode,
          canRequestToolApproval: parent.canRequestToolApproval,
          getAvailableSkills: async () => skills.length ? await params.getSkillsCatalog?.(skills) ?? [] : [],
        });
        throwIfAborted(request.signal);

        const requirements = deriveSubagentRequestRequirements({
          message: prepared.message,
          tools: prepared.tools,
        });
        const reference = request.profile.model === 'inherit'
          ? parent.effectiveReference
          : request.profile.model;
        const resolvedModel = await new ModelResolver(parent.registrySnapshot.providers).resolve({
          reference,
          referenceSource: 'native',
          request: requirements,
          policy: {},
        }, request.signal);
        throwIfAborted(request.signal);

        params.activeParents.set(childTurnId, {
          ...parent,
          sessionId: childSessionId,
          turnId: childTurnId,
          depth: childDepth,
          signal: request.signal,
          skills,
          effectiveReference: resolvedModel.identity,
          contextFiles: prepared.contextFiles,
          registerChild: () => parent.registerChild(),
        });
        childRegistered = true;
        const runResult = params.createToolAuthorization
          ? await params.executor.execute(prepared, resolvedModel, params.createToolAuthorization(prepared, resolvedModel, parent))
          : await params.executor.execute(prepared, resolvedModel);
        const outcome: SubagentTerminalResult['outcome'] = runResult.stopReason === 'aborted'
          ? 'aborted'
          : runResult.stopReason === 'max_llm_calls'
            ? 'max_llm_calls'
            : 'ok';
        result = {
          runId,
          sessionId: childSessionId,
          turnId: childTurnId,
          text: runResult.text,
          outcome,
          usage: runResult.usage,
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        if (presentationAttempted && !presentationStarted) throw error;
        const aborted = isAbortError(error, request.signal);
        const failure = aborted ? undefined : classifyFailure(error);
        result = {
          runId,
          sessionId: childSessionId,
          turnId: childTurnId,
          text: '',
          outcome: aborted ? 'aborted' : 'error',
          ...(failure ? { failure } : {}),
          usage: error instanceof AgentExecutionFailure
            ? error.usage
            : { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - startedAt,
        };
      } finally {
        const terminal = result ?? {
          runId,
          sessionId: childSessionId,
          turnId: childTurnId,
          text: '',
          outcome: 'error' as const,
          failure: { phase: 'setup' as const, message: 'Subagent failed before completion.' },
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: Date.now() - startedAt,
        };
        try {
          if (presentationStarted) {
            await params.sessionManager.endSubagentPresentation({
              ...eventIdentity,
              outcome: terminal.outcome,
              ...(terminal.failure ? { failure: terminal.failure } : {}),
              usage: terminal.usage,
              durationMs: terminal.durationMs,
            });
            try {
              await params.onEvent({
                type: 'subagent_end',
                ...eventIdentity,
                outcome: terminal.outcome,
                ...(terminal.failure ? { failure: terminal.failure } : {}),
                usage: terminal.usage,
                durationMs: terminal.durationMs,
              });
            } catch (error) {
              log.warn('child terminal event delivery failed', {
                sessionId: childSessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } finally {
          if (childRegistered) params.activeParents.delete(childTurnId);

          if (routeRegistered) {
            try {
              params.routeContextByTurn.delete(childTurnId);
            } catch (error) {
              log.warn('child route cleanup failed', {
                sessionId: childSessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          if (preparingRegistered) {
            params.sessionManager.clearPreparingSubagentSession(childSessionId);
          }
          if (transcriptAcquired) {
            try {
              await params.sessionManager.retainTransientSubagentTranscript(
                childSessionId,
                terminal.outcome,
              );
            } catch (error) {
              log.warn('child Transcript retention failed', {
                sessionId: childSessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          params.sessionManager.clearSubagentPresentation(childSessionId);
          releaseChild();
        }
      }

      return result;
    },
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

function classifyFailure(error: unknown): SubagentTerminalFailure {
  if (error instanceof ModelResolutionError) {
    return {
      phase: 'resolution',
      category: error.category,
      message: error.message,
    };
  }
  if (error instanceof AgentExecutionFailure) {
    return { phase: 'execution', message: error.message };
  }
  return {
    phase: 'setup',
    message: error instanceof Error ? error.message : String(error),
  };
}
