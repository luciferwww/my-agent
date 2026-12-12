import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { AgentEvent, SteeringMessage } from '../core/runner/index.js';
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
import type { SessionArtifactRead, SessionAttachmentReadQuery, SessionAttachmentReadResult } from '../core/channel/types.js';
import { Logger } from '../platform/logger/index.js';
import { loadContextFiles } from '../core/agent-context/index.js';
import type { ContextFile } from '../core/agent-context/types.js';
import { storeInboundMessage } from '../core/media/attachment-pipeline.js';
import { isAttachmentId, type ImageAttachmentReference } from '../core/media/attachment-store.js';
import type { ContentBlock } from '../core/session/types.js';
import { classifyRuntimeError, createRuntimeError } from './errors.js';
import {
  buildRuntimeHandle,
  type RuntimeApplicationKernel,
  type RuntimeApplicationKernelInput,
} from './composition/runtime-builder.js';
import type { ModelCatalogSnapshot, RuntimeHandle } from './composition/runtime-composition.js';
import type {
  RuntimeGenerationPin,
  RuntimeSnapshotAccess,
} from './composition/composition-coordinator.js';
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
import { PUBLISH_IMAGE } from './session/publish-image.js';
import { canGrantSessionFiles, execTempGrantRoot, withSessionFilesGrant } from '../builtins/tools/environment/common/filesystem-plan.js';
import { createFilesystemPolicy } from '../builtins/tools/environment/common/filesystem-policy.js';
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
  readonly pin: RuntimeGenerationPin;
  members: number;
  released: boolean;
}

