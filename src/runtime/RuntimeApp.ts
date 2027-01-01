import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type {
  AgentEvent,
  ExecutionCancellationFailure,
  SessionInput,
  SteeringMessage,
} from '../core/runner/index.js';
import {
  normalizeReasoningPreference,
  ReasoningPreferenceValidationError,
  findModelInvocationError,
} from '../core/model-invocation/index.js';
import type {
  ChatContentBlock,
  ModelInvocationDiagnostics,
  ResolvedReasoningPolicy,
} from '../core/model-invocation/index.js';
import type {
  SessionEntry,
  SessionHistoryPage,
  SessionHistoryQuery,
  ResolvedSession,
} from '../core/session/index.js';
import { SessionWorkDirectoryError } from '../core/session/index.js';
import type {
  ModelReference,
  ReasoningCapabilities,
  ResolvedModel,
} from '../core/model-resolution/index.js';
import {
  ModelResolutionError,
  ModelResolver,
  normalizeModelReference,
  readProviderModelCatalog,
} from '../core/model-resolution/index.js';
import { resolveInputTokenBudget } from '../core/runner/context/input-budget.js';
import { TurnInteractionManager } from './turn-interaction/index.js';
import type {
  ApprovalInteractionRequest,
  ApprovalRequest,
  ChannelRunRequest,
  ChannelCompletion,
  ChannelCompletionObserver,
  ChannelRuntimeBinding,
  TurnInteractionResponse,
} from '../core/channel/index.js';
import { ChannelOperationError } from '../core/channel/index.js';
import { Logger } from '../platform/logger/index.js';
import { loadContextFiles } from '../core/agent-context/index.js';
import type { ContextFile } from '../core/agent-context/types.js';
import { storeInboundMessage } from '../core/media/attachment-pipeline.js';
import type { ContentBlock } from '../core/session/types.js';
import type { HostTaskCompletion } from '../core/tools/execution.js';
import { classifyRuntimeError, createRuntimeError } from './errors.js';
import {
  buildRuntimeHandle,
  type RuntimeApplicationKernel,
  type RuntimeApplicationKernelInput,
} from './composition/runtime-builder.js';
import type { ModelCatalogSnapshot, RuntimeHandle } from './composition/runtime-composition.js';
import type {
  RuntimeSnapshotAccess,
  SharedRuntimeGenerationPin,
} from './composition/composition-coordinator.js';
import { shareRuntimeGenerationPin } from './composition/composition-coordinator.js';
import { buildSystemPromptParams } from './prompt-factory.js';
import { summarizeAssembled } from './summarize-assembled.js';
import {
  RequestCompletionGate,
  type RequestTerminal,
} from './scheduling/request-completion-gate.js';
import {
  RuntimeDeadlineBudget,
  createSystemRuntimeDeadlineDriver,
  resolveRuntimeDeadlinePolicy,
} from './runtime-deadline.js';
import type { CurrentCallApprovalCapability } from '../core/approval/index.js';
import type {
  SessionPermissionMode,
  SessionPermissionState,
} from '../core/approval/index.js';
import { SessionCoordinator } from './session/SessionCoordinator.js';
import { SessionPermissionRegistry } from './session/SessionPermissionRegistry.js';
import { PendingSessionRegistry } from './session/PendingSessionRegistry.js';
import { SessionMessageScheduler } from './scheduling/session-message-scheduler.js';
import { isSandboxModeEnabled } from '../builtins/tools/environment/index.js';
import { prepareSandboxRuntimeForTurn } from './composition/sandbox-runtime.js';
import type { ActiveParentTurn } from './subagent-orchestration.js';
import { createRootUserAuthorization, createToolAuthorizationEvaluator } from './policy/smart-approval.js';
import { createToolAuthorizationPort, formatAuthorizationSummary } from './policy/tool-authorization.js';
import { discoverSkills } from '../core/skills/index.js';
import {
  collectAvailableSubagents,
} from '../core/subagent/index.js';
import type { AvailableSubagentEntry } from '../core/subagent/index.js';
import type {
  MessageRouteContext,
  QueuedSessionMessage,
  QueuedUserMessage,
} from './scheduling/queue-types.js';
import type {
  RunTurnParams,
  RunTurnResult,
  RuntimeAppOptions,
  RuntimeErrorInfo,
  RuntimeErrorScope,
  RuntimeEvent,
  RuntimeLifecyclePhase,
  RuntimeLifecycleState,
  RuntimeResourceSet,
  RuntimeShutdownReport,
} from './types.js';

const log = Logger.get('RuntimeApp');
const interactionLog = Logger.get('TurnInteractionManager');

interface ModelInvocationOperatorDiagnostics {
  readonly providerId: string;
  readonly httpStatus?: number;
  readonly providerErrorType?: string;
  readonly providerErrorCode?: string;
  readonly providerMessage?: string;
  readonly requestId?: string;
  readonly request: Readonly<
    Omit<ModelInvocationDiagnostics['request'], 'model'>
    & { readonly model: string }
  >;
}

function projectModelInvocationDiagnostics(
  diagnostics: ModelInvocationDiagnostics | undefined,
): ModelInvocationOperatorDiagnostics | undefined {
  if (!diagnostics) return undefined;
  return Object.freeze({
    providerId: diagnostics.providerId,
    ...(diagnostics.httpStatus === undefined ? {} : { httpStatus: diagnostics.httpStatus }),
    ...(diagnostics.providerErrorType === undefined
      ? {}
      : { providerErrorType: diagnostics.providerErrorType }),
    ...(diagnostics.providerErrorCode === undefined
      ? {}
      : { providerErrorCode: diagnostics.providerErrorCode }),
    ...(diagnostics.providerMessage === undefined
      ? {}
      : { providerMessage: diagnostics.providerMessage }),
    ...(diagnostics.requestId === undefined ? {} : { requestId: diagnostics.requestId }),
    request: Object.freeze({
      ...diagnostics.request,
      model: formatModelIdForOperator(diagnostics.request.model),
    }),
  });
}

function formatModelIdForOperator(modelId: string): string {
  const preview = modelId.length > 200 ? `${modelId.slice(0, 200)}…` : modelId;
  return JSON.stringify(preview);
}

function assertSessionPermissionMode(value: unknown): asserts value is SessionPermissionMode {
  if (value !== 'manual' && value !== 'smart' && value !== 'allow_all') {
    throw new TypeError('Session permission mode must be "manual", "smart" or "allow_all".');
  }
}

interface ActiveRootTree {
  readonly requestId: string;
  readonly generation: number;
  readonly sessionId: string;
  readonly channels: readonly ChannelRuntimeBinding[];
  readonly pin: SharedRuntimeGenerationPin;
  readonly gate: RequestCompletionGate<RunTurnResult>;
  readonly channelRequest: boolean;
  members: number;
  released: boolean;
  controller?: AbortController;
}

type HostRunTurnParams = Omit<RunTurnParams, 'message' | 'originMessageId' | 'inputTokenLimit'> & {
  readonly message?: never;
  readonly originMessageId?: never;
  readonly inputTokenLimit?: never;
  readonly hostCompletion: HostTaskCompletion;
};

type InternalRunTurnParams = RunTurnParams | HostRunTurnParams;

export class RuntimeApp {
  private readonly onEvent?: RuntimeAppOptions['onEvent'];
  private readonly sessionCoordinator: SessionCoordinator;
  private readonly sessionPermissions = new SessionPermissionRegistry();
  private readonly inFlightRuns = new Set<Promise<unknown>>();
  private readonly messageScheduler = new SessionMessageScheduler<QueuedSessionMessage>();

  /**
  * AbortController for each active Session Turn, used by abortTurn and shutdown.
  * runTurnInternal installs and removes its own controller; abortTurn, close,
  * and querySessionsNeedingAbort read it. See core-abort-spec.md section 8.1.
   */
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly activeRootGenerations = new Map<string, ActiveRootTree>();
  private readonly requestGates = new Map<string, RequestCompletionGate<RunTurnResult>>();
  /** Active resolved Parent Turns eligible to delegate a tracked Child. */
  private readonly activeParentTurns: Map<string, ActiveParentTurn>;

  // ── Channel layer ───────────────────────────────────────────────
  private readonly turnInteractionManager: TurnInteractionManager;
  /** Turn-to-interaction route using the Channel reference and originClientId. */
  private readonly routeContextByTurn: Map<string, MessageRouteContext>;
  private approvalRoutingWired = false;

  private closePromise?: Promise<RuntimeShutdownReport>;
  private shutdownReport?: RuntimeShutdownReport;

  /**
    * Fanout entry for AgentEvent broadcasts. Injected by the Runtime Builder
    * when it constructs the application kernel; instance methods (notably
   * `handleInboundChannelMessage`) call this to emit `user_message` events
   * without needing to import the fanout closure.
  * See channel-multi-client-user-message-spec section 5.3.
   */
  private fanoutAgentEvent!: (event: AgentEvent) => void | Promise<void>;

  /**
   * Capture current Agent policies once per Root admission or discovery query.
   */
  private readonly captureAgentState: RuntimeApplicationKernelInput['captureAgentState'];

