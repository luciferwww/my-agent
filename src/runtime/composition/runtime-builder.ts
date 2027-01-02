import { isDeepStrictEqual } from 'node:util';
import {
  ChannelOperationError,
  ChannelCompletionObserver,
  ChannelRunRequest,
  ChannelRuntimeBinding,
  ChannelEventRouting,
  ChannelRuntimeHost,
  ApprovalRequest,
  TurnInteractionResponse,
} from '../../core/channel/index.js';
import type { SettingsActionRequest, SettingsCapability } from '../../core/settings/index.js';
import type { AgentEvent } from '../../core/runner/index.js';
import type {
  SessionPermissionMode,
  SessionPermissionState,
} from '../../core/approval/index.js';
import { AgentRunner, createToolControl } from '../../core/runner/index.js';
import { Logger } from '../../platform/logger/index.js';
import { MemoryManager } from '../../core/memory/index.js';
import { SystemPromptBuilder } from '../../core/prompt/index.js';
import {
  SessionError,
  SessionManager,
  type SessionHistoryQuery,
} from '../../core/session/index.js';
import { bootstrapRuntime } from './bootstrap.js';
import { acquireExtensions } from '../../extension/acquisition/index.js';
import {
  CompositionCoordinator,
  type RuntimeSnapshotAccess,
} from './composition-coordinator.js';
import type {
  RuntimeApplication,
  RuntimeHandle,
} from './runtime-composition.js';
import type {
  RuntimeAppOptions,
  RuntimeBuiltinToolOptions,
  RuntimeDependencies,
  RuntimeLifecycleState,
  RuntimeResourceSet,
  SandboxRuntime,
  RuntimeShutdownReport,
} from '../types.js';
import { RuntimeLifecycleLedger } from './runtime-lifecycle.js';
import { RuntimeCompositionManager } from './runtime-composition-manager.js';
import { SandboxRuntimeState, type SandboxRuntimeCandidate } from './sandbox-runtime.js';
import { RuntimeReloadBlockedError } from './reload-coordinator.js';
import { SettingsManager, settingsFailure } from '../settings/index.js';
import { AgentPolicyState, type AppliedAgentState } from '../policy/agent-policy-state.js';
import {
  RuntimeUnitCatalog,
  createLoadedRuntimeUnit,
  type LoadedRuntimeUnit,
} from './runtime-unit.js';
import {
  resolveSubagentCapabilities,
} from '../../core/subagent/index.js';
import { SubagentExecutor } from '../../core/subagent/SubagentExecutor.js';
import { createApplicationToolPolicy } from '../policy/tool-approval-policy.js';
import { createToolAuthorizationEvaluator } from '../policy/smart-approval.js';
import { createToolAuthorizationPort } from '../policy/tool-authorization.js';
import { createBuiltinLlmProviderUnit } from '../../builtins/providers/builtin/index.js';
import { createMemoryToolsContribution } from '../../builtins/tools/memory/index.js';
import { createTaskToolContribution } from '../../builtins/tools/task/index.js';
import { createSkillToolContribution } from '../../builtins/tools/skill/index.js';
import { discoverSkills } from '../../core/skills/index.js';
import { getHostPathReads } from '../../builtins/tools/environment/index.js';
import {
  assertPlanExecTemp,
  assertPlanPaths,
  createEnvironmentContribution,
  createFilesystemPlan,
  createMxcCommandRunner,
  deriveEffectiveFilesystemPlan,
  ensureExecTempDirectory,
  getSandboxDependencyReads,
  isSandboxModeEnabled,
  resolveExecTempDirectory,
  resolvePermissivePlatformPolicy,
  resolveSandboxConfig,
  processRegistry,
  runCommand,
  type SandboxConfig,
  type SandboxMode,
} from '../../builtins/tools/environment/index.js';
import { createSubagentDelegationPort } from '../subagent-orchestration.js';
import { getToolTurnAuthority } from '../../core/tools/execution.js';
import type { ActiveParentTurn } from '../subagent-orchestration.js';
import type { MessageRouteContext } from '../scheduling/queue-types.js';
import { classifyRuntimeError } from '../errors.js';
import {
  RuntimeDeadlineBudget,
  createSystemRuntimeDeadlineDriver,
  resolveRuntimeDeadlinePolicy,
} from '../runtime-deadline.js';
import {
  acquireAgentHomeLock,
  type AgentHomeLock,
} from './agent-home-lock.js';

const log = Logger.get('RuntimeBuilder');
const SESSION_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

export interface RuntimeApplicationKernel {
  readonly application: RuntimeApplication;
  onChannelMessage(binding: ChannelRuntimeBinding, request: ChannelRunRequest): Promise<void>;
  onInteractionResponse(binding: ChannelRuntimeBinding, response: TurnInteractionResponse): void;
  getPendingApprovals(sessionId?: string): readonly ApprovalRequest[];
  isExecutionAwaitingDecision(sessionId: string, executionId: string): boolean;
  querySessionsNeedingAbort(): string[];
  abortTurn(sessionId: string): { aborted: boolean; dropped: number };
  blockingTurnIds(generation: number): readonly string[];
  hasActiveExecutionTree(sessionId: string): boolean;
  abortGeneration(generation: number): readonly string[];
  onSandboxRuntimePublished(sandboxEnabled: boolean): void;
  channelBindingsForTurn(turnId: string): readonly ChannelRuntimeBinding[] | undefined;
  presentationRouteForEvent(event: AgentEvent): ChannelEventRouting | undefined;
  shouldDeliverAgentEvent(event: AgentEvent): boolean;
  close(reason?: string, budget?: RuntimeDeadlineBudget): Promise<RuntimeShutdownReport>;
}