export class RuntimeApp {
  private readonly onEvent?: RuntimeAppOptions['onEvent'];
  private readonly sessionCoordinator: SessionCoordinator;
  private readonly sessionPermissions = new SessionPermissionRegistry();
  private readonly inFlightRuns = new Set<Promise<unknown>>();
  private readonly artifactReadShutdown = new AbortController();
  private readonly artifactReads = new Set<Promise<unknown>>();
  private readonly messageScheduler = new SessionMessageScheduler();
  private readonly liveAttachmentMessages = new Map<string, { item: QueuedUserMessage; release: () => void }>();
  private readonly steeringAttachmentMessages = new Map<string, string[]>();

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
    activeParentTurns: Map<string, ActiveParentTurn>,
    routeContextByTurn: Map<string, MessageRouteContext>,
    onEvent?: RuntimeAppOptions['onEvent'],
  ) {
    this.captureAgentState = captureAgentState;
    this.activeParentTurns = activeParentTurns;
    this.routeContextByTurn = routeContextByTurn;
    this.onEvent = onEvent;
    this.turnInteractionManager = new TurnInteractionManager(interactionLog);
    this.sessionCoordinator = new SessionCoordinator({
      sessionManager: resources.sessionManager,
      pendingSessions: new PendingSessionRegistry({
        onExpire: (sessionId) => this.sessionPermissions.delete(sessionId),
      }),
      isBusy: (sessionId) => this.messageScheduler.isBusy(sessionId),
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
      input.activeParentTurns,
      input.routeContextByTurn,
      input.onEvent,
    );
    app.fanoutAgentEvent = input.fanoutAgentEvent;
    app.wireApprovalRouting();

    return {
      application: app,
      onChannelMessage: (binding, request) =>
        app.handleInboundChannelMessage(binding, request),
      onInteractionResponse: (binding, response) => app.handleInteractionResponse(binding, response),
      getPendingApprovals: (sessionId) => app.turnInteractionManager.getPending(sessionId),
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
        return false;
      },
      abortGeneration: (generation) => app.abortGeneration(generation),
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
      this.assertSessionPermissionModeAvailable(input.permissionMode);
    }
    const { sessionId } = await this.sessionCoordinator.createSession();
    const permission = this.sessionPermissions.initialize(
      sessionId,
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

  async readSessionAttachment(query: SessionAttachmentReadQuery): Promise<SessionAttachmentReadResult> {
    const unavailable = () => new ChannelOperationError('ATTACHMENT_UNAVAILABLE', 'Attachment is not available in this Session.');
    const { sessionId, entryId, attachmentId } = query;
    const { sessionManager } = this.resources;
    if (!isAttachmentId(attachmentId)) throw unavailable();
    const live = this.liveAttachmentMessages.get(entryId)?.item;
    let reference = live?.sessionId === sessionId && Array.isArray(live.message)
      ? live.message.find((block): block is ImageAttachmentReference =>
          block.type === 'image_attachment' && block.attachmentId === attachmentId)
      : undefined;
    if (!reference && sessionManager.resolveSession(sessionId)?.entry) {
      reference = sessionManager.findHistoryAttachment(sessionId, entryId, attachmentId)
        ?? sessionManager.findActiveMessageAttachment(sessionId, entryId, attachmentId);
    }
    if (!reference) throw unavailable();

    try {
      const bytes = await this.resources.attachmentStore.readOriginal(reference);
      return { mediaType: reference.mediaType, bytes };
    } catch (error) {
      log.warn('Unable to read a visible image attachment', { sessionId, entryId, attachmentId, error });
      throw unavailable();
    }
  }

  private requireSessionArtifact(query: SessionAttachmentReadQuery): ImageAttachmentReference {
    const { sessionId, entryId, attachmentId } = query;
    const { sessionManager } = this.resources;
    const reference = this.acceptsNewTurns() && isAttachmentId(attachmentId) && sessionManager.resolveSession(sessionId)?.entry
      ? sessionManager.findPublishedArtifact(sessionId, entryId, attachmentId)
      : undefined;
    if (!reference) throw new ChannelOperationError('ATTACHMENT_UNAVAILABLE', 'Artifact is not available in this Session.');
    return reference;
  }

  async withSessionArtifactRead<T>(
    query: SessionAttachmentReadQuery,
    signal: AbortSignal,
    consume: (read: SessionArtifactRead) => Promise<T>,
  ): Promise<T> {
    const reference = this.requireSessionArtifact(query);
    const readSignal = AbortSignal.any([signal, this.artifactReadShutdown.signal]);
    readSignal.throwIfAborted();
    const read = this.resources.attachmentStore.withOriginalChunks(reference, readSignal, async chunks => {
      this.requireSessionArtifact(query);
      return consume({ mediaType: reference.mediaType, byteLength: reference.byteLength, chunks, signal: readSignal });
    });
    this.artifactReads.add(read);
    try {
      return await read;
    } finally {
      this.artifactReads.delete(read);
    }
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
    this.sessionPermissions.initialize(sessionId);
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
    this.sessionPermissions.initialize(entry.sessionId);
    return entry;
  }

  getSessionPermissionMode(sessionId: string): SessionPermissionState {
    this.sessionCoordinator.assertLiveSession(sessionId);
    return this.sessionPermissions.get(sessionId);
  }

  setSessionPermissionMode(input: {
    sessionId: string;
    mode: SessionPermissionMode;
    originClientId?: string;
  }): SessionPermissionState {
    this.sessionCoordinator.assertLiveSession(input.sessionId);
    this.assertSessionPermissionModeAvailable(input.mode);
    const previous = this.sessionPermissions.get(input.sessionId);
    const state = this.sessionPermissions.set(
      input.sessionId,
      input.mode,
      input.originClientId,
    );
    if (previous.mode !== 'allow_all' && state.mode === 'allow_all') {
      this.turnInteractionManager.authorizeSession(input.sessionId);
    }
    return state;
  }

  onSessionPermissionModeChanged(
    handler: (state: SessionPermissionState) => void,
  ): () => void {
    return this.sessionPermissions.onChange(handler);
  }

  private assertSessionPermissionModeAvailable(mode: unknown): asserts mode is SessionPermissionMode {
    assertSessionPermissionMode(mode);
    if (mode !== 'manual' && !this.resources.appConfig.agents.sandbox?.enabled) {
      throw new TypeError('Smart and Allow All require the applied Sandbox to be enabled.');
    }
  }

  private resetSessionPermissionMode(sessionId: string): void {
    const existing = this.sessionPermissions.peek(sessionId);
    if (existing?.mode === 'allow_all') {
      this.sessionPermissions.set(sessionId, 'manual');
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
      models: Object.freeze(catalog.models.map((model) => Object.freeze({
        modelId: model.modelId,
        displayName: model.displayName ?? model.modelId,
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
      }))),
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
    return Object.freeze([...this.activeRootGenerations]
      .filter(([, root]) => root.generation === generation)
      .map(([turnId]) => turnId)
      .sort());
  }

  private abortGeneration(generation: number): readonly string[] {
    const aborted: string[] = [];
    for (const [turnId, root] of this.activeRootGenerations) {
      if (root.generation !== generation) continue;
      this.activeAborts.get(root.sessionId)?.abort('generation-retirement');
      aborted.push(turnId);
    }
    return Object.freeze(aborted.sort());
  }

  private channelBindingsForTurn(
    turnId: string,
  ): readonly ChannelRuntimeBinding[] | undefined {
    return this.activeRootGenerations.get(turnId)?.channels;
  }

  private shouldDeliverAgentEvent(event: AgentEvent): boolean {
    if (event.type !== 'run_end' && event.type !== 'error') return true;
    const outcome = this.requestGates.get(event.requestId)?.terminalOutcome;
    return outcome !== 'shutdown_nonconverged';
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
      for (const item of this.messageScheduler.dropPending(sessionId)) {
        void this.settleQueuedRequest(item, 'abort_queue_drop');
      }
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
    const finish = Array.isArray(req.message) && req.message.some(block => block.type === 'image')
      ? this.resources.attachmentStore.beginPublication()
      : undefined;
    try {
      const result = await storeInboundMessage(req.message, this.resources.attachmentStore).catch((error: unknown) => {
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
      this.enqueueInboundMessage(channel, req, normalizedReasoning, assembled);
    } finally {
      finish?.();
    }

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
  ): void {
    const { attachmentStore } = this.resources;

    const assembledMessageChars =
      typeof assembled === 'string' ? assembled.length : undefined;
    const assembledAttachmentCount = Array.isArray(assembled) ? assembled.length : 0;

    const { text: broadcastText, attachmentSummaries } = summarizeAssembled(assembled);
    const messageId = randomUUID();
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
      routeContext: this.buildMessageRouteContext(channel, req),
      originMessageId: messageId,
    };

    this.sessionCoordinator.assertLiveSession(req.sessionId);
    this.assertAcceptsIntake();
    const references = typeof assembled === 'string' ? [] : assembled.filter(block => block.type === 'image_attachment');
    const release = references.length ? attachmentStore.reserveReferences(references) : undefined;
    try {
      this.messageScheduler.enqueue(queuedMessage);
    } catch (error) {
      release?.();
      throw error;
    }
    if (release) this.liveAttachmentMessages.set(messageId, { item: queuedMessage, release });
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

  private releaseLiveAttachmentMessage(messageId: string): void {
    this.liveAttachmentMessages.get(messageId)?.release();
    this.liveAttachmentMessages.delete(messageId);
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

  private settleQueuedRequest(
    item: QueuedUserMessage,
    reason: 'abort_queue_drop' | 'shutdown',
  ): Promise<void> | undefined {
    this.releaseLiveAttachmentMessage(item.originMessageId);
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

  /**
  * Allocate turnId and origin routing only when a queued item starts, avoiding
  * Turn resources while queued while preserving approval and interaction routing.
   */
  private async startQueuedTurn(item: QueuedUserMessage): Promise<RunTurnResult> {
    const turnId = randomUUID();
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
        turnId,
        originMessageId: item.originMessageId,
      });
    } finally {
      this.releaseLiveAttachmentMessage(item.originMessageId);
      this.routeContextByTurn.delete(turnId);
      log.debug('queued turn routing cleared', {
        sessionKey: item.sessionId,
        turnId,
      });
    }
  }

  private startRootTurn(params: RunTurnParams): Promise<RunTurnResult> {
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
    this.requestGates.set(params.requestId, gate);

    if (!gate.start(params.turnId)) {
      this.requestGates.delete(params.requestId);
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
        this.requestGates.delete(params.requestId);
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
    params: RunTurnParams & { requestId: string; turnId: string },
    gate: RequestCompletionGate<RunTurnResult>,
  ): Promise<void> {
    const generationPin = this.snapshotAccess.captureRootGeneration();
    const tree: ActiveRootTree = {
      requestId: params.requestId,
      generation: generationPin.generation,
      sessionId: params.sessionId,
      channels: generationPin.snapshot.channels.bindings,
      pin: generationPin,
      members: 1,
      released: false,
    };
    this.activeRootGenerations.set(params.turnId, tree);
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
      const result = await this.runTurnInternal(params, generationPin, tree);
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
      this.requestGates.delete(params.requestId);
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
        this.requestGates.get(tree.requestId)?.terminal,
      ]));

      try {
        this.artifactReadShutdown.abort(new Error('Runtime is shutting down.'));
        for (const sessionKey of this.messageScheduler.pendingSessionIds()
          .sort((left, right) => left.localeCompare(right))) {
          for (const item of this.messageScheduler.dropPending(sessionKey)) {
            queuedCancelledRequestIds.push(item.requestId);
            const delivery = this.settleQueuedRequest(item, 'shutdown');
            if (delivery) terminalFanout.push(delivery);
          }
        }
        this.turnInteractionManager.close();
        completed.push('turnInteractionManager');

        const convergence = () => Promise.allSettled([...this.inFlightRuns]);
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
            this.activeAborts.get(tree.sessionId)?.abort('shutdown');
          }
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
            const gate = this.requestGates.get(tree.requestId);
            const error = new Error(`Runtime request "${tree.requestId}" did not converge during shutdown.`);
            if (gate?.seal({ outcome: 'shutdown_nonconverged', error })) {
              nonconvergedRequestIds.push(tree.requestId);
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

        if (this.artifactReads.size > 0) {
          const drain = await budget.raceRemaining(Promise.allSettled([...this.artifactReads]));
          if (drain.outcome === 'deadline-exhausted') {
            residuals.push({
              owner: 'resource',
              phase: 'artifact-read-drain',
              message: 'Artifact reads did not close before the shutdown deadline.',
            });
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
        const protectedGenerations = [...new Set(
          [...this.activeRootGenerations.values()].map((tree) => tree.generation),
        )].sort((left, right) => left - right);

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
    params: RunTurnParams & { requestId: string; turnId: string },
    generationPin: RuntimeGenerationPin,
    tree: ActiveRootTree,
  ): Promise<RunTurnResult> {
    const agentState = this.captureAgentState();
    const snapshot = generationPin.snapshot;
    const builtinPublisher = snapshot.tools.resolve(PUBLISH_IMAGE)?.unitId === 'builtin-environment';
    const sandboxEnabled = this.resources.appConfig.agents.sandbox?.enabled === true;
    const supportsSessionFiles = process.platform === 'win32' || process.platform === 'linux';
    const sessionFilesPlan = sandboxEnabled && supportsSessionFiles
      ? this.resources.filesystemPlan
      : undefined;
    // Defensive stale cleanup for unexpected paths that bypassed normal finally cleanup.
    const stale = this.activeAborts.get(params.sessionId);
    if (stale) {
      log.warn('stale abort controller cleared (defensive)', { sessionKey: params.sessionId });
      this.activeAborts.delete(params.sessionId);
    }

    // Register this Turn's controller for abortTurn and shutdown.
    const controller = new AbortController();
    this.activeAborts.set(params.sessionId, controller);
    let parentRecord: ActiveParentTurn | undefined;

    try {
      await this.sessionCoordinator.admitMessage(
        params.sessionId,
        params.message,
      );

      if (params.reloadContextFiles) {
        await this.reloadContextFiles();
      }

      let sessionFilesDirectory: string | undefined;
      if (supportsSessionFiles && (params.promptMode !== 'none' || sessionFilesPlan)) {
        try {
          sessionFilesDirectory = await this.resources.sessionManager.prepareSessionWorkDirectory(params.sessionId, controller.signal);
        } catch (error) {
          if (!(error instanceof SessionWorkDirectoryError)) throw error;
          log.warn('Session files directory unavailable for this Turn', { sessionId: params.sessionId, error });
        }
      }
      const toolPolicy = builtinPublisher && !sessionFilesDirectory
        ? { isDenied: (name: string) => name === PUBLISH_IMAGE || agentState.rootToolPolicy.isDenied(name) }
        : agentState.rootToolPolicy;
      const visibleToolDefinitions = snapshot.tools.visibleDefinitions(
        toolPolicy,
      );
      let outputDirectory = sessionFilesDirectory;
      if (outputDirectory) {
        const hasBuiltinWriter = visibleToolDefinitions.some(({ name }) =>
          (name === 'write_file' || name === 'apply_patch') && snapshot.tools.resolve(name)?.unitId === 'builtin-environment');
        if (!hasBuiltinWriter || (sessionFilesPlan && !await canGrantSessionFiles(sessionFilesPlan, outputDirectory))) {
          outputDirectory = undefined;
        }
      }

      const resolvedModel = await new ModelResolver(snapshot.providers).resolve({
        reference: params.modelReference ?? snapshot.defaultModel,
        referenceSource: params.modelReference === undefined ? 'config-default' : 'turn-explicit',
        request: {
          tools: visibleToolDefinitions.length > 0,
          mediaKinds: Array.isArray(params.message)
            && params.message.some((block) => block.type === 'image' || block.type === 'image_attachment')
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
        const policy = createFilesystemPolicy(this.resources.filesystemPlan);
        if (!sandboxEnabled || await policy?.canWrite(directory)) hostTempDirectory = directory;
      }
      // The plan is the only authority for the shared exec directory; report it only when authored.
      const execTempDirectory = params.promptMode !== 'none'
        && visibleToolDefinitions.some(({ name }) => name === 'exec')
        ? execTempGrantRoot(this.resources.filesystemPlan)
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

      const userPrompt = await this.buildUserPrompt(params.message);

      const effectiveReference: ModelReference = Object.freeze({
        providerId: resolvedModel.identity.providerId,
        modelId: resolvedModel.identity.modelId,
      });
      const effectiveMaxLlmCalls =
        params.maxLlmCalls ?? agentState.agents.maxLlmCallsPerTurn;
      const approvalCapability = this.getApprovalCapability(params.turnId, params.sessionId);
      const userAuthorization = createRootUserAuthorization(params.message);
      const getPermissionState = () => this.sessionPermissions.get(params.sessionId);
      const canRequestToolApproval = () => this.canRequestToolApproval(params.turnId);
      const baseFilesystemPlan = this.resources.filesystemPlan;
      const filesDirectory = sessionFilesPlan ? sessionFilesDirectory : undefined;
      const resolveFilesystemPlan = baseFilesystemPlan && (async () => {
        controller.signal.throwIfAborted();
        const effective = filesDirectory ? await withSessionFilesGrant(baseFilesystemPlan, filesDirectory) : undefined;
        controller.signal.throwIfAborted();
        return effective ?? baseFilesystemPlan;
      });
      parentRecord = Object.freeze({
        requestId: params.requestId,
        sessionId: params.sessionId,
        depth: 0,
        turnId: params.turnId,
        rootTurnId: params.turnId,
        signal: controller.signal,
        skills: agentState.rootSkills,
        resolveFilesystemPlan,
        ...(builtinPublisher && sessionFilesDirectory ? { artifactWorkDirectory: sessionFilesDirectory } : {}),
        effectiveReference,
        contextFiles: Object.freeze([...this.resources.contextFiles]),
        registrySnapshot: snapshot,
        approvalCapability,
        getPermissionState,
        getUserAuthorization: userAuthorization.get,
        appendUserAuthorization: userAuthorization.append,
        canRequestToolApproval,
        getSessionPermissionMode: () =>
          this.sessionPermissions.get(params.sessionId).mode,
        registerChild: () => this.registerChild(params.turnId, tree),
      });
      this.activeParentTurns.set(params.turnId, parentRecord);
      const evaluator = createToolAuthorizationEvaluator({
        model: resolvedModel, policy: toolPolicy, agentHome: this.resources.agentHome,
        sandboxEnabled,
        resourceConstraints: this.resources.appConfig.agents.sandbox,
        sessionManager: this.resources.sessionManager, currentTask: params.message, child: false,
        getMode: getPermissionState, getUserAuthorization: userAuthorization.get,
      });
      const toolAuthorization = createToolAuthorizationPort({
        evaluator, approval: approvalCapability, canRequestApproval: canRequestToolApproval,
        sessionManager: this.resources.sessionManager, resolveFilesystemPlan,
      });

      const result = await this.resources.agentRunner.run({
        requestId: params.requestId,
        sessionId: params.sessionId,
        message: params.message,
        userPrompt,
        resolvedModel,
        ...(normalizedReasoning.preference === undefined
          ? {}
          : { reasoningPreference: normalizedReasoning.preference }),
        reasoningPolicy,
        systemPrompt,
        turnId: params.turnId,
        toolProjection: snapshot.tools,
        hookProjection: snapshot.hooks,
        toolPolicy,
        toolAuthorization,
        canRequestToolApproval,
        getSessionPermissionMode: () =>
          this.sessionPermissions.get(params.sessionId).mode,
        approvalCapability,
        maxLlmCalls: effectiveMaxLlmCalls,
        ...(agentState.agents.steeringEnabled
          ? {
              steeringSource: {
                claimReady: () => this.claimSteeringMessages(
                  params.sessionId,
                  params.turnId,
                  resolvedModel,
                ),
                waitUntilPotentiallyReady: (signal: AbortSignal) =>
                  this.messageScheduler.waitUntilReady(params.sessionId, signal),
              },
              prepareSteeringMessages: async (messages: SteeringMessage[]) =>
                Promise.all(messages.map(async (message) => ({
                  ...message,
                  userPrompt: await this.buildUserPrompt(message.content),
                }))),
            }
          : {}),
        compaction: this.resources.resolvedConfig.compaction,
        originMessageId: params.originMessageId,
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
    } finally {
      for (const messageId of this.steeringAttachmentMessages.get(params.turnId) ?? []) {
        this.releaseLiveAttachmentMessage(messageId);
      }
      this.steeringAttachmentMessages.delete(params.turnId);
      if (parentRecord && this.activeParentTurns.get(params.turnId) === parentRecord) {
        this.activeParentTurns.delete(params.turnId);
      }
      // Remove only the controller registered by this Turn.
      if (this.activeAborts.get(params.sessionId) === controller) {
        this.activeAborts.delete(params.sessionId);
      }
    }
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
  ): SteeringMessage[] {
    const claimed = this.messageScheduler.claimReady(
      sessionKey,
      (item) => this.isSteeringCompatible(item, resolvedModel),
    );

    for (const item of claimed) {
      if (this.liveAttachmentMessages.has(item.originMessageId)) {
        const tracked = this.steeringAttachmentMessages.get(turnId) ?? [];
        tracked.push(item.originMessageId);
        this.steeringAttachmentMessages.set(turnId, tracked);
      }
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

    return claimed.map((item) => ({
      role: 'user',
      content: item.message,
      messageId: item.originMessageId,
      ...(item.reasoningPreference === undefined
        ? {}
        : { reasoning: item.reasoningPreference }),
    }));
  }

  private isSteeringCompatible(
    item: QueuedUserMessage,
    resolvedModel: ResolvedModel,
  ): boolean {
    const mediaKinds = Array.isArray(item.message)
      && item.message.some((block) => block.type === 'image' || block.type === 'image_attachment')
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