  private constructor(
    private readonly resources: RuntimeResourceSet,
    private state: RuntimeLifecycleState,
    private readonly channelCompletionObserver: ChannelCompletionObserver,
    private readonly snapshotAccess: RuntimeSnapshotAccess,
    readonly settings: RuntimeApplicationKernelInput['settings'],
    captureAgentState: RuntimeApplicationKernelInput['captureAgentState'],
    private readonly captureSandboxRuntime: RuntimeApplicationKernelInput['captureSandboxRuntime'],
    activeParentTurns: Map<string, ActiveParentTurn>,
    routeContextByTurn: Map<string, MessageRouteContext>,
    onEvent?: RuntimeAppOptions['onEvent'],
  ) {
    this.captureAgentState = captureAgentState;
    this.activeParentTurns = activeParentTurns;
    this.routeContextByTurn = routeContextByTurn;
    this.onEvent = onEvent;
    this.turnInteractionManager = new TurnInteractionManager(interactionLog);
    this.sessionPermissions.setSandboxEnabled(
      isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
    );
    this.sessionPermissions.onChange((state) => {
      if (state.mode === 'allow_all') {
        this.turnInteractionManager.authorizeSession(state.sessionId, turnId => {
          const runtime = this.activeParentTurns.get(turnId)?.sandboxRuntime;
          return runtime !== undefined && isSandboxModeEnabled(runtime.config.mode);
        });
      }
    });
    this.sessionCoordinator = new SessionCoordinator({
      sessionManager: resources.sessionManager,
      pendingSessions: new PendingSessionRegistry({
        onExpire: (sessionId) => this.sessionPermissions.delete(sessionId),
      }),
      isBusy: (sessionId) => this.messageScheduler.isBusy(sessionId)
        || this.resources.sessionExecutions.isBusy(sessionId),
    });
  }

  static async create(options: RuntimeAppOptions): Promise<RuntimeHandle> {
    return buildRuntimeHandle(options, RuntimeApp.createKernel);
  }

  private static createKernel(input: RuntimeApplicationKernelInput): RuntimeApplicationKernel {
    const app = new RuntimeApp(
      input.resources,
      input.state,
      input.channelCompletionObserver,
      input.snapshotAccess,
      input.settings,
      input.captureAgentState,
      input.captureSandboxRuntime,
      input.activeParentTurns,
      input.routeContextByTurn,
      input.onEvent,
    );
    app.fanoutAgentEvent = input.fanoutAgentEvent;
    app.resources.sessionExecutions.setOutputPresentation(event => {
      const reportFailure = (error: unknown): void => {
        log.warn('Tool output presentation Fanout failed', {
          executionId: event.executionId,
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        });
      };
      try {
        void input.fanoutAgentEvent(event).catch(reportFailure);
      } catch (error) {
        reportFailure(error);
      }
    });
    app.resources.sessionExecutions.setCompletionHandoff((sessionId, completion) => {
      app.enqueueHostCompletion(sessionId, completion);
    });
    app.wireApprovalRouting();

    return {
      application: app,
      onChannelMessage: (binding, request) =>
        app.handleInboundChannelMessage(binding, request),
      onInteractionResponse: (binding, response) => app.handleInteractionResponse(binding, response),
      getPendingApprovals: (sessionId) => app.turnInteractionManager.getPending(sessionId),
      isExecutionAwaitingDecision: (sessionId, executionId) =>
        app.turnInteractionManager.isExecutionAwaitingDecision(sessionId, executionId),
      querySessionsNeedingAbort: () => {
        const sessions = new Set<string>(app.activeAborts.keys());
        for (const sessionKey of app.messageScheduler.pendingSessionIds()) sessions.add(sessionKey);
        return [...sessions];
      },
      abortTurn: (sessionId) => app.abortTurn(sessionId),
      blockingTurnIds: (generation) => app.blockingTurnIds(generation),
      hasActiveExecutionTree: (sessionId) => {
        for (const tree of app.activeRootGenerations.values()) {
          if (tree.sessionId === sessionId) return true;
        }
        return app.resources.sessionExecutions.hasExecutionForSession(sessionId);
      },
      abortGeneration: (generation) => app.abortGeneration(generation),
      onSandboxRuntimePublished: (sandboxEnabled) => app.onSandboxRuntimePublished(sandboxEnabled),
      channelBindingsForTurn: (turnId) => app.channelBindingsForTurn(turnId),
      presentationRouteForEvent: (event) => 'sessionId' in event && event.sessionId !== undefined
        ? app.resources.sessionManager.getSubagentPresentationRoute(event.sessionId)
        : undefined,
      shouldDeliverAgentEvent: (event) => app.shouldDeliverAgentEvent(event),
      close: (reason, budget) => app.close(reason, budget),
    };
  }

  // ── State queries ────────────────────────────────────────────────

  async createSession(input?: {
    permissionMode?: SessionPermissionMode;
    originClientId?: string;
  }): Promise<{ sessionId: string; permission: SessionPermissionState }> {
    if (input?.permissionMode !== undefined) {
      this.validateSessionPermissionMode(input.permissionMode);
    }
    const { sessionId } = await this.sessionCoordinator.createSession();
    const permission = this.sessionPermissions.initialize(
      sessionId,
      isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
      input?.permissionMode ?? 'manual',
      input?.originClientId,
    );
    return { sessionId, permission };
  }

  listSessions(input?: { archived?: boolean }): Promise<SessionEntry[]> {
    return this.sessionCoordinator.listSessions(input);
  }

  resolveSession(sessionId: string): Promise<ResolvedSession> {
    return this.sessionCoordinator.resolveSession(sessionId);
  }

  getSessionHistory(query: SessionHistoryQuery): Promise<SessionHistoryPage> {
    return Promise.resolve(this.sessionCoordinator.getHistory(query));
  }

  renameSession(sessionId: string, title: string | null): Promise<SessionEntry> {
    return this.sessionCoordinator.renameSession(sessionId, title);
  }

  async archiveSession(sessionId: string): Promise<SessionEntry> {
    const entry = await this.sessionCoordinator.archiveSession(sessionId);
    this.resetSessionPermissionMode(sessionId);
    return entry;
  }

  async unarchiveSession(sessionId: string): Promise<SessionEntry> {
    const entry = await this.sessionCoordinator.unarchiveSession(sessionId);
    this.sessionPermissions.initialize(
      sessionId, isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
    );
    return entry;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.sessionCoordinator.deleteSession(
      sessionId,
      () => this.resources.managedProcessLifecycle.cleanupSession(sessionId),
    );
    this.resetSessionPermissionMode(sessionId);
  }

  async forkSession(sessionId: string, entryId?: string): Promise<SessionEntry> {
    this.assertAcceptsIntake();
    const entry = await this.sessionCoordinator.forkSession(sessionId, entryId);
    this.sessionPermissions.initialize(
      entry.sessionId, isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
    );
    return entry;
  }

  getSessionPermissionMode(sessionId: string): SessionPermissionState {
    this.sessionCoordinator.assertLiveSession(sessionId);
    return this.sessionPermissions.get(
      sessionId, isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
    );
  }

  setSessionPermissionMode(input: {
    sessionId: string;
    mode: SessionPermissionMode;
    originClientId?: string;
  }): SessionPermissionState {
    this.sessionCoordinator.assertLiveSession(input.sessionId);
    this.validateSessionPermissionMode(input.mode);
    return this.sessionPermissions.set(
      input.sessionId,
      input.mode,
      isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
      input.originClientId,
    );
  }