export interface RuntimeApplicationKernelInput {
  readonly settings: SettingsCapability;
  readonly resources: RuntimeResourceSet;
  readonly state: RuntimeLifecycleState;
  readonly captureAgentState: () => AppliedAgentState;
  readonly captureSandboxRuntime: () => SandboxRuntime;
  readonly activeParentTurns: Map<string, ActiveParentTurn>;
  readonly routeContextByTurn: Map<string, MessageRouteContext>;
  readonly onEvent?: RuntimeAppOptions['onEvent'];
  readonly channelCompletionObserver: ChannelCompletionObserver;
  readonly fanoutAgentEvent: (event: AgentEvent) => Promise<void>;
  readonly snapshotAccess: RuntimeSnapshotAccess;
}

export type RuntimeApplicationKernelFactory = (
  input: RuntimeApplicationKernelInput,
) => RuntimeApplicationKernel;

export async function buildRuntimeHandle(
  options: RuntimeAppOptions,
  createApplication: RuntimeApplicationKernelFactory,
): Promise<RuntimeHandle> {
  const deadlinePolicy = resolveRuntimeDeadlinePolicy(options.deadlinePolicy);
  const deadlineDriver = options.deadlineDriver ?? createSystemRuntimeDeadlineDriver();
  const dependencies = createRuntimeDependencies(options.dependencies);
  const agentHomeLock = await acquireAgentHomeLock(options.agentHome);
  const lifecycleLedger = new RuntimeLifecycleLedger();
  const coordinator = new CompositionCoordinator(lifecycleLedger);
  let kernel: RuntimeApplicationKernel | undefined;
  let compositionManager: RuntimeCompositionManager | undefined;
  let settingsManager: SettingsManager | undefined;
  const settings: SettingsCapability = Object.freeze({
    execute(request: SettingsActionRequest) {
      if (kernel && settingsManager) return settingsManager.execute(request);
      return Promise.resolve(settingsFailure(
        request, kernel ? 'settings_unavailable' : 'settings_not_ready',
        kernel ? 'Settings require a persisted startup configuration.' : 'Runtime Settings are not ready.',
      ));
    },
  });
  const userObserver = options.onAgentEvent;
  const pendingTerminalFanouts = new Map<
    string,
    { readonly owner: string; readonly eventType: string; readonly promise: Promise<void> }
  >();
  const fanoutFailures: Array<{ owner: string; eventType: string; message: string }> = [];
  const previewSends = new WeakSet<ChannelRuntimeBinding>();
  const previewFailures = new WeakSet<ChannelRuntimeBinding>();
  const sessionPermissionListeners = new Set<(state: SessionPermissionState) => void>();
  let sandboxState: SandboxRuntimeState;
  let unsubscribeSessionPermissionBridge: (() => void) | undefined;
  let fanoutSequence = 0;

  const fanoutAgentEvent = (event: AgentEvent): Promise<void> => {
    if (kernel && !kernel.shouldDeliverAgentEvent(event)) {
      log.info('late Agent terminal event suppressed', {
        eventType: event.type,
        requestId: 'requestId' in event ? event.requestId : undefined,
      });
      return Promise.resolve();
    }
    const turnId = 'turnId' in event && typeof event.turnId === 'string'
      ? event.turnId
      : undefined;
    const routing = kernel?.presentationRouteForEvent(event);
    const ownerTurnId = routing?.rootTurnId ?? turnId;
    const channels = ownerTurnId
      ? kernel?.channelBindingsForTurn(ownerTurnId) ?? compositionManager?.currentChannelBindings() ?? []
      : compositionManager?.currentChannelBindings() ?? [];
    if (event.type === 'tool_output_delta') {
      for (const channel of channels) {
        if (previewSends.has(channel)) continue;
        const reportFailure = (): void => {
          if (previewFailures.has(channel)) return;
          previewFailures.add(channel);
          log.warn('Tool output preview send failed', { channelId: channel.id });
        };
        try {
          const delivery = channel.send(event, routing);
          if (delivery) {
            previewSends.add(channel);
            void delivery.catch(reportFailure).finally(() => previewSends.delete(channel));
          }
        } catch {
          reportFailure();
        }
      }
      return Promise.resolve();
    }
    const deliveries: Promise<void>[] = [];
    const terminal = event.type === 'run_end' || event.type === 'request_end'
      || event.type === 'subagent_end' || event.type === 'background_executions';
    const track = (
      owner: string,
      invoke: () => unknown,
    ): void => {
      const token = `${++fanoutSequence}:${owner}:${event.type}`;
      let operation: Promise<void>;
      try {
        operation = Promise.resolve(invoke()).then(() => undefined);
      } catch (error) {
        operation = Promise.reject(error);
      }
      const settled = operation.then(
        () => undefined,
        (error: unknown) => {
          const failure = { owner, eventType: event.type, message: messageOf(error) };
          fanoutFailures.push(failure);
          log.warn('Agent event Fanout target failed', {
            owner,
            eventType: event.type,
            error: failure.message,
          });
        },
      ).finally(() => pendingTerminalFanouts.delete(token));
      if (terminal) {
        pendingTerminalFanouts.set(token, { owner, eventType: event.type, promise: settled });
      }
      deliveries.push(settled);
    };
    for (const channel of channels) {
      track(`channel:${channel.id}`, () => channel.send(event, routing));
    }
    if (userObserver && event.type !== 'tool_output_terminal') {
      track('observer:onAgentEvent', () => userObserver(event));
    }
    return Promise.all(deliveries).then(() => undefined);
  };

  const channelHost: ChannelRuntimeHost = Object.freeze({
    onMessage(binding: ChannelRuntimeBinding, request: ChannelRunRequest) {
      if (!kernel) {
        return Promise.reject(new Error('Runtime Channel ingress is not ready.'));
      }
      return kernel.onChannelMessage(binding, request);
    },
    onInteractionResponse(binding: ChannelRuntimeBinding, response: TurnInteractionResponse) {
      if (!kernel) throw new Error('Runtime Approval ingress is not ready.');
      kernel.onInteractionResponse(binding, response);
    },
    capabilities: Object.freeze({
      settings,
      modelCatalog: Object.freeze({
        getSnapshot(signal?: AbortSignal) {
          if (!kernel) throw new Error('Runtime Model Catalog is not ready.');
          return kernel.application.getModelCatalog(signal);
        },
      }),
      abort: Object.freeze({
        querySessionsNeedingAbort(): string[] {
          return kernel?.querySessionsNeedingAbort() ?? [];
        },
        abortTurn(sessionId: string) {
          return kernel?.abortTurn(sessionId) ?? { aborted: false, dropped: 0 };
        },
      }),
      sandbox: Object.freeze({
        getMode: () => sandboxState.getMode(),
        onModeChanged: (handler: (mode: SandboxMode) => void) => sandboxState.onModeChanged(handler),
      }),
      backgroundTools: Object.freeze({
        list(sessionId: string) {
          return bootstrap.resources.sessionExecutions.listBackgroundTools(sessionId);
        },
        onChanged(handler: (sessionId: string) => void) {
          return bootstrap.resources.sessionExecutions.onBackgroundToolsChanged(sessionId => {
            try {
              handler(sessionId);
            } catch (error) {
              log.warn('Background Tool list listener failed', { sessionId, error: messageOf(error) });
            }
          });
        },
        abort(executionId: string) {
          return bootstrap.resources.sessionExecutions.abortTool(executionId);
        },
      }),
      approvals: Object.freeze({
        getPending(sessionId?: string) {
          if (!kernel) throw new Error('Runtime Approval capability is not ready.');
          return kernel.getPendingApprovals(sessionId);
        },
      }),
      chatSessions: Object.freeze({
        createSession(input?: {
          permissionMode?: SessionPermissionMode;
          originClientId?: string;
        }) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.createSession(input));
        },
        listSessions(input?: { archived?: boolean }) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.listSessions(input));
        },
        renameSession(sessionId: string, title: string | null) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.renameSession(sessionId, title));
        },
        archiveSession(sessionId: string) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.archiveSession(sessionId));
        },
        unarchiveSession(sessionId: string) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.unarchiveSession(sessionId));
        },
        deleteSession(sessionId: string) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.deleteSession(sessionId));
        },
        forkSession(sessionId: string, entryId?: string) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Chat Session capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.forkSession(sessionId, entryId));
        },
        getPermissionMode(sessionId: string) {
          if (!kernel) throw new Error('Runtime Chat Session capability is not ready.');
          const { application } = kernel;
          return invokeSessionCapabilitySync(
            () => application.getSessionPermissionMode(sessionId),
          );
        },
        validatePermissionMode(mode: SessionPermissionMode) {
          if (!kernel) throw new Error('Runtime Chat Session capability is not ready.');
          kernel.application.validateSessionPermissionMode(mode);
        },
        setPermissionMode(input: {
          sessionId: string;
          mode: SessionPermissionMode;
          originClientId?: string;
        }) {
          if (!kernel) throw new Error('Runtime Chat Session capability is not ready.');
          const { application } = kernel;
          return invokeSessionCapabilitySync(
            () => application.setSessionPermissionMode(input),
          );
        },
        onPermissionModeChanged(handler: (state: SessionPermissionState) => void) {
          sessionPermissionListeners.add(handler);
          return () => sessionPermissionListeners.delete(handler);
        },
      }),
      sessionObservation: Object.freeze({
        resolveSession(sessionId: string) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Session observation capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.resolveSession(sessionId));
        },
        getHistory(query: SessionHistoryQuery) {
          if (!kernel) {
            return Promise.reject(new Error('Runtime Session observation capability is not ready.'));
          }
          const { application } = kernel;
          return invokeSessionCapability(() => application.getSessionHistory(query));
        },
      }),
    }),
  });

  let bootstrap!: Awaited<ReturnType<typeof bootstrapRuntime>>;
  let bootstrapCleanupConverged = false;
  try {
    bootstrap = await bootstrapRuntime({
      ...options,
      onAgentEvent: fanoutAgentEvent,
    }, dependencies, {
      driver: deadlineDriver,
      timeoutMs: deadlinePolicy.candidateCleanupMs,
      onCleanupCompleted: (converged) => { bootstrapCleanupConverged = converged; },
    });
  } catch (error) {
    await releaseAgentHomeLockAfterFailure(agentHomeLock, error, bootstrapCleanupConverged);
  }

  try {
    const activeParentTurns = new Map<string, ActiveParentTurn>();
    const routeContextByTurn = new Map<string, MessageRouteContext>();
    const prepareSandboxRuntime = async (config: SandboxConfig): Promise<SandboxRuntimeCandidate> => {
      if (!isSandboxModeEnabled(config.mode)) return { config };
      const platformPolicy = config.mode === 'permissive'
        ? await resolvePermissivePlatformPolicy(options.agentHome)
        : undefined;
      const dependencyReads = await getSandboxDependencyReads();
      const hostPathReads = await getHostPathReads(process.env.PATH, options.agentHome, config);
      // Share the Exec temporary directory through the plan so file tools can read command output files.
      const execTempDirectory = await ensureExecTempDirectory(await resolveExecTempDirectory());
      const staticPlan = createFilesystemPlan(
        config, dependencyReads, hostPathReads, execTempDirectory, platformPolicy,
      );
      if (!staticPlan) throw new Error('Enabled Sandbox requires a filesystem plan.');
      assertPlanPaths(staticPlan, dependencyReads);
      assertPlanExecTemp(staticPlan, execTempDirectory);
      const commandRunner = await bootstrap.dependencies.createSandboxCommandRunner(
        config, options.agentHome, dependencyReads,
      );
      return {
        config,
        commandRunner,
        createTurnFilesystemPlan: () => deriveEffectiveFilesystemPlan({
          config, dependencyReads, hostPathReads, execTempDirectory, platformPolicy,
        }),
      };
    };
    const initialSandboxRuntime = await prepareSandboxRuntime(
      resolveSandboxConfig(bootstrap.resources.appConfig.agents.sandbox),
    );
    sandboxState = new SandboxRuntimeState(initialSandboxRuntime, (mode, error) => {
      log.warn('Sandbox mode listener failed', { mode, error: messageOf(error) });
    });
    const applySandboxConfiguration = async (configuration: SandboxConfig) => {
      if (isDeepStrictEqual(sandboxState.capture().config, configuration)) {
        return { outcome: 'already-equal' as const };
      }
      let candidate: SandboxRuntimeCandidate;
      try {
        candidate = await prepareSandboxRuntime(configuration);
      } catch (error) {
        return { outcome: 'failed' as const, error };
      }
      const activeKernel = kernel;
      if (!activeKernel) {
        return { outcome: 'failed' as const, error: new Error('Runtime Application kernel is not ready.') };
      }
      const previousMode = sandboxState.getMode();
      sandboxState.publish(candidate);
      activeKernel.onSandboxRuntimePublished(isSandboxModeEnabled(configuration.mode));
      sandboxState.notifyModeChanged(previousMode);
      return {
        outcome: 'applied' as const,
        warnings: isSandboxModeEnabled(configuration.mode) && configuration.network === 'outbound-and-loopback'
          ? [{
            code: 'sandbox_host_loopback',
            message: 'Sandbox host-loopback access is bidirectional; commands and dependencies can reach local services that may trust localhost.',
          }]
          : [],
      };
    };
    const resources = { ...bootstrap.resources };
    let agentPolicies!: AgentPolicyState;
    const assembly = await assembleLoadedRuntimeUnits({
      options,
      acquiredUnits: bootstrap.acquiredUnits,
      resources,
      sandboxRuntime: sandboxState.capture(),
      getSandboxRuntime: () => sandboxState.capture(),
      dependencies: bootstrap.dependencies,
      activeParentTurns,
      routeContextByTurn,
      captureAgentState: () => agentPolicies.capture(),
      onAgentEvent: fanoutAgentEvent,
    });
    compositionManager = new RuntimeCompositionManager(
      new RuntimeUnitCatalog(assembly),
      coordinator,
      lifecycleLedger,
      channelHost,
      {
        llmConfiguration: bootstrap.resources.appConfig.llm,
        toolControl: createToolControl(
          resources.sessionExecutions,
          (sessionId, executionId) => {
            if (!kernel) throw new Error('Runtime Application kernel is not ready.');
            return kernel.isExecutionAwaitingDecision(sessionId, executionId);
          },
          failure => log.error('Tool execution cancellation failed', failure),
        ),
        createBuiltinProviderUnit: bootstrap.dependencies.createBuiltinProviderUnit,
        candidateCleanupTimeoutMs: deadlinePolicy.candidateCleanupMs,
        retirementDrainTimeoutMs: deadlinePolicy.retirementGracefulDrainMs,
        retirementAbortTimeoutMs: deadlinePolicy.retirementAbortConvergenceMs,
      },
    );
    const registrySnapshot = await compositionManager.start();
    const registeredToolNames = new Set(
      registrySnapshot.tools.definitions.map((tool) => tool.name),
    );
    agentPolicies = new AgentPolicyState(
      bootstrap.resources.appConfig,
      bootstrap.resources.agentDefinitions,
      () => kernel ? new Set(kernel.application.getToolNames()) : registeredToolNames,
      { agentId: options.agentId, envOverrides: options.envOverrides, cliOverrides: options.cliOverrides },
    );
    for (const diagnostic of agentPolicies.diagnostics()) {
      if (diagnostic.code === 'definition_unavailable') log.warn('Agent override diagnostic', diagnostic);
    }

    const startupContext = options.startupContext;
    const editingDocument = startupContext?.configuration.document;
    if (startupContext && editingDocument !== undefined) {
      settingsManager = new SettingsManager({
        agentHome: options.agentHome,
        document: editingDocument,
        startupMemoryEnabled: bootstrap.resources.appConfig.agents.memory.enabled,
        startupSandboxConfig: bootstrap.resources.appConfig.agents.sandbox,
        getAppliedSandboxConfig: () => sandboxState.capture().config,
        agentPolicies,
        environment: startupContext.environment,
        extensionMetadata: bootstrap.extensionMetadata,
        snapshotAccess: coordinator.createSnapshotAccess(),
        createBuiltinProviderUnit: bootstrap.dependencies.createBuiltinProviderUnit,
        deadlineDriver,
        getProviderUnitId: (providerId) => compositionManager!.getProviderUnitId(providerId),
        getModelCatalog: () => {
          if (!kernel) throw new Error('Runtime Model Catalog is not ready.');
          return kernel.application.getModelCatalog();
        },
        applyLlmConfiguration: (configuration) => compositionManager!.applyLlmConfiguration(configuration),
        applySandboxConfiguration,
      });
    }
    kernel = createApplication({
      settings,
      resources,
      state: bootstrap.state,
      captureAgentState: () => agentPolicies.capture(),
      captureSandboxRuntime: () => sandboxState.capture(),
      activeParentTurns,
      routeContextByTurn,
      onEvent: options.onEvent,
      channelCompletionObserver: compositionManager,
      fanoutAgentEvent,
      snapshotAccess: coordinator.createSnapshotAccess(),
    });
    unsubscribeSessionPermissionBridge = kernel.application.onSessionPermissionModeChanged(
      (state) => {
        for (const listener of sessionPermissionListeners) {
          try {
            listener(state);
          } catch (error) {
            log.warn('Session permission listener failed', {
              sessionId: state.sessionId,
              error: messageOf(error),
            });
          }
        }
      },
    );
    compositionManager.setGenerationConvergence(Object.freeze({
      blockingTurnIds: (generation: number) => kernel!.blockingTurnIds(generation),
      abortGeneration: (generation: number) => kernel!.abortGeneration(generation),
    }));
    options.onEvent?.({
      type: 'app_ready',
      agentHome: options.agentHome,
      contextVersion: bootstrap.state.contextVersion,
      toolNames: registrySnapshot.tools.definitions.map((tool) => tool.name),
      channelIds: registrySnapshot.channels.bindings.map((channel) => channel.id),
      memoryEnabled: bootstrap.resources.memoryManager !== null,
    });
    emitStartupDiagnostics(options, registrySnapshot);
  } catch (error) {
    let cleanupConverged = !(error instanceof RuntimeReloadBlockedError);
    try {
      unsubscribeSessionPermissionBridge?.();
      options.onEvent?.({ type: 'error', info: classifyRuntimeError('startup', error) });
      const cleanupBudget = new RuntimeDeadlineBudget(deadlineDriver, deadlinePolicy);
      settingsManager?.beginShutdown(cleanupBudget);
      compositionManager?.beginShutdown(cleanupBudget);
      const settingsCleanup = await settingsManager?.shutdown(cleanupBudget);
      if (settingsCleanup?.failed.length || settingsCleanup?.residuals.length) cleanupConverged = false;
      for (const failure of settingsCleanup?.failed ?? []) {
        log.error('Settings cleanup after Runtime application creation failure failed', { resource: failure.resource });
      }
      for (const residual of settingsCleanup?.residuals ?? []) {
        log.error('Settings cleanup after Runtime application creation failure did not converge', { phase: residual.phase });
      }
      const report = await compositionManager?.shutdown(cleanupBudget);
      if (report?.failed.length || report?.residuals.length || report?.pending.length) cleanupConverged = false;
      for (const failure of report?.failed ?? []) {
        log.warn('Unit cleanup after Runtime application creation failure failed', {
          instanceId: failure.instanceId,
          error: failure.message,
        });
      }
      const memoryManager = bootstrap.resources.memoryManager as {
        close?: () => void | Promise<void>;
      } | null;
      const cleanups: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
        ['sessionManager', () => bootstrap.resources.sessionManager.close()],
        ['managedProcesses', () => bootstrap.resources.managedProcessLifecycle.shutdown()],
        ...(typeof memoryManager?.close === 'function'
          ? [['memoryManager', () => memoryManager.close!()] as const] : []),
        ['logger', () => Logger.close()],
      ];
      for (const [resource, cleanup] of cleanups) {
        const result = await cleanupBudget.raceRemainingLazy(() => Promise.resolve().then(cleanup));
        if (result.outcome !== 'completed') {
          cleanupConverged = false;
          log.warn('Resource cleanup after Runtime application creation failure did not complete', {
            resource,
            outcome: result.outcome,
            ...(result.outcome === 'failed' ? { error: result.message } : {}),
          });
        }
      }
    } catch (cleanupError) {
      reportRetainedAgentHomeLock('startup cleanup failed');
      throw new AggregateError([error, cleanupError], 'Runtime startup and its cleanup failed; Agent Home remains locked until process exit.');
    }
    await releaseAgentHomeLockAfterFailure(agentHomeLock, error, cleanupConverged);
  }

  const maintenanceAbort = new AbortController();
  let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
  let maintenancePass: Promise<void> | undefined;
  const scheduleMaintenance = (delay: number): void => {
    maintenanceTimer = setTimeout(() => {
      const { sessionManager } = bootstrap.resources;
      const signal = maintenanceAbort.signal;
      maintenancePass = sessionManager.sweepExpiredSubagentTranscripts(signal)
        .then(() => sessionManager.sweepOrphanedWorkDirectories(
          signal,
          (sessionId) => kernel!.hasActiveExecutionTree(sessionId),
        ).catch(error => {
          if (!signal.aborted) log.warn('Session work directory maintenance failed', { error: messageOf(error) });
        }))
        .catch(error => {
          if (!signal.aborted) log.warn('Session maintenance failed', { error: messageOf(error) });
        })
        .finally(() => {
          if (!maintenanceAbort.signal.aborted) scheduleMaintenance(SESSION_MAINTENANCE_INTERVAL_MS);
        });
    }, delay);
    maintenanceTimer.unref?.();
  };
  scheduleMaintenance(0);

  let closePromise: Promise<RuntimeShutdownReport> | undefined;
  const close = (reason?: string): Promise<RuntimeShutdownReport> => {
    if (closePromise) return closePromise;
    maintenanceAbort.abort();
    clearTimeout(maintenanceTimer);
    const budget = new RuntimeDeadlineBudget(deadlineDriver, deadlinePolicy);
    settingsManager?.beginShutdown(budget);
    compositionManager!.beginShutdown(budget);
    closePromise = (async () => {
      const applicationReport = await kernel!.close(reason, budget);
      const completed = [...applicationReport.completed];
      const failed = [...applicationReport.failed];
      const residuals = [...applicationReport.residuals];
      if (settingsManager) {
        const settingsReport = await settingsManager.shutdown(budget);
        residuals.push(...settingsReport.residuals);
        failed.push(...settingsReport.failed);
        if (settingsReport.residuals.length === 0 && settingsReport.failed.length === 0) completed.push('settings');
      }

      if (bootstrap.resources.sessionExecutions.hasLiveExecutions()) {
        residuals.push({
          owner: 'resource',
          phase: 'session-cleanup',
          message: 'Session resources are retained until process exit because tool executions have not converged.',
        }, {
          owner: 'resource',
          phase: 'managed-process-cleanup',
          message: 'Managed process resources are retained until process exit because tool executions have not converged.',
        });
      } else {
        const sessionCleanup = await budget.raceRemainingLazy(
          async () => {
            await maintenancePass;
            await bootstrap.resources.sessionManager.close();
          },
        );
        if (sessionCleanup.outcome === 'completed') {
          completed.push('sessionManager');
        } else if (sessionCleanup.outcome === 'failed') {
          failed.push({ resource: 'sessionManager', message: sessionCleanup.message });
        } else {
          residuals.push({
            owner: 'resource',
            phase: 'session-cleanup',
            message: 'Session cleanup did not converge before the shutdown deadline.',
          });
        }

        const processCleanup = await budget.raceRemainingLazy(
          () => bootstrap.resources.managedProcessLifecycle.shutdown(),
        );
        if (processCleanup.outcome === 'completed') {
          completed.push('managedProcesses');
        } else if (processCleanup.outcome === 'failed') {
          failed.push({ resource: 'managedProcesses', message: processCleanup.message });
        } else {
          residuals.push({
            owner: 'resource',
            phase: 'managed-process-cleanup',
            message: 'Managed process cleanup did not converge before the shutdown deadline.',
          });
        }
      }

      const pendingFanouts = [...pendingTerminalFanouts.values()];
      if (pendingFanouts.length > 0) {
        const fanout = await budget.raceRemaining(Promise.allSettled(
          pendingFanouts.map((entry) => entry.promise),
        ));
        if (fanout.outcome !== 'completed') {
          for (const entry of pendingFanouts) {
            residuals.push({
              owner: 'fanout',
              phase: 'terminal-fanout',
              message: `Terminal ${entry.eventType} delivery to ${entry.owner} did not converge.`,
            });
          }
        }
      }
      for (const failure of fanoutFailures) {
        failed.push({
          resource: failure.owner,
          message: `${failure.eventType}: ${failure.message}`,
        });
      }

      const unitReport = await compositionManager!.shutdown(budget);
      unsubscribeSessionPermissionBridge?.();
      unsubscribeSessionPermissionBridge = undefined;
      completed.push(...unitReport.completed);
      failed.push(...unitReport.failed.map((failure) => ({
        resource: failure.instanceId,
        message: failure.message,
      })));
      residuals.push(...unitReport.residuals);

      const memoryManager = bootstrap.resources.memoryManager as {
        close?: () => void | Promise<void>;
      } | null;
      if (typeof memoryManager?.close === 'function') {
        if (budget.remaining() <= 0) {
          residuals.push({
            owner: 'resource',
            phase: 'memory-close',
            message: 'Memory close was not started because the shutdown deadline was exhausted.',
          });
        } else {
          const memoryClose = await budget.raceRemaining(
            Promise.resolve().then(() => memoryManager.close!()),
          );
          if (memoryClose.outcome === 'completed') {
            completed.push('memoryManager');
          } else if (memoryClose.outcome === 'failed') {
            failed.push({ resource: 'memoryManager', message: memoryClose.message });
          } else {
            residuals.push({
              owner: 'resource',
              phase: 'memory-close',
              message: 'Memory close did not converge before the shutdown deadline.',
            });
          }
        }
      }

      if (budget.remaining() > 0) {
        const loggerClose = await budget.raceRemaining(Logger.close());
        if (loggerClose.outcome === 'completed') completed.push('logger');
        else if (loggerClose.outcome === 'failed') {
          failed.push({ resource: 'logger', message: loggerClose.message });
        } else {
          residuals.push({
            owner: 'resource',
            phase: 'logger-close',
            message: 'Logger close did not converge before the shutdown deadline.',
          });
        }
      } else {
        residuals.push({
          owner: 'resource',
          phase: 'logger-close',
          message: 'Logger close was not started because the shutdown deadline was exhausted.',
        });
      }

      let released = false;
      if (applicationReport.outcome === 'completed' && failed.length === 0 && residuals.length === 0) {
        try {
          await agentHomeLock.release();
          completed.push('agentHomeLock');
          released = true;
        } catch (error) {
          failed.push({ resource: 'agentHomeLock', message: messageOf(error) });
        }
      }
      if (!released) {
        residuals.push({
          owner: 'resource',
          phase: 'agent-home-lock',
          message: 'Agent Home ownership is retained until process exit because cleanup could not be confirmed.',
        });
        reportRetainedAgentHomeLock('shutdown cleanup could not be confirmed');
      }

      return sealShutdownReport({
        outcome: residuals.length > 0 || budget.remaining() <= 0
          ? 'deadline-exhausted'
          : applicationReport.outcome,
        reason: applicationReport.reason,
        startedAt: applicationReport.startedAt,
        finishedAt: Date.now(),
        completed,
        failed,
        turns: applicationReport.turns,
        instanceStops: {
          completedInstanceIds: unitReport.completed,
          failedInstanceIds: unitReport.failed.map((entry) => entry.instanceId),
          pendingInstanceIds: unitReport.pending,
          skippedProtectedInstanceIds: unitReport.skippedProtected,
        },
        residuals,
      });
    })().catch((error: unknown) => {
      reportRetainedAgentHomeLock('shutdown failed');
      throw error;
    });
    return closePromise;
  };

  return Object.freeze({
    application: kernel!.application,
    composition: compositionManager!.compositionControl(),
    close,
  });
}

async function releaseAgentHomeLockAfterFailure(
  lock: AgentHomeLock,
  startupError: unknown,
  cleanupConverged: boolean,
): Promise<never> {
  if (!cleanupConverged) {
    reportRetainedAgentHomeLock('startup cleanup could not be confirmed');
    throw startupError;
  }
  try {
    await lock.release();
  } catch (releaseError) {
    throw new AggregateError(
      [startupError, releaseError],
      'Runtime startup failed and the agent home lock could not be released.',
    );
  }
  throw startupError;
}

function reportRetainedAgentHomeLock(reason: string): void {
  process.stderr.write(`[Runtime] Agent Home lock retained until process exit: ${reason}.\n`);
}

async function invokeSessionCapability<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throwChannelOperationError(error);
  }
}

function invokeSessionCapabilitySync<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throwChannelOperationError(error);
  }
}

function throwChannelOperationError(error: unknown): never {
  if (error instanceof SessionError) {
    throw new ChannelOperationError(error.code, error.message, { cause: error });
  }
  throw error;
}

async function assembleLoadedRuntimeUnits(params: {
  readonly options: RuntimeAppOptions;
  readonly acquiredUnits: readonly LoadedRuntimeUnit[];
  readonly resources: RuntimeResourceSet;
  readonly sandboxRuntime: SandboxRuntime;
  readonly getSandboxRuntime: () => SandboxRuntime;
  readonly dependencies: RuntimeDependencies;
  readonly activeParentTurns: Map<string, ActiveParentTurn>;
  readonly routeContextByTurn: Map<string, MessageRouteContext>;
  readonly captureAgentState: () => AppliedAgentState;
  readonly onAgentEvent: (event: AgentEvent) => Promise<void>;
}): Promise<readonly LoadedRuntimeUnit[]> {
  const { options, resources, dependencies } = params;
  const builtinProviderConfig = resources.appConfig.llm.builtin;
  const { config: sandbox } = params.sandboxRuntime;
  const commandRunnerForTurn: NonNullable<RuntimeBuiltinToolOptions['commandRunner']> = (runOptions) => {
    if (!runOptions.turnId) {
      const current = params.getSandboxRuntime();
      if (isSandboxModeEnabled(current.config.mode)) {
        throw new Error('Enabled Sandbox command requires an active Turn.');
      }
      return (current.commandRunner ?? runCommand)(runOptions);
    }
    const turn = params.activeParentTurns.get(runOptions.turnId);
    if (!turn) throw new Error('Exec command has no active Root or Child Turn.');
    if (!isSandboxModeEnabled(turn.sandboxRuntime.config.mode)) return runCommand(runOptions);
    const capturedRunner = turn.sandboxRuntime.commandRunner;
    if (!capturedRunner) throw new Error('Enabled Sandbox requires a command runner.');
    return capturedRunner(runOptions);
  };
  const toolOptions: RuntimeBuiltinToolOptions = {
    agentHome: options.agentHome,
    webFetchEnabled: true,
    execEnabled: true,
    sandbox,
    commandRunner: commandRunnerForTurn,
    ...((process.platform === 'win32' || process.platform === 'linux')
      ? {
          async resolveFilesystemPlan(context) {
            context.signal.throwIfAborted();
            const turn = params.activeParentTurns.get(context.turnId);
            if (!turn || turn.depth !== context.subagentDepth
              || turn.sessionId !== context.sessionId || turn.signal !== getToolTurnAuthority(context)) {
              throw new Error('Sandbox filesystem access requires a valid active Turn.');
            }
            if (!isSandboxModeEnabled(turn.sandboxRuntime.config.mode)) return null;
            const effective = turn.depth === 0
              ? (await turn.resolveFilesystemPlan?.()) ?? turn.sandboxRuntime.access.resolveBasePlan()
              : turn.sandboxRuntime.access.resolveBasePlan();
            context.signal.throwIfAborted();
            if (!effective) throw new Error('Enabled Sandbox requires an effective filesystem plan.');
            return effective;
          },
        }
      : {}),
  };
  const loadedUnits: LoadedRuntimeUnit[] = [
    ...(builtinProviderConfig
      ? [dependencies.createBuiltinProviderUnit(builtinProviderConfig)]
      : []),
    ...(await dependencies.getBuiltinContributionUnits(toolOptions, resources.memoryManager))
      .map((registration) => createLoadedRuntimeUnit({ registration, required: true })),
    ...params.acquiredUnits,
    ...(options.loadedUnits ?? []),
  ];

  const executor = new SubagentExecutor({
    agentRunner: resources.agentRunner,
    systemPromptBuilder: resources.systemPromptBuilder,
    getContextFiles: id => resources.agentDefinitions.definitions
      .find(definition => definition.id === id)?.contextFiles ?? [],
    agentHome: options.agentHome,
    resolveToolPolicy: (profile, canSpawn) => {
      return createApplicationToolPolicy({
        deny: [...profile.tools?.deny ?? [], ...canSpawn ? [] : ['task']],
      });
    },
  });
  const delegationPort = createSubagentDelegationPort({
    activeParents: params.activeParentTurns,
    routeContextByTurn: params.routeContextByTurn,
    sessionManager: resources.sessionManager,
    captureExecutionPolicy: () => params.captureAgentState().agents,
    captureSkills: (agentId) => {
      const agents = params.captureAgentState().agents;
      return agents.list.find(entry => entry.id === agentId)?.skills ?? agents.defaults.skills;
    },
    getSkillsCatalog: async names => (await discoverSkills(options.agentHome)).entries
      .filter(entry => names.includes(entry.name)),
    executor,
    createToolAuthorization: (execution, model, parent) => {
      if (!parent.getPermissionState || !parent.approvalCapability) {
        throw new Error('Parent permission binding is unavailable.');
      }
      const evaluator = createToolAuthorizationEvaluator({
        model, policy: execution.toolPolicy, agentHome: resources.agentHome,
        sandboxEnabled: isSandboxModeEnabled(parent.sandboxRuntime.config.mode),
        resourceConstraints: parent.sandboxRuntime.config,
        sessionManager: resources.sessionManager, currentTask: execution.message, child: true,
        getMode: parent.getPermissionState,
        getUserAuthorization: () => parent.getUserAuthorization?.(),
        compaction: resources.resolvedConfig.compaction,
      });
      return createToolAuthorizationPort({
        evaluator, approval: parent.approvalCapability,
        canRequestApproval: () => parent.canRequestToolApproval?.() ?? true,
        sessionManager: resources.sessionManager,
        resolveFilesystemPlan: async () => parent.sandboxRuntime.access.resolveBasePlan(),
      });
    },
    onEvent: params.onAgentEvent,
  });
  loadedUnits.push(createLoadedRuntimeUnit({
    registration: createTaskToolContribution({
      delegationPort,
      captureProfiles: params.captureAgentState,
      getCapabilities: (depth) => resolveSubagentCapabilities(depth, params.captureAgentState().agents.maxSubagentDepth),
      get maxDepth() { return params.captureAgentState().agents.maxSubagentDepth; },
    }),
    required: true,
  }));
  loadedUnits.push(createLoadedRuntimeUnit({
    registration: createSkillToolContribution({
      agentHome: options.agentHome,
      getTurn: turnId => params.activeParentTurns.get(turnId),
    }),
    required: true,
  }));

  return Object.freeze(loadedUnits);
}