  onSessionPermissionModeChanged(
    handler: (state: SessionPermissionState) => void,
  ): () => void {
    return this.sessionPermissions.onChange((state) => {
      try {
        handler(state);
      } catch (error) {
        log.warn('Session permission listener failed', {
          sessionId: state.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  private onSandboxRuntimePublished(sandboxEnabled: boolean): void {
    this.sessionPermissions.setSandboxEnabled(sandboxEnabled);
  }

  validateSessionPermissionMode(mode: SessionPermissionMode): void {
    assertSessionPermissionMode(mode);
    if (mode === 'allow_all' && !isSandboxModeEnabled(this.captureSandboxRuntime().config.mode)) {
      throw new ChannelOperationError(
        'SANDBOX_REQUIRED',
        'Sandbox is required.',
      );
    }
  }

  private resetSessionPermissionMode(sessionId: string): void {
    const existing = this.sessionPermissions.peek(sessionId);
    if (existing?.mode === 'allow_all') {
      this.sessionPermissions.set(
        sessionId, 'manual', isSandboxModeEnabled(this.captureSandboxRuntime().config.mode),
      );
    }
    this.sessionPermissions.delete(sessionId);
  }

  getState(): RuntimeLifecycleState {
    return {
      ...this.state,
      lastError: this.state.lastError ? { ...this.state.lastError } : undefined,
    };
  }

  getContextFiles(): ContextFile[] {
    return [...this.resources.contextFiles];
  }

  getToolNames(): string[] {
    return this.snapshotAccess.currentSnapshot().tools.definitions.map((tool) => tool.name);
  }

  async getModelCatalog(signal?: AbortSignal): Promise<ModelCatalogSnapshot> {
    const snapshot = this.snapshotAccess.currentSnapshot();
    const providers = Object.freeze(await Promise.all(snapshot.providers.map(async (provider) => {
      const catalog = await readProviderModelCatalog(provider, signal);
      return Object.freeze({
      providerId: provider.id,
      displayName: provider.displayName ?? provider.id,
      models: Object.freeze(catalog.models.map((model) => {
        const budget = model.budgetFacts === undefined ? undefined : resolveInputTokenBudget(
          model.budgetFacts,
          this.resources.resolvedConfig.compaction.reserveTokens,
          model.budgetFacts.outputTokenLimit,
        );
        return Object.freeze({
        modelId: model.modelId,
        displayName: model.displayName ?? model.modelId,
        ...(budget !== undefined && Number.isSafeInteger(budget) && budget > 0
          ? { inputTokenBudget: budget }
          : {}),
        ...(model.capabilities
          ? {
              capabilities: Object.freeze({
                ...(model.capabilities.toolUse !== undefined
                  ? { toolUse: model.capabilities.toolUse }
                  : {}),
                ...(model.capabilities.mediaKinds !== undefined
                  ? { mediaKinds: Object.freeze([...model.capabilities.mediaKinds]) }
                  : {}),
                ...(model.capabilities.reasoning !== undefined
                  ? {
                      reasoning: Object.freeze({
                        ...(model.capabilities.reasoning.thinking === undefined
                          ? {}
                          : {
                              thinking: Object.freeze([
                                ...model.capabilities.reasoning.thinking,
                              ]),
                            }),
                        ...(model.capabilities.reasoning.efforts === undefined
                          ? {}
                          : {
                              efforts: Object.freeze([
                                ...model.capabilities.reasoning.efforts,
                              ]),
                            }),
                      }),
                    }
                  : {}),
              }),
            }
          : {}),
        });
      })),
      });
    })));
    const configured = snapshot.defaultModel;
    let defaultSelection: ModelCatalogSnapshot['defaultSelection'];
    if (!configured) {
      defaultSelection = Object.freeze({ state: 'unset' });
    } else {
      const reference = Object.freeze({
        providerId: configured.providerId,
        modelId: configured.modelId,
      });
      const provider = providers.find((entry) => entry.providerId === reference.providerId);
      defaultSelection = provider?.models.some((model) => model.modelId === reference.modelId)
        ? Object.freeze({ state: 'available', reference })
        : Object.freeze({
            state: 'unavailable',
            reference,
            reason: provider ? 'model_rejected' : 'provider_unregistered',
          });
    }
    return Object.freeze({
      generation: snapshot.generation,
      defaultSelection,
      providers,
    });
  }

  waitForChannelCompletion(id: string): Promise<ChannelCompletion> {
    return this.channelCompletionObserver.waitForChannelCompletion(id);
  }

  private blockingTurnIds(generation: number): readonly string[] {
    const turnIds = new Set([...this.activeRootGenerations]
      .filter(([, root]) => root.generation === generation)
      .map(([turnId]) => turnId));
    for (const turnId of this.resources.sessionExecutions.turnIdsForGeneration(generation)) {
      turnIds.add(turnId);
    }
    return Object.freeze([...turnIds].sort());
  }

  private abortGeneration(generation: number): readonly string[] {
    const aborted = new Set<string>();
    for (const [turnId, root] of this.activeRootGenerations) {
      if (root.generation !== generation) continue;
      if (root.controller && this.activeAborts.get(root.sessionId) === root.controller) {
        root.controller.abort('generation-retirement');
      }
      aborted.add(turnId);
    }
    for (const turnId of this.resources.sessionExecutions.cancelGeneration(
      generation,
      'generation_retirement',
      failure => this.reportExecutionCancellationFailure(failure),
    )) {
      aborted.add(turnId);
    }
    return Object.freeze([...aborted].sort());
  }

  private reportExecutionCancellationFailure(failure: ExecutionCancellationFailure): void {
    log.error('Tool execution cancellation failed', {
      executionId: failure.executionId,
      reason: failure.reason,
      error: failure.error instanceof Error ? failure.error.message : String(failure.error),
    });
  }

  private channelBindingsForTurn(
    turnId: string,
  ): readonly ChannelRuntimeBinding[] | undefined {
    return this.activeRootGenerations.get(turnId)?.channels;
  }

  private shouldDeliverAgentEvent(event: AgentEvent): boolean {
    if (event.type !== 'run_end' && event.type !== 'error') return true;
    const outcome = (this.requestGates.get(event.requestId)
      ?? this.activeRootGenerations.get(event.turnId)?.gate)?.terminalOutcome;
    return outcome !== 'shutdown_nonconverged';
  }

  private presentBackgroundExecutions(sessionId: string, turnId: string, requestId: string): void {
    const count = this.resources.sessionExecutions.countNonterminal(sessionId);
    if (count === 0) return;
    const logFailure = (error: unknown): void => {
      log.warn('background execution presentation Fanout failed', {
        sessionKey: sessionId,
        turnId,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    };
    try {
      void Promise.resolve(this.fanoutAgentEvent({
        type: 'background_executions', sessionId, turnId, requestId, count,
      })).catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  }

  private registerChild(turnId: string, tree: ActiveRootTree): () => void {
    if (tree.released || this.activeRootGenerations.get(turnId) !== tree) {
      throw new Error(`Root tree "${turnId}" no longer accepts Child members.`);
    }
    tree.members += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseTreeMember(turnId, tree);
    };
  }

  private releaseTreeMember(turnId: string, tree: ActiveRootTree): void {
    if (tree.released) return;
    tree.members -= 1;
    if (tree.members > 0) return;
    if (tree.members < 0) {
      throw new Error(`Root tree "${turnId}" member accounting underflow.`);
    }
    tree.released = true;
    tree.pin.release();
    if (this.activeRootGenerations.get(turnId) === tree) {
      this.activeRootGenerations.delete(turnId);
    }
  }

  /**
  * Abort the active turn on `sessionId` AND drop any queued (followup)
   * messages for that session. See core-abort-spec.md §0.3 D3 — single-step
   * "stop everything for this session" semantics.
   *
   * Returns independent `{ aborted, dropped }` values: whether an active Turn
   * was aborted and how many queued messages were removed.
   *
   * When both are empty, no event is emitted.
   *
   * Never throws; safeEmit reduces subscriber failures to warnings.
   *
   * AbortSignal propagation also aborts active Child Agents.
   *
   * The messages_dropped event mirrors the returned dropped count for library
   * and telemetry consumers. Channels use the return value to avoid subscription ordering.
   *
   * Claimed messages already belong to the active Turn and are not counted as
   * queued drops.
   */
  abortTurn(sessionId: string): { aborted: boolean; dropped: number } {
    const controller = this.activeAborts.get(sessionId);
    const dropped = this.messageScheduler.pendingCount(sessionId);
    const aborted = !!controller;

    if (!aborted && dropped === 0) return { aborted: false, dropped: 0 };

    if (controller) controller.abort();
    if (dropped > 0) {
      this.dropPendingMessages(sessionId, 'abort_queue_drop');
      this.safeEmit({
        type: 'messages_dropped',
        sessionId,
        reason: 'abort',
        dropped,
      });
    }
    log.info('turn aborted by user', { sessionId, aborted, dropped });
    return { aborted, dropped };
  }

  /**
  * Convert subscriber exceptions to warnings to preserve the never-throws contract.
   */
  private safeEmit(event: RuntimeEvent): void {
    try {
      this.emit(event);
    } catch (err) {
      log.warn('RuntimeEvent subscriber threw; swallowed', {
        eventType: event.type,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Approval routing (channel-design.md section 4.3) ─────────────

  /** Configure interaction transport once; Tool authorization stays in Runner policy flow. */
  private wireApprovalRouting(): void {
    if (this.approvalRoutingWired) return;
    this.approvalRoutingWired = true;

    this.turnInteractionManager.onRequest((request) => {
      const interactionRequest: ApprovalInteractionRequest = {
        ...request,
        kind: 'approval',
      };
      let accepted = false;
      for (const channel of this.approvalTargets(request)) {
        // An adapter can decide synchronously while receiving the request.
        if (!this.turnInteractionManager.isAwaitingDecision(request.id)) {
          break;
        }
        try {
          const delivery = channel.interaction.sendInteractionRequest(interactionRequest);
          accepted ||= delivery.status === 'accepted';
        } catch (error) {
          log.error('interaction delivery adapter failed', {
            interactionId: request.id,
            channelId: channel.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!accepted) {
        log.warn('no channel accepted interaction delivery', {
          interactionId: request.id,
          originChannelId: request.originChannelId,
        });
      }
      return accepted
        ? { status: 'accepted' }
        : { status: 'unavailable', reason: 'delivery_failed' };
    });

    this.turnInteractionManager.onClose((request, result) => {
      const interactionRequest: ApprovalInteractionRequest = { ...request, kind: 'approval' };
      for (const channel of this.approvalTargets(request)) {
        try {
          channel.interaction.sendInteractionClosed(interactionRequest, result);
        } catch (error) {
          log.error('interaction closure adapter failed', {
            interactionId: request.id,
            channelId: channel.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
  }

  private approvalTargets(request: Pick<ApprovalRequest, 'turnId' | 'originChannelId'>): readonly ChannelRuntimeBinding[] {
    const channels = this.channelBindingsForTurn(request.turnId)
      ?? this.snapshotAccess.currentSnapshot().channels.bindings;
    if (request.originChannelId === undefined) return channels;
    const origin = this.routeContextByTurn.get(request.turnId)?.originChannel;
    if (origin?.id === request.originChannelId) return [origin];
    return channels.filter((channel) => channel.id === request.originChannelId);
  }

  private getApprovalCapability(
    turnId: string,
    audienceSessionId: string,
  ): CurrentCallApprovalCapability {
    const capability: CurrentCallApprovalCapability = {
      request: async (request, signal) => this.turnInteractionManager.request({
        request: {
          id: request.id,
          callId: request.callId,
          executionId: request.executionId,
          toolName: request.toolName,
          operations: request.operations,
          summary: formatAuthorizationSummary(request.operations),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          sessionId: audienceSessionId,
          turnId: request.turnId,
          originChannelId: this.routeContextByTurn.get(turnId)?.originChannel?.id,
          originClientId: this.routeContextByTurn.get(turnId)?.originClientId,
        },
        signal,
      }),
      complete: (id, result, beforeComplete) => this.turnInteractionManager.settle(id, result, beforeComplete),
    };
    return Object.freeze(capability);
  }

  private canRequestToolApproval(turnId: string): boolean {
    const request = { turnId, originChannelId: this.routeContextByTurn.get(turnId)?.originChannel?.id };
    return this.approvalTargets(request).some(channel => {
      try {
        return channel.interaction.canAcceptApproval?.(request) ?? true;
      } catch (error) {
        log.warn('interaction acceptance query failed', {
          channelId: channel.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    });
  }

  private handleInteractionResponse(
    binding: ChannelRuntimeBinding,
    response: TurnInteractionResponse,
  ): void {
    log.info('interaction response received from channel', {
      interactionId: response.id,
      kind: response.kind,
      outcome: response.outcome,
      decision: 'decision' in response ? response.decision : undefined,
    });

    if (response.kind !== 'approval') {
      log.warn('unsupported interaction response', {
        interactionId: response.id,
        kind: response.kind,
        outcome: response.outcome,
      });
      return;
    }

    const pending = this.turnInteractionManager.getPending().find((request) => request.id === response.id);
    if (!pending) {
      log.warn('interaction response ignored for unknown id', {
        interactionId: response.id,
        channelId: binding.id,
      });
      return;
    }
    if (pending.originChannelId !== undefined && pending.originChannelId !== binding.id) {
      log.warn('interaction response ignored from non-origin channel', {
        interactionId: response.id,
        channelId: binding.id,
        originChannelId: pending.originChannelId,
      });
      return;
    }

    if (response.outcome === 'submitted') {
      this.turnInteractionManager.resolve(response.id, response.decision);
      return;
    }

    if (response.outcome === 'cancelled') {
      this.turnInteractionManager.propose(response.id, {
        code: 'user_denied',
        message: 'User cancelled this authorization request.',
      });
      return;
    }

    this.turnInteractionManager.propose(response.id, {
      code: 'aborted',
      message: 'Authorization interaction was aborted.',
    });
  }

  /**
  * All inbound Channel messages pass through Runtime intake: media processing,
  * atomic validation, user_message broadcast, then one Session FIFO.
   */
  private async handleInboundChannelMessage(
    channel: ChannelRuntimeBinding,
    req: ChannelRunRequest,
  ): Promise<void> {
    if (
      req.inputTokenLimit !== undefined
      && (typeof req.inputTokenLimit !== 'number'
        || !Number.isSafeInteger(req.inputTokenLimit)
        || req.inputTokenLimit <= 0)
    ) {
      throw new ChannelOperationError(
        'REQUEST_INVALID',
        'Inbound message inputTokenLimit must be a positive safe integer.',
      );
    }
    let normalizedReasoning;
    try {
      normalizedReasoning = normalizeReasoningPreference(req.reasoning);
    } catch (error) {
      if (!(error instanceof ReasoningPreferenceValidationError)) throw error;
      throw new ChannelOperationError(
        'REQUEST_INVALID',
        'Inbound message contains an invalid reasoning preference.',
        { cause: error },
      );
    }
    log.info('channel message received', {
      channelId: channel.id,
      clientId: req.clientId,
      sessionKey: req.sessionId,
      hasModelOverride: req.modelReference !== undefined,
      hasReasoningOverride: normalizedReasoning.preference !== undefined,
      messageChars: typeof req.message === 'string' ? req.message.length : undefined,
      attachmentCount: Array.isArray(req.message) ? req.message.length : 0,
    });
    this.sessionCoordinator.assertLiveSession(req.sessionId);
    this.assertAcceptsIntake();
    const messageId = randomUUID();
    const result = await storeInboundMessage(
      req.message,
      req.sessionId,
      messageId,
      this.resources.sessionManager,
      async () => {
        // A new Session can still be pending; the writer requires a persisted owner.
        const titleContent = typeof req.message === 'string'
          ? req.message
          : req.message.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text');
        await this.sessionCoordinator.admitMessage(req.sessionId, titleContent);
      },
    ).catch((error: unknown) => {
      log.warn('Attachment preparation or storage failed', { sessionId: req.sessionId, error });
      throw new ChannelOperationError('ATTACHMENT_REJECTED', 'Unable to prepare or save the uploaded image.', { cause: error });
    });
    if (result.dropped.length > 0) {
      throw new ChannelOperationError(
        'ATTACHMENT_REJECTED',
        `Inbound message rejected because ${result.dropped.length} attachment validation failure(s) occurred.`,
      );
    }
    const assembled = this.assembleInboundMessage(result.normalized);
    if (assembled === undefined) return;
    this.enqueueInboundMessage(channel, req, normalizedReasoning, assembled, messageId);

    const started = this.scheduleNextQueuedTurn(req.sessionId);
    if (started) {
      await started;
    }
  }

  private enqueueInboundMessage(
    channel: ChannelRuntimeBinding,
    req: ChannelRunRequest,
    normalizedReasoning: ReturnType<typeof normalizeReasoningPreference>,
    assembled: string | ContentBlock[],
    messageId: string,
  ): void {
    const assembledMessageChars =
      typeof assembled === 'string' ? assembled.length : undefined;
    const assembledAttachmentCount = Array.isArray(assembled) ? assembled.length : 0;

    const { text: broadcastText, attachmentSummaries } = summarizeAssembled(assembled);
    const queuedMessage: QueuedUserMessage = {
      requestId: randomUUID(),
      sessionId: req.sessionId,
      message: assembled,
      ...(req.modelReference
        ? { modelReference: normalizeModelReference(req.modelReference) }
        : {}),
      ...(normalizedReasoning.preference === undefined
        ? {}
        : { reasoningPreference: normalizedReasoning.preference }),
      reasoningPolicy: normalizedReasoning.policy,
      ...(req.inputTokenLimit === undefined ? {} : { inputTokenLimit: req.inputTokenLimit }),
      routeContext: this.buildMessageRouteContext(channel, req),
      originMessageId: messageId,
    };

    this.sessionCoordinator.assertLiveSession(req.sessionId);
    this.assertAcceptsIntake();
    this.messageScheduler.enqueue(queuedMessage);
    void Promise.resolve(this.fanoutAgentEvent({
      type: 'user_message',
      sessionId: req.sessionId,
      messageId,
      content: broadcastText,
      attachmentSummaries: attachmentSummaries.length ? attachmentSummaries : undefined,
      ...(normalizedReasoning.preference === undefined
        ? {}
        : { reasoning: normalizedReasoning.preference }),
      originClientId: req.clientId ?? null,
      timestamp: Date.now(),
    })).catch((error: unknown) => {
      log.warn('user_message Fanout failed', { sessionId: req.sessionId, messageId, error });
    });

    log.info('channel message enqueued', {
      channelId: channel.id,
      clientId: req.clientId,
      sessionKey: req.sessionId,
      queueLength: this.messageScheduler.pendingCount(req.sessionId),
      messageChars: assembledMessageChars,
      attachmentCount: assembledAttachmentCount,
    });
  }

  /**
   * Reject degenerate normalized input before it reaches the Session queue.
   *
   * undefined means there is no text, successful attachment, or placeholder to queue.
   */
  private assembleInboundMessage(
    normalized: string | ContentBlock[],
  ): string | ContentBlock[] | undefined {
    if (typeof normalized === 'string') {
      return normalized.trim() === '' ? undefined : normalized;
    }

    // Meaningful arrays contain a non-text block or non-empty trimmed text.
    const hasContent = normalized.some(
      (b) => b.type !== 'text' || b.text.trim() !== '',
    );
    if (!hasContent) {
      return undefined;
    }
    return normalized;
  }

  private buildMessageRouteContext(
    channel: ChannelRuntimeBinding,
    req: ChannelRunRequest,
  ): MessageRouteContext {
    return {
      originChannel: channel,
      originClientId: req.clientId,
    };
  }

  /**
   * Drop every pending queued item for one Session with uniform cleanup.
   * Dropped Host continuations are suppressed so transcript recovery skips
   * them; dropped user messages are cancelled and settled as requests.
   */
  private dropPendingMessages(
    sessionId: string,
    reason: 'abort_queue_drop' | 'shutdown',
    collected?: { requestIds: string[]; deliveries: Promise<void>[] },
  ): number {
    const items = this.messageScheduler.dropPending(sessionId);
    for (const item of items) {
      if ('kind' in item) {
        this.resources.sessionExecutions.suppressCompletion(sessionId, item.completion.executionId);
        continue;
      }
      collected?.requestIds.push(item.requestId);
      const delivery = this.settleQueuedRequest(item, reason);
      if (!delivery) continue;
      if (collected) collected.deliveries.push(delivery);
      else void delivery;
    }
    return items.length;
  }

  private settleQueuedRequest(
    item: QueuedUserMessage,
    reason: 'abort_queue_drop' | 'shutdown',
  ): Promise<void> | undefined {
    const gate = this.requestGates.get(item.requestId);
    if (gate && !gate.seal({ outcome: 'cancelled', reason })) return undefined;
    const event = Object.freeze({
      type: 'request_end' as const,
      requestId: item.requestId,
      ...(item.originMessageId ? { originMessageId: item.originMessageId } : {}),
      outcome: 'cancelled' as const,
      reason,
    });
    this.safeEmit(event);
    const fanout = Promise.resolve(this.fanoutAgentEvent(event)).catch((error) => {
      log.warn('request_end Fanout failed', {
        requestId: item.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.requestGates.delete(item.requestId);
    return fanout;
  }

  /**
  * Start at most one queued message for a Session. A busy Session remains
  * queued until the current Turn releases it.
   */
  private scheduleNextQueuedTurn(sessionKey: string): Promise<RunTurnResult> | undefined {
    if (!this.acceptsNewTurns()) return undefined;
    const next = this.messageScheduler.takeNext(sessionKey);
    return next ? this.startQueuedTurn(next) : undefined;
  }

  private enqueueHostCompletion(sessionId: string, completion: HostTaskCompletion): void {
    this.messageScheduler.enqueue({ kind: 'host', sessionId, completion });
    queueMicrotask(() => {
      if (!this.acceptsNewTurns()) {
        this.dropPendingMessages(sessionId, 'shutdown');
        return;
      }
      const next = this.scheduleNextQueuedTurn(sessionId);
      if (next) {
        void next.catch((error: unknown) => {
          log.error('Host continuation scheduling failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  /**
  * Allocate turnId and origin routing only when a queued item starts, avoiding
  * Turn resources while queued while preserving approval and interaction routing.
   */
  private async startQueuedTurn(item: QueuedSessionMessage): Promise<RunTurnResult> {
    const turnId = randomUUID();
    if ('kind' in item) {
      try {
        return await this.startRootTurn({
          requestId: randomUUID(), sessionId: item.sessionId, turnId,
          promptMode: 'full', hostCompletion: item.completion,
        });
      } finally {
        // Backstop: AgentRunner consumption already retires; this keeps a
        // startup failure or Abort recoverable and idempotently clears the entry.
        this.resources.sessionExecutions.retire(item.completion.executionId);
      }
    }
    if (item.routeContext) {
      this.routeContextByTurn.set(turnId, item.routeContext);
    }

    try {
      return await this.startRootTurn({
        requestId: item.requestId,
        sessionId: item.sessionId,
        message: item.message,
        promptMode: 'full',
        modelReference: item.modelReference,
        reasoningPreference: item.reasoningPreference,
        reasoningPolicy: item.reasoningPolicy,
        ...(item.inputTokenLimit === undefined ? {} : { inputTokenLimit: item.inputTokenLimit }),
        turnId,
        originMessageId: item.originMessageId,
      });
    } finally {
      this.routeContextByTurn.delete(turnId);
      log.debug('queued turn routing cleared', {
        sessionKey: item.sessionId,
        turnId,
      });
    }
  }

  private startRootTurn(params: InternalRunTurnParams): Promise<RunTurnResult> {
    try {
      this.assertCanStartTurn();
    } catch (error) {
      this.releaseScheduledSession(params.sessionId);
      return Promise.reject(error);
    }

    const gate = new RequestCompletionGate<RunTurnResult>(
      params.requestId,
      params.originMessageId,
    );
    const channelRequest = params.message !== undefined;
    if (channelRequest) this.requestGates.set(params.requestId, gate);

    if (!gate.start(params.turnId)) {
      if (channelRequest) this.requestGates.delete(params.requestId);
      this.releaseScheduledSession(params.sessionId);
      return Promise.reject(new Error(`Runtime request "${params.requestId}" is already started or terminal.`));
    }

    const worker = this.executeRootRequest(
      params,
      gate,
    );
    this.inFlightRuns.add(worker);
    // A public terminal outcome may precede actual worker convergence.
    void worker.then(
      () => {
        this.inFlightRuns.delete(worker);
        this.releaseScheduledSession(params.sessionId);
      },
      (error: unknown) => {
        this.inFlightRuns.delete(worker);
        const runtimeError = error instanceof Error ? error : new Error(String(error));
        gate.seal({ outcome: 'failed', error: runtimeError });
        if (channelRequest) this.requestGates.delete(params.requestId);
        this.releaseScheduledSession(params.sessionId);
      },
    );

    return gate.terminal.then((terminal) => this.callerResult(terminal));
  }

  private releaseScheduledSession(sessionId: string): void {
    this.messageScheduler.release(sessionId);
    const next = this.scheduleNextQueuedTurn(sessionId);
    if (next) {
      void next.catch((error) => {
        log.warn('queued turn failed after scheduling', {
          sessionKey: sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  private async executeRootRequest(
    params: InternalRunTurnParams,
    gate: RequestCompletionGate<RunTurnResult>,
  ): Promise<void> {
    const generationPin = shareRuntimeGenerationPin(this.snapshotAccess.captureRootGeneration());
    const controller = new AbortController();
    const tree: ActiveRootTree = {
      requestId: params.requestId,
      generation: generationPin.generation,
      sessionId: params.sessionId,
      channels: generationPin.snapshot.channels.bindings,
      pin: generationPin,
      gate,
      channelRequest: params.message !== undefined,
      controller,
      members: 1,
      released: false,
    };
    this.activeRootGenerations.set(params.turnId, tree);
    if (this.activeAborts.has(params.sessionId)) {
      log.warn('stale abort controller cleared (defensive)', { sessionKey: params.sessionId });
    }
    // A synchronous turn_start subscriber can Abort before preparation begins.
    this.activeAborts.set(params.sessionId, controller);
    this.state.activeRunCount += 1;
    this.state.lastRunStartedAt = Date.now();
    this.safeEmit({
      type: 'turn_start',
      requestId: params.requestId,
      ...(params.originMessageId ? { originMessageId: params.originMessageId } : {}),
      turnId: params.turnId,
      sessionId: params.sessionId,
      contextVersion: this.state.contextVersion,
    });

    const turnStartedAt = Date.now();
    log.debug('turn start', {
      requestId: params.requestId,
      sessionKey: params.sessionId,
      turnId: params.turnId,
      generation: generationPin.generation,
      messageChars: typeof params.message === 'string' ? params.message.length : undefined,
      attachmentCount: Array.isArray(params.message) ? params.message.length : 0,
      activeRuns: this.state.activeRunCount,
    });

    try {
      const result = await this.runTurnInternal(params, generationPin, tree, controller);
      const outcome = result.stopReason === 'aborted' ? 'aborted' : 'completed';
      if (gate.seal({ outcome, value: result })) {
        this.safeEmit({
          type: 'turn_end',
          requestId: params.requestId,
          ...(params.originMessageId ? { originMessageId: params.originMessageId } : {}),
          turnId: params.turnId,
          sessionId: params.sessionId,
          outcome,
          result,
        });
        this.presentBackgroundExecutions(params.sessionId, params.turnId, params.requestId);
      } else {
        log.info('late Root completion ignored by public gate', {
          requestId: params.requestId,
          turnId: params.turnId,
          outcome,
        });
      }
      log.info('turn end', {
        requestId: params.requestId,
        sessionKey: params.sessionId,
        turnId: params.turnId,
        durationMs: Date.now() - turnStartedAt,
        toolRounds: result.toolRounds,
        stopReason: result.stopReason,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      });
    } catch (error) {
      const classifiedInfo = classifyRuntimeError('run', error);
      const modelInvocationError = findModelInvocationError(classifiedInfo.cause);
      const info = modelInvocationError
        ? {
            ...classifiedInfo,
            message: modelInvocationError.message,
            cause: modelInvocationError,
          }
        : classifiedInfo;
      const runtimeError = createRuntimeError(info);
      if (gate.seal({ outcome: 'failed', error: runtimeError })) {
        this.safeEmit({
          type: 'turn_end',
          requestId: params.requestId,
          ...(params.originMessageId ? { originMessageId: params.originMessageId } : {}),
          turnId: params.turnId,
          sessionId: params.sessionId,
          outcome: 'failed',
          failure: Object.freeze({ code: info.code, message: info.message }),
        });
        this.presentBackgroundExecutions(params.sessionId, params.turnId, params.requestId);
      } else {
        log.info('late Root failure ignored by public gate', {
          requestId: params.requestId,
          turnId: params.turnId,
          code: info.code,
        });
      }
      if (params.originMessageId && error instanceof ModelResolutionError) {
        void Promise.resolve(this.fanoutAgentEvent({
          type: 'error',
          requestId: params.requestId,
          sessionId: params.sessionId,
          turnId: params.turnId,
          error,
          category: error.category,
          originMessageId: params.originMessageId,
        })).catch(() => undefined);
      }
      log.error('turn failed', {
        requestId: params.requestId,
        sessionKey: params.sessionId,
        turnId: params.turnId,
        durationMs: Date.now() - turnStartedAt,
        code: info.code,
        message: info.message,
        ...(modelInvocationError
          ? {
              modelInvocation: Object.freeze({
                category: modelInvocationError.category,
                diagnostics: projectModelInvocationDiagnostics(modelInvocationError.diagnostics),
              }),
            }
          : {}),
      });
      this.recordError('run', info);
    } finally {
      this.state.activeRunCount = Math.max(0, this.state.activeRunCount - 1);
      this.state.lastRunEndedAt = Date.now();
      this.releaseTreeMember(params.turnId, tree);
      if (params.message !== undefined) this.requestGates.delete(params.requestId);
    }
  }

  private callerResult(terminal: RequestTerminal<RunTurnResult>): RunTurnResult {
    if (terminal.outcome === 'completed' || terminal.outcome === 'aborted') return terminal.value;
    if (terminal.outcome === 'cancelled') {
      throw new Error(`Runtime request cancelled: ${terminal.reason}`);
    }
    throw terminal.error;
  }

  /**
   * Snapshot the current profile projection used for the
   * `<available-subagents>` system prompt section.
   */
  getAvailableSubagents(): AvailableSubagentEntry[] {
    return collectAvailableSubagents(this.captureAgentState().profiles);
  }

  async reloadContextFiles(): Promise<ContextFile[]> {
    this.assertCanReload();

    try {
      const nextFiles = await loadContextFiles(this.resources.agentHome, {
        mode: 'full',
        maxFileChars: this.resources.resolvedConfig.context.maxFileChars,
        maxTotalChars: this.resources.resolvedConfig.context.maxTotalChars,
      });

      this.resources.contextFiles = nextFiles;
      this.state.contextVersion += 1;
      this.emit({
        type: 'context_reload',
        contextVersion: this.state.contextVersion,
        fileCount: nextFiles.length,
      });
      return nextFiles;
    } catch (error) {
      const info = classifyRuntimeError('reload', error);
      this.recordError('reload', info, 'warning');
      return this.resources.contextFiles;
    }
  }

  async close(
    reason?: string,
    sharedBudget?: RuntimeDeadlineBudget,
  ): Promise<RuntimeShutdownReport> {
    if (this.shutdownReport) {
      return this.shutdownReport;
    }

    if (this.closePromise) {
      return this.closePromise;
    }

    log.info('shutdown start', {
      reason,
      inFlightTurns: this.inFlightRuns.size,
      channels: this.snapshotAccess.currentSnapshot().channels.bindings.length,
    });
    this.emit({ type: 'shutdown_start', reason });
    this.setPhase('closing');

    this.closePromise = (async () => {
      const startedAt = Date.now();
      const budget = sharedBudget ?? new RuntimeDeadlineBudget(
        createSystemRuntimeDeadlineDriver(),
        resolveRuntimeDeadlinePolicy(undefined),
      );
      const completed: string[] = [];
      const failed: Array<{ resource: string; message: string }> = [];
      const residuals: import('./types.js').RuntimeShutdownResidual[] = [];
      const queuedCancelledRequestIds: string[] = [];
      const terminalFanout: Promise<void>[] = [];
      const activeAtAdmission = [...this.activeRootGenerations.entries()]
        .sort(([left], [right]) => left.localeCompare(right));
      const terminals = new Map(activeAtAdmission.map(([, tree]) => [
        tree.requestId,
        tree.gate.terminal,
      ]));

      try {
        for (const sessionKey of this.messageScheduler.pendingSessionIds()
          .sort((left, right) => left.localeCompare(right))) {
          this.dropPendingMessages(sessionKey, 'shutdown', {
            requestIds: queuedCancelledRequestIds,
            deliveries: terminalFanout,
          });
        }
        this.turnInteractionManager.close();
        completed.push('turnInteractionManager');

        const convergence = async () => {
          await Promise.allSettled([...this.inFlightRuns]);
          await this.resources.sessionExecutions.waitForConvergence();
        };
        const graceful = await budget.race(
          convergence(),
          budget.policy.shutdownGracefulDrainMs,
        );
        if (graceful.outcome === 'failed') {
          failed.push({ resource: 'turns', message: graceful.message });
        }

        if (graceful.outcome === 'deadline-exhausted') {
          for (const [turnId, tree] of activeAtAdmission) {
            if (this.activeRootGenerations.get(turnId) !== tree) continue;
            if (tree.controller && this.activeAborts.get(tree.sessionId) === tree.controller) {
              tree.controller.abort('shutdown');
            }
          }
          this.resources.sessionExecutions.cancelAll(
            'shutdown',
            failure => this.reportExecutionCancellationFailure(failure),
          );
        }

        const abortConvergence = graceful.outcome === 'deadline-exhausted'
          ? await budget.race(convergence(), budget.policy.shutdownAbortConvergenceMs)
          : graceful;
        if (abortConvergence.outcome === 'failed') {
          failed.push({ resource: 'turns', message: abortConvergence.message });
        }

        const nonconvergedRequestIds: string[] = [];
        if (abortConvergence.outcome === 'deadline-exhausted') {
          for (const [turnId, tree] of [...this.activeRootGenerations.entries()]
            .sort(([left], [right]) => left.localeCompare(right))) {
            const gate = tree.gate;
            const error = new Error(`Runtime request "${tree.requestId}" did not converge during shutdown.`);
            if (gate?.seal({ outcome: 'shutdown_nonconverged', error })) {
              if (tree.channelRequest) nonconvergedRequestIds.push(tree.requestId);
              this.safeEmit({
                type: 'turn_end',
                requestId: tree.requestId,
                ...(gate.originMessageId ? { originMessageId: gate.originMessageId } : {}),
                turnId,
                sessionId: tree.sessionId,
                outcome: 'shutdown_nonconverged',
                failure: Object.freeze({
                  code: 'SHUTDOWN_NONCONVERGED',
                  message: error.message,
                }),
              });
              this.presentBackgroundExecutions(tree.sessionId, turnId, tree.requestId);
            }
            residuals.push({
              owner: 'runtime',
              phase: 'shutdown-abort-convergence',
              generation: tree.generation,
              requestId: tree.requestId,
              turnId,
              blockingTurnIds: Object.freeze([turnId]),
              message: error.message,
            });
          }
          for (const snapshot of this.resources.sessionExecutions.nonconvergedSnapshots()) {
            residuals.push({
              owner: 'runtime',
              phase: 'shutdown-abort-convergence',
              ...(snapshot.generation === undefined ? {} : { generation: snapshot.generation }),
              turnId: snapshot.turnId,
              blockingTurnIds: Object.freeze([snapshot.turnId]),
              message: `Tool execution "${snapshot.executionId}" did not converge during shutdown.`,
            });
          }
        }

        if (terminalFanout.length > 0) {
          const fanout = await budget.raceRemaining(Promise.allSettled(terminalFanout));
          if (fanout.outcome === 'deadline-exhausted') {
            residuals.push({
              owner: 'fanout',
              phase: 'terminal-fanout',
              message: 'Terminal Fanout did not converge before the shutdown deadline.',
            });
          } else if (fanout.outcome === 'failed') {
            failed.push({ resource: 'terminalFanout', message: fanout.message });
          }
        }

        const terminalOutcomes = await Promise.all([...terminals.entries()].map(async ([requestId, terminal]) => [
          requestId,
          terminal ? await terminal : undefined,
        ] as const));
        const completedRequestIds = terminalOutcomes
          .filter(([, terminal]) => terminal?.outcome === 'completed')
          .map(([requestId]) => requestId)
          .sort();
        const actualAbortedRequestIds = terminalOutcomes
          .filter(([, terminal]) => terminal?.outcome === 'aborted')
          .map(([requestId]) => requestId);
        actualAbortedRequestIds.sort();
        nonconvergedRequestIds.sort();
        queuedCancelledRequestIds.sort();
        const protectedGenerations = [...new Set([
          ...[...this.activeRootGenerations.values()].map((tree) => tree.generation),
          ...this.resources.sessionExecutions.protectedGenerations(),
        ])].sort((left, right) => left - right);

        this.resources.contextFiles = [];
        this.state.closedAt = Date.now();
        this.setPhase('closed');

        const report = freezeShutdownReport({
          outcome: residuals.length > 0 || budget.remaining() <= 0
            ? 'deadline-exhausted'
            : 'completed',
          reason,
          startedAt,
          finishedAt: Date.now(),
          completed,
          failed,
          turns: {
            completedRequestIds,
            abortedRequestIds: actualAbortedRequestIds,
            nonconvergedRequestIds,
            queuedCancelledRequestIds,
            protectedGenerations,
          },
          instanceStops: {
            completedInstanceIds: [],
            failedInstanceIds: [],
            pendingInstanceIds: [],
            skippedProtectedInstanceIds: [],
          },
          residuals,
        });

        this.shutdownReport = report;
        log.info('shutdown complete', {
          durationMs: report.finishedAt - report.startedAt,
          completed: completed.length,
          failed: failed.length,
        });
        this.emit({ type: 'shutdown_end', report });
        return report;
      } catch (error) {
        const info = classifyRuntimeError('shutdown', error);
        log.error('shutdown failed', { code: info.code, message: info.message });
        this.recordError('shutdown', info);
        this.setPhase('failed');
        throw createRuntimeError(info);
      } finally {
        this.sessionPermissions.clear();
      }
    })();

    return this.closePromise;
  }

  // ── Internal helpers ─────────────────────────────────────────────

  /**
  * Admit the message, optionally reload context, build prompts, and delegate
  * the Turn to AgentRunner.
   */
  private async runTurnInternal(
    params: InternalRunTurnParams,
    generationPin: SharedRuntimeGenerationPin,
    tree: ActiveRootTree,
    controller: AbortController,
  ): Promise<RunTurnResult> {
    let parentRecord: ActiveParentTurn | undefined;
    let runnerStarted = false;

    try {
      const agentState = this.captureAgentState();
      const snapshot = generationPin.snapshot;
      const capturedSandboxRuntime = this.captureSandboxRuntime();
      const sandboxEnabled = isSandboxModeEnabled(capturedSandboxRuntime.config.mode);
      const supportsSessionFiles = process.platform === 'win32' || process.platform === 'linux';

      if (params.message === undefined) this.sessionCoordinator.assertLiveSession(params.sessionId);
      else await this.sessionCoordinator.admitMessage(params.sessionId, params.message);
      controller.signal.throwIfAborted();

      if (params.reloadContextFiles) {
        await this.reloadContextFiles();
      }

      const sandboxRuntime = await prepareSandboxRuntimeForTurn(
        capturedSandboxRuntime, this.resources.agentHome,
      );
      const sessionFilesAvailable = sandboxEnabled && supportsSessionFiles;

      let sessionFilesDirectory: string | undefined;
      if (supportsSessionFiles && (params.promptMode !== 'none' || sessionFilesAvailable)) {
        try {
          sessionFilesDirectory = await this.resources.sessionManager.prepareSessionWorkDirectory(params.sessionId, controller.signal);
        } catch (error) {
          if (!(error instanceof SessionWorkDirectoryError)) throw error;
          log.warn('Session files directory unavailable for this Turn', { sessionId: params.sessionId, error });
        }
      }
      const visibleToolDefinitions = snapshot.tools.visibleDefinitions(agentState.rootToolPolicy);
      let outputDirectory = sessionFilesDirectory;
      if (outputDirectory) {
        const hasBuiltinWriter = visibleToolDefinitions.some(({ name }) =>
          (name === 'write_file' || name === 'apply_patch') && snapshot.tools.resolve(name)?.unitId === 'builtin-environment');
        if (!hasBuiltinWriter || (sessionFilesAvailable
          && !await sandboxRuntime.access.canGrantSessionFiles(outputDirectory))) {
          outputDirectory = undefined;
        }
      }

      const modelReference = params.message === undefined
        ? this.resources.sessionExecutions.getContinuationModelReference(params.sessionId, params.hostCompletion.executionId)
        : params.modelReference;
      if (params.message === undefined && !modelReference) {
        throw new ModelResolutionError(
          'reference_invalid',
          `Origin model reference is missing for Host continuation of execution "${params.hostCompletion.executionId}".`,
        );
      }
      const resolvedModel = await new ModelResolver(snapshot.providers).resolve({
        reference: modelReference ?? snapshot.defaultModel,
        referenceSource: modelReference === undefined ? 'config-default' : 'turn-explicit',
        request: {
          tools: visibleToolDefinitions.length > 0,
          mediaKinds: Array.isArray(params.message)
            && params.message.some((block) => block.type === 'image' || block.type === 'image_file')
            ? ['image']
            : [],
        },
        policy: {},
      }, controller.signal);
      const normalizedReasoning = normalizeReasoningPreference(params.reasoningPreference);
      const reasoningPolicy = params.reasoningPolicy ?? normalizedReasoning.policy;
      if (!supportsReasoningPolicy(reasoningPolicy, resolvedModel.facts.reasoning)) {
        throw new ModelResolutionError(
          'capability_unsupported',
          'The selected model does not support the requested reasoning policy.',
        );
      }

      const availableSkills = params.promptMode !== 'none'
        && agentState.rootSkills.length > 0
        && visibleToolDefinitions.some(({ name }) => name === 'skill')
        ? (await discoverSkills(this.resources.agentHome)).entries
          .filter(entry => agentState.rootSkills.includes(entry.name))
        : [];
      let hostTempDirectory: string | undefined;
      if (params.promptMode !== 'none' && visibleToolDefinitions.length > 0) {
        const directory = resolve(tmpdir());
        if (!sandboxEnabled || await sandboxRuntime.access.canWritePath(directory)) hostTempDirectory = directory;
      }
      // The plan is the only authority for the shared exec directory; report it only when authored.
      const execTempDirectory = params.promptMode !== 'none'
        && visibleToolDefinitions.some(({ name }) => name === 'exec')
        ? sandboxRuntime.access.execTempDirectory
        : undefined;
      const systemPrompt = this.resources.systemPromptBuilder.build(
        buildSystemPromptParams({
          contextFiles: this.resources.contextFiles,
          toolNames: visibleToolDefinitions.map(({ name }) => name),
          overrides: params,
          agentHome: this.resources.agentHome,
          sessionFilesDirectory: outputDirectory ?? null,
          hostTempDirectory,
          execTempDirectory,
          availableSkills,
          // Tool policy is the public delegation enablement control.
          availableSubagents: visibleToolDefinitions.some(({ name }) => name === 'task')
            ? collectAvailableSubagents(agentState.profiles)
            : undefined,
        }),
      );

      const userPrompt = params.message === undefined ? undefined : await this.buildUserPrompt(params.message);

      const effectiveReference: ModelReference = Object.freeze({
        providerId: resolvedModel.identity.providerId,
        modelId: resolvedModel.identity.modelId,
      });
      const effectiveMaxLlmCalls =
        params.maxLlmCalls ?? agentState.agents.maxLlmCallsPerTurn;
      const approvalCapability = this.getApprovalCapability(params.turnId, params.sessionId);
      const userAuthorization = createRootUserAuthorization(params.message);
      const getPermissionState = () => this.sessionPermissions.get(params.sessionId, sandboxEnabled);
      const canRequestToolApproval = () => this.canRequestToolApproval(params.turnId);
      const filesDirectory = sessionFilesAvailable ? sessionFilesDirectory : undefined;
      const rootAccess = filesDirectory === undefined
        ? sandboxRuntime.access
        : sandboxRuntime.access.withSessionFilesDirectory(filesDirectory);
      const resolveFilesystemPlan = sandboxEnabled ? async () => {
        controller.signal.throwIfAborted();
        const effective = await rootAccess.resolveEffectivePlan();
        controller.signal.throwIfAborted();
        return effective;
      } : undefined;
      parentRecord = Object.freeze({
        requestId: params.requestId,
        sessionId: params.sessionId,
        depth: 0,
        turnId: params.turnId,
        rootTurnId: params.turnId,
        signal: controller.signal,
        retainExecutionGeneration: generationPin.retain,
        sandboxRuntime,
        skills: agentState.rootSkills,
        resolveFilesystemPlan,
        effectiveReference,
        contextFiles: Object.freeze([...this.resources.contextFiles]),
        registrySnapshot: snapshot,
        approvalCapability,
        getPermissionState,
        getUserAuthorization: userAuthorization.get,
        appendUserAuthorization: userAuthorization.append,
        canRequestToolApproval,
        getSessionPermissionMode: () =>
          this.sessionPermissions.get(params.sessionId, sandboxEnabled).mode,
        registerChild: () => this.registerChild(params.turnId, tree),
      });
      this.activeParentTurns.set(params.turnId, parentRecord);
      const evaluator = createToolAuthorizationEvaluator({
        model: resolvedModel, policy: agentState.rootToolPolicy, agentHome: this.resources.agentHome,
        sandboxEnabled,
        resourceConstraints: sandboxRuntime.config,
        sessionManager: this.resources.sessionManager, currentTask: params.message ?? '', child: false,
        getMode: getPermissionState, getUserAuthorization: userAuthorization.get,
        compaction: this.resources.resolvedConfig.compaction,
      });
      const toolAuthorization = createToolAuthorizationPort({
        evaluator, approval: approvalCapability, canRequestApproval: canRequestToolApproval,
        sessionManager: this.resources.sessionManager, resolveFilesystemPlan,
      });

      runnerStarted = true;
      const result = await this.resources.agentRunner.run({
        requestId: params.requestId,
        sessionId: params.sessionId,
        ...(params.message === undefined
          ? { hostCompletion: params.hostCompletion }
          : { message: params.message, userPrompt }),
        resolvedModel,
        ...(normalizedReasoning.preference === undefined
          ? {}
          : { reasoningPreference: normalizedReasoning.preference }),
        reasoningPolicy,
        ...(params.inputTokenLimit === undefined ? {} : { inputTokenLimit: params.inputTokenLimit }),
        systemPrompt,
        turnId: params.turnId,
        toolProjection: snapshot.tools,
        hookProjection: snapshot.hooks,
        toolPolicy: agentState.rootToolPolicy,
        toolAuthorization,
        canRequestToolApproval,
        getSessionPermissionMode: () =>
          this.sessionPermissions.get(params.sessionId, sandboxEnabled).mode,
        approvalCapability,
        maxLlmCalls: effectiveMaxLlmCalls,
        steeringSource: {
          includesHostCompletions: true,
          claimReady: () => this.claimSteeringMessages(
            params.sessionId, params.turnId, resolvedModel,
            agentState.agents.steeringEnabled,
          ),
          waitUntilPotentiallyReady: (signal: AbortSignal) =>
            this.messageScheduler.waitUntilReady(
              params.sessionId, signal,
              item => 'kind' in item || (agentState.agents.steeringEnabled
                && this.isSteeringCompatible(item, resolvedModel)),
            ),
        },
        prepareSteeringMessages: async (messages: SteeringMessage[]) =>
          Promise.all(messages.map(async (message) => ({
            ...message,
            userPrompt: await this.buildUserPrompt(message.content),
          }))),
        compaction: this.resources.resolvedConfig.compaction,
        ...(params.originMessageId === undefined ? {} : { originMessageId: params.originMessageId }),
        retainExecutionGeneration: generationPin.retain,
        signal: controller.signal, // core-abort-spec.md §8.2
      });

      return {
        sessionId: params.sessionId,
        text: result.text,
        content: result.content,
        stopReason: result.stopReason,
        usage: result.usage,
        toolRounds: result.toolRounds,
        ...(result.reviewer === undefined ? {} : { reviewer: result.reviewer }),
      };
    } catch (error) {
      if (runnerStarted || !controller.signal.aborted
        || (error !== controller.signal.reason && !(error instanceof Error && error.name === 'AbortError'))) {
        throw error;
      }
      return await this.finishPreparationAbort(params, tree);
    } finally {
      if (parentRecord && this.activeParentTurns.get(params.turnId) === parentRecord) {
        this.activeParentTurns.delete(params.turnId);
      }
      // Remove only the controller registered by this Turn.
      if (this.activeAborts.get(params.sessionId) === controller) {
        this.activeAborts.delete(params.sessionId);
      }
      if (tree.controller === controller) tree.controller = undefined;
    }
  }

  private async finishPreparationAbort(
    params: InternalRunTurnParams,
    tree: ActiveRootTree,
  ): Promise<RunTurnResult> {
    const { sessionId, turnId, requestId, originMessageId } = params;
    try {
      await this.resources.sessionManager.appendTurnAborted(sessionId, turnId);
    } catch (error) {
      log.error('Turn abort could not be persisted', { sessionId, turnId, error });
    }

    const result = {
      text: '', content: [], stopReason: 'aborted',
      usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0,
    };
    if (!tree.gate.isTerminal) {
      const identity = { sessionId, turnId, requestId };
      const events: AgentEvent[] = [
        { type: 'run_start', ...identity, ...(originMessageId ? { originMessageId } : {}) },
        { type: 'run_end', ...identity, result },
      ];
      for (const event of events) {
        const logFailure = (error: unknown): void => {
          log.warn('preparation Abort Fanout failed', { ...identity, eventType: event.type, error });
        };
        try {
          void Promise.resolve(this.fanoutAgentEvent(event)).catch(logFailure);
        } catch (error) {
          logFailure(error);
        }
      }
    }
    return { sessionId, ...result };
  }

  private async buildUserPrompt<T extends import('../core/session/types.js').ContentBlock>(
    message: string | T[],
  ): Promise<string | Array<T | Extract<ChatContentBlock, { type: 'text' }>>> {
    if (typeof message === 'string') {
      return (await this.resources.userPromptBuilder.build({ text: message })).text;
    }

    const hostIndex = message.findIndex((block) => block.type === 'text');
    const textBlock = message[hostIndex];
    const hostText = textBlock?.type === 'text' ? textBlock.text : '';
    const prepended = (await this.resources.userPromptBuilder.build({
      text: hostText,
    })).text;

    return hostIndex >= 0
      ? message.map((block, index) =>
          index === hostIndex ? { type: 'text', text: prepended } : block,
        )
      : [{ type: 'text', text: prepended }, ...message];
  }

  private claimSteeringMessages(
    sessionKey: string,
    turnId: string,
    resolvedModel: ResolvedModel,
    allowUser: boolean,
  ): SessionInput[] {
    const claimed = this.messageScheduler.claimReady(
      sessionKey,
      item => 'kind' in item || (allowUser && this.isSteeringCompatible(item, resolvedModel)),
    );

    for (const item of claimed) {
      if ('kind' in item) continue;
      this.activeParentTurns.get(turnId)?.appendUserAuthorization?.(item.message);
      const event: AgentEvent = {
        type: 'user_message_bound',
        messageId: item.originMessageId,
        sessionId: sessionKey,
        turnId,
        binding: 'steering',
      };
      void Promise.resolve(this.fanoutAgentEvent(event)).catch((error) => {
        log.warn('user_message_bound Fanout failed', {
          messageId: item.originMessageId,
          sessionKey,
          turnId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    return claimed.map((item) => 'kind' in item
      ? { kind: 'hostCompletion', completion: item.completion }
      : {
          role: 'user', content: item.message, messageId: item.originMessageId,
          ...(item.reasoningPreference === undefined ? {} : { reasoning: item.reasoningPreference }),
        });
  }

  private isSteeringCompatible(
    item: QueuedUserMessage,
    resolvedModel: ResolvedModel,
  ): boolean {
    const mediaKinds = Array.isArray(item.message)
      && item.message.some((block) => block.type === 'image' || block.type === 'image_file')
      ? ['image']
      : [];
    const supportedMediaKinds = resolvedModel.facts.mediaKinds;
    return supportedMediaKinds === undefined
      || mediaKinds.every((kind) => supportedMediaKinds.includes(kind));
  }

  private acceptsNewTurns(): boolean {
    return this.state.phase !== 'closing'
      && this.state.phase !== 'closed'
      && this.state.phase !== 'failed';
  }

  private assertAcceptsIntake(): void {
    if (!this.acceptsNewTurns()) {
      throw createRuntimeError({
        scope: 'run',
        severity: 'recoverable',
        code: 'RUN_REJECTED',
        message: `Cannot accept input when runtime phase is ${this.state.phase}.`,
      });
    }
  }

  private assertCanStartTurn(): void {
    if (!this.acceptsNewTurns()) {
      throw createRuntimeError({
        scope: 'run',
        severity: 'recoverable',
        code: 'RUN_REJECTED',
        message: `Cannot run when runtime phase is ${this.state.phase}.`,
      });
    }
  }

  private assertCanReload(): void {
    if (this.state.phase === 'closing' || this.state.phase === 'closed' || this.state.phase === 'failed') {
      throw createRuntimeError({
        scope: 'reload',
        severity: 'recoverable',
        code: 'CONTEXT_LOAD_FAILED',
        message: `Cannot reload context files when runtime phase is ${this.state.phase}.`,
      });
    }
  }

  private setPhase(next: RuntimeLifecyclePhase): void {
    this.state.phase = next;
    if (next === 'ready' && !this.state.readyAt) {
      this.state.readyAt = Date.now();
    }
  }

  private recordError(
    scope: RuntimeErrorScope,
    info: RuntimeErrorInfo,
    eventType?: 'warning' | 'error',
  ): void {
    this.state.lastError = {
      message: info.message,
      at: Date.now(),
      scope,
    };

    const type = eventType ?? (info.severity === 'warning' ? 'warning' : 'error');
    this.emit({ type, info });
  }

  private emit(event: RuntimeEvent): void {
    this.onEvent?.(event);
  }
}

function supportsReasoningPolicy(
  policy: ResolvedReasoningPolicy,
  capabilities: ReasoningCapabilities | undefined,
): boolean {
  if (
    policy.thinking !== undefined
    && !capabilities?.thinking?.includes(policy.thinking)
  ) {
    return false;
  }
  return policy.effort === 'default'
    || capabilities?.efforts?.includes(policy.effort) === true;
}

function freezeShutdownReport(report: RuntimeShutdownReport): RuntimeShutdownReport {
  const turns = Object.freeze({
    completedRequestIds: Object.freeze([...report.turns.completedRequestIds]),
    abortedRequestIds: Object.freeze([...report.turns.abortedRequestIds]),
    nonconvergedRequestIds: Object.freeze([...report.turns.nonconvergedRequestIds]),
    queuedCancelledRequestIds: Object.freeze([...report.turns.queuedCancelledRequestIds]),
    protectedGenerations: Object.freeze([...report.turns.protectedGenerations]),
  });
  const instanceStops = Object.freeze({
    completedInstanceIds: Object.freeze([...report.instanceStops.completedInstanceIds]),
    failedInstanceIds: Object.freeze([...report.instanceStops.failedInstanceIds]),
    pendingInstanceIds: Object.freeze([...report.instanceStops.pendingInstanceIds]),
    skippedProtectedInstanceIds: Object.freeze([
      ...report.instanceStops.skippedProtectedInstanceIds,
    ]),
  });
  return Object.freeze({
    ...report,
    completed: Object.freeze([...report.completed]),
    failed: Object.freeze(report.failed.map((entry) => Object.freeze({ ...entry }))),
    turns,
    instanceStops,
    residuals: Object.freeze(report.residuals.map((entry) => Object.freeze({
      ...entry,
      ...(entry.blockingTurnIds
        ? { blockingTurnIds: Object.freeze([...entry.blockingTurnIds]) }
        : {}),
    }))),
  });
}