function createRuntimeDependencies(
  overrides: Partial<RuntimeDependencies> | undefined,
): RuntimeDependencies {
  const defaults: RuntimeDependencies = {
    acquireExtensions,
    createBuiltinProviderUnit(config) {
      return createBuiltinLlmProviderUnit(config);
    },
    createSessionManager(agentHome, options) {
      return new SessionManager(agentHome, options);
    },
    async createMemoryManager(options) {
      if (!options.enabled) return null;
      return MemoryManager.create({
        agentHome: options.agentHome,
        embedding: options.embedding,
        chunking: options.chunking,
        search: options.search,
        enabled: options.enabled,
      });
    },
    createSystemPromptBuilder() {
      return new SystemPromptBuilder();
    },
    createAgentRunner(config) {
      return new AgentRunner(config);
    },
    managedProcessLifecycle: processRegistry,
    createSandboxCommandRunner(config, agentHome, dependencyReads) {
      return createMxcCommandRunner(config, agentHome, undefined, dependencyReads);
    },
    getBuiltinContributionUnits(options, memoryManager) {
      return Object.freeze([
        createEnvironmentContribution({
          agentHome: options.agentHome,
          webFetchEnabled: options.webFetchEnabled ?? true,
          execEnabled: options.execEnabled ?? true,
          commandRunner: options.commandRunner,
          sandbox: options.sandbox,
          resolveFilesystemPlan: options.resolveFilesystemPlan,
        }),
        ...(memoryManager ? [createMemoryToolsContribution(memoryManager)] : []),
      ]);
    },
  };
  return { ...defaults, ...overrides };
}

function emitStartupDiagnostics(
  options: RuntimeAppOptions,
  snapshot: import('../../core/registry/index.js').RegistrySnapshot,
): void {
  for (const diagnostic of snapshot.diagnostics) {
    log.warn('runtime startup warning', {
      code: diagnostic.code,
      unitId: diagnostic.unitId,
      detail: diagnostic.message,
      ...(diagnostic.contributionId === undefined
        ? {}
        : { contributionId: diagnostic.contributionId }),
      ...(diagnostic.phase === undefined ? {} : { phase: diagnostic.phase }),
    });
    options.onEvent?.({
      type: 'warning',
      info: {
        scope: 'startup',
        severity: 'warning',
        code: diagnostic.code,
        message: startupDiagnosticMessage(diagnostic.code),
        unitId: diagnostic.unitId,
        contributionId: diagnostic.contributionId,
        phase: diagnostic.phase,
      },
    });
  }
}

function startupDiagnosticMessage(
  code: import('../../core/registry/index.js').RegistryStartupDiagnostic['code'],
): string {
  switch (code) {
    case 'UNIT_INVALID':
      return 'An optional Runtime Unit was rejected during startup.';
    case 'UNIT_CONFLICT':
      return 'An external Runtime Unit lost deterministic conflict resolution.';
    case 'CHANNEL_CREATE_FAILED':
      return 'An optional Channel failed during creation.';
    case 'CHANNEL_START_FAILED':
      return 'An optional Channel failed during startup.';
    case 'CHANNEL_ROLLBACK_FAILED':
      return 'An optional Channel failed during startup rollback.';
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sealShutdownReport(report: RuntimeShutdownReport): RuntimeShutdownReport {
  const completed = Object.freeze([...report.completed].sort());
  const failed = Object.freeze([...report.failed]
    .sort((left, right) => left.resource.localeCompare(right.resource))
    .map((entry) => Object.freeze({ ...entry })));
  const turns = Object.freeze({
    completedRequestIds: Object.freeze([...report.turns.completedRequestIds].sort()),
    abortedRequestIds: Object.freeze([...report.turns.abortedRequestIds].sort()),
    nonconvergedRequestIds: Object.freeze([...report.turns.nonconvergedRequestIds].sort()),
    queuedCancelledRequestIds: Object.freeze([...report.turns.queuedCancelledRequestIds].sort()),
    protectedGenerations: Object.freeze([...report.turns.protectedGenerations]
      .sort((left, right) => left - right)),
  });
  const instanceStops = Object.freeze({
    completedInstanceIds: Object.freeze([...report.instanceStops.completedInstanceIds].sort()),
    failedInstanceIds: Object.freeze([...report.instanceStops.failedInstanceIds].sort()),
    pendingInstanceIds: Object.freeze([...report.instanceStops.pendingInstanceIds].sort()),
    skippedProtectedInstanceIds: Object.freeze([
      ...report.instanceStops.skippedProtectedInstanceIds,
    ].sort()),
  });
  const residuals = Object.freeze([...report.residuals]
    .sort((left, right) => {
      const leftKey = `${left.owner}:${left.phase}:${left.generation ?? ''}:${left.requestId ?? ''}:${left.instanceId ?? ''}`;
      const rightKey = `${right.owner}:${right.phase}:${right.generation ?? ''}:${right.requestId ?? ''}:${right.instanceId ?? ''}`;
      return leftKey.localeCompare(rightKey);
    })
    .map((entry) => Object.freeze({
      ...entry,
      ...(entry.blockingTurnIds
        ? { blockingTurnIds: Object.freeze([...entry.blockingTurnIds].sort()) }
        : {}),
    })));
  return Object.freeze({ ...report, completed, failed, turns, instanceStops, residuals });
}
