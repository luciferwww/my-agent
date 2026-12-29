import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapRuntime } from './bootstrap.js';
import { acquireAgentHomeLock } from './agent-home-lock.js';
import { createLoadedRuntimeUnit, type LoadedRuntimeUnit } from './runtime-unit.js';
import { Logger } from '../../platform/logger/index.js';
import { createDefaultAgentConfig } from '../../platform/config/index.js';
import {
  ChannelOperationError,
  type AgentEvent,
  type Channel,
  type ChannelRuntimeCapabilities,
} from '../../core/channel/index.js';
import type { ProviderProjectionEntry } from '../../core/model-resolution/index.js';
import { SessionError } from '../../core/session/index.js';
import { SessionExecutions } from '../../core/runner/async-tools/session-executions.js';
import type { RuntimeDeadlineDriver, RuntimeDeadlineRaceResult } from '../runtime-deadline.js';
import type { RuntimeAppOptions } from '../types.js';
import {
  buildRuntimeHandle,
  type RuntimeApplicationKernel,
  type RuntimeApplicationKernelInput,
} from './runtime-builder.js';

vi.mock('./bootstrap.js', () => ({
  bootstrapRuntime: vi.fn(),
}));
vi.mock('./agent-home-lock.js', () => ({
  acquireAgentHomeLock: vi.fn(),
}));

class ManualDeadlineDriver implements RuntimeDeadlineDriver {
  private time = 0;
  private readonly waits = new Set<{
    deadline: number;
    resolve: (result: RuntimeDeadlineRaceResult<unknown>) => void;
  }>();

  now(): number { return this.time; }

  race<T>(operation: Promise<T>, deadline: number): Promise<RuntimeDeadlineRaceResult<T>> {
    return new Promise((resolve) => {
      let done = false;
      const wait = {
        deadline,
        resolve: (result: RuntimeDeadlineRaceResult<unknown>) => {
          if (done) return;
          done = true;
          this.waits.delete(wait);
          resolve(result as RuntimeDeadlineRaceResult<T>);
        },
      };
      this.waits.add(wait);
      void operation.then(
        (value) => wait.resolve({ outcome: 'completed', value }),
        (error: unknown) => wait.resolve({
          outcome: 'failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  }

  get pendingCount(): number { return this.waits.size; }

  advanceBy(milliseconds: number): void {
    this.time += milliseconds;
    for (const wait of [...this.waits]) {
      if (wait.deadline <= this.time) wait.resolve({ outcome: 'deadline-exhausted' });
    }
  }
}

function createProviderUnit(
  providers: readonly ProviderProjectionEntry[] = [testProvider('test-provider')],
): LoadedRuntimeUnit {
  return createLoadedRuntimeUnit({
    registration: {
      id: 'builtin-test-provider',
      source: 'builtin',
      register(api) {
        for (const provider of providers) api.registerProvider(provider);
      },
    },
    required: true,
  });
}

function testProvider(id: string): ProviderProjectionEntry {
  return {
    id,
    protocol: 'test',
    getModelCatalog: async () => ({ models: [{ modelId: 'test-model' }], resolveModel: () => ({ ok: false, category: 'model_rejected', message: 'unused' }),  }),

    resolveConnection: () => ({ ok: false, category: 'connection_missing', message: 'unused' }),

  };
}

function createHarness(options: {
  memoryClose?: () => void | Promise<void>;
  sessionClose?: () => void | Promise<void>;
  sessionSweep?: (signal: AbortSignal) => Promise<void>;
  processShutdown?: () => Promise<void>;
  providerUnit?: LoadedRuntimeUnit;
  providerFactory?: () => LoadedRuntimeUnit;
  builtinConfigured?: boolean;
  baseStop?: () => void | Promise<void>;
  additionalLoadedUnits?: readonly LoadedRuntimeUnit[];
} = {}) {
  const baseStop = vi.fn(options.baseStop ?? (() => {}));
  const sessionClose = vi.fn(async () => {
    await options.sessionClose?.();
  });
  const sessionSweep = vi.fn(async (signal: AbortSignal) => options.sessionSweep?.(signal));
  const workSweep = vi.fn(async () => undefined);
  const processShutdown = vi.fn(options.processShutdown ?? (async () => {}));
  const optionalStop = vi.fn();
  const events: NonNullable<RuntimeAppOptions['onEvent']> extends (event: infer T) => void ? T[] : never[] = [];
  const loadedUnits = [
    createLoadedRuntimeUnit({
      registration: { id: 'base', source: 'builtin', register() {} },
      required: true,
      stop: baseStop,
    }),
    createLoadedRuntimeUnit({
      registration: { id: 'optional-unit', source: 'external', register() {} },
      required: false,
      initiallyEnabled: false,
      stop: optionalStop,
    }),
    ...(options.additionalLoadedUnits ?? []),
  ];
  const runtimeOptions: RuntimeAppOptions = {
    agentHome: '/agent-home',
    loadedUnits,
    onEvent: (event) => events.push(event),
  };
  vi.mocked(bootstrapRuntime).mockResolvedValue({
    resources: {
      sessionExecutions: new SessionExecutions(),
      memoryManager: options.memoryClose ? { close: options.memoryClose } : null,
      sessionManager: {
        close: sessionClose,
        sweepExpiredSubagentTranscripts: sessionSweep,
        sweepOrphanedWorkDirectories: workSweep,
      },
      managedProcessLifecycle: {
        cleanupSession: vi.fn(async () => undefined),
        shutdown: processShutdown,
      },
      appConfig: {
        agentHome: runtimeOptions.agentHome,
        llm: options.builtinConfigured === false
          ? {}
          : {
              builtin: {
                sources: [{
                  id: 'relay',
                  baseURL: 'https://example.test/v1',
                  models: [{ modelId: 'test-model', protocol: 'openai-responses' }],
                }],
              },
            },
        agents: {
          memory: { enabled: options.memoryClose !== undefined },
          maxSubagentDepth: 1,
          defaults: createDefaultAgentConfig(),
          list: [],
        },
      },
      resolvedConfig: {
        tools: {},
        context: { maxFileChars: 1, maxTotalChars: 1 },
      },
      agentDefinitions: { definitions: [], diagnostics: [] },
    },
    state: { phase: 'ready', startedAt: 1, activeRunCount: 0, contextVersion: 1 },
    acquiredUnits: Object.freeze([]),
    dependencies: {
      createBuiltinProviderUnit: () => options.providerFactory?.()
        ?? options.providerUnit
        ?? createProviderUnit(),
      getBuiltinContributionUnits: () => [],
    },
  } as never);

  const shutdownReport = {
    outcome: 'completed' as const,
    startedAt: 1,
    finishedAt: 2,
    completed: [],
    failed: [],
    turns: {
      completedRequestIds: [],
      abortedRequestIds: [],
      nonconvergedRequestIds: [],
      queuedCancelledRequestIds: [],
      protectedGenerations: [],
    },
    instanceStops: {
      completedInstanceIds: [],
      failedInstanceIds: [],
      pendingInstanceIds: [],
      skippedProtectedInstanceIds: [],
    },
    residuals: [],
  };
  const close = vi.fn(async () => shutdownReport);
  const channelBindingsForTurn = vi.fn<RuntimeApplicationKernel['channelBindingsForTurn']>(
    () => undefined,
  );
  const presentationRouteForEvent = vi.fn<RuntimeApplicationKernel['presentationRouteForEvent']>(
    () => undefined,
  );
  let input: RuntimeApplicationKernelInput | undefined;
  const application = Object.freeze({
    get settings() {
      if (!input) throw new Error('Runtime Settings are not ready.');
      return input.settings;
    },
    runTurn: vi.fn(),
    createSession: vi.fn(async () => ({
      sessionId: 'session',
      permission: { sessionId: 'session', mode: 'manual' as const, changedAt: 1 },
    })),
    listSessions: vi.fn(async () => []),
    resolveSession: vi.fn(async (sessionId: string) => ({
      kind: 'chat' as const,
      sessionId,
      entry: { sessionId, createdAt: 1, updatedAt: 1 },
    })),
    getSessionHistory: vi.fn(async (query: { sessionId: string }) => ({
      sessionId: query.sessionId,
      items: [],
      nextCursor: null,
      hasMore: false,
    })),
    renameSession: vi.fn(async (sessionId: string, title: string | null) => ({
      sessionId,
      createdAt: 1,
      updatedAt: 1,
      ...(title === null ? {} : { title }),
    })),
    archiveSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: 1,
    })),
    unarchiveSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      createdAt: 1,
      updatedAt: 1,
    })),
    deleteSession: vi.fn(async () => undefined),
    forkSession: vi.fn(async () => ({ sessionId: 'fork', createdAt: 1, updatedAt: 1 })),
    getSessionPermissionMode: vi.fn((sessionId: string) => ({
      sessionId,
      mode: 'manual' as const,
      changedAt: 1,
    })),
    validateSessionPermissionMode: vi.fn(),
    setSessionPermissionMode: vi.fn((input: {
      sessionId: string;
      mode: 'manual' | 'allow_all';
    }) => ({
      sessionId: input.sessionId,
      mode: input.mode,
      changedAt: 1,
    })),
    onSessionPermissionModeChanged: vi.fn(() => () => {}),
    getModelCatalog: vi.fn(),
    abortTurn: vi.fn(() => ({ aborted: false, dropped: 0 })),
    reloadContextFiles: vi.fn(),
    getState: vi.fn(),
    getToolNames: vi.fn(),
    getContextFiles: vi.fn(),
    getAvailableSubagents: vi.fn(),
    waitForChannelCompletion: vi.fn(),
  });
  const createApplication = vi.fn((nextInput: RuntimeApplicationKernelInput) => {
    input = nextInput;
    return {
      application,
      onChannelMessage: vi.fn(),
      onInteractionResponse: vi.fn<RuntimeApplicationKernel['onInteractionResponse']>(),
      getPendingApprovals: vi.fn<RuntimeApplicationKernel['getPendingApprovals']>(() => []),
      isExecutionAwaitingDecision: vi.fn(() => false),
      querySessionsNeedingAbort: vi.fn(() => []),
      abortTurn: vi.fn(() => ({ aborted: false, dropped: 0 })),
      blockingTurnIds: vi.fn(() => []),
      abortGeneration: vi.fn(() => []),
      onSandboxRuntimePublished: vi.fn(),
      channelBindingsForTurn,
      presentationRouteForEvent,
      shouldDeliverAgentEvent: vi.fn(() => true),
      hasActiveExecutionTree: vi.fn(() => false),
      close,
    } satisfies RuntimeApplicationKernel;
  });

  return {
    application,
    close,
    sessionClose,
    sessionSweep,
    workSweep,
    processShutdown,
    channelBindingsForTurn,
    presentationRouteForEvent,
    createApplication,
    getInput: () => input,
    runtimeOptions,
    events,
    baseStop,
    optionalStop,
    shutdownReport,
  };
}

describe('Runtime Builder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(acquireAgentHomeLock).mockResolvedValue({
      release: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('delegates bootstrap and application creation once and publishes generation 1', async () => {
    const harness = createHarness();

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(bootstrapRuntime).toHaveBeenCalledTimes(1);
    expect(acquireAgentHomeLock).toHaveBeenCalledWith('/agent-home');
    expect(harness.createApplication).toHaveBeenCalledTimes(1);
    expect(handle.application).toBe(harness.application);
    const access = harness.getInput()?.snapshotAccess;
    expect(access?.currentSnapshot().generation).toBe(1);
    const pin = access?.captureRootGeneration();
    expect(pin?.generation).toBe(1);
    pin?.release();
  });

  it('normalizes Session errors and isolates listener failures at the Channel capability boundary', async () => {
    let capabilities: ChannelRuntimeCapabilities | undefined;
    const channel: Channel = {
      interaction: {
        sendInteractionRequest: vi.fn(() => ({ status: 'unavailable' as const, reason: 'delivery_failed' as const })),
        sendInteractionClosed: vi.fn(),
        onInteractionResponse: vi.fn(),
      },
      id: 'capability-probe',
      completion: new Promise(() => undefined),
      send() {},
      onMessage() {},
      bindRuntimeCapabilities(next) {
        capabilities = next;
      },
      async start() {},
      async stop() {},
    };
    const channelUnit = createLoadedRuntimeUnit({
      registration: {
        id: 'capability-probe',
        source: 'external',
        register(api) {
          api.registerChannel({
            id: channel.id,
            create: () => channel,
          });
        },
      },
      required: false,
    });
    const harness = createHarness({ additionalLoadedUnits: [channelUnit] });
    harness.application.resolveSession.mockRejectedValueOnce(
      new SessionError('SESSION_NOT_FOUND', 'Session does not exist.'),
    );
    harness.application.getSessionPermissionMode.mockImplementationOnce(() => {
      throw new SessionError('SESSION_ARCHIVED', 'Session is archived.');
    });
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    await expect(capabilities?.sessionObservation.resolveSession('missing')).rejects.toEqual(
      expect.objectContaining({
        name: ChannelOperationError.name,
        code: 'SESSION_NOT_FOUND',
        message: 'Session does not exist.',
      }),
    );
    let permissionError: unknown;
    try {
      capabilities?.chatSessions.getPermissionMode('archived');
    } catch (error) {
      permissionError = error;
    }
    expect(permissionError).toEqual(expect.objectContaining({
      name: ChannelOperationError.name,
      code: 'SESSION_ARCHIVED',
      message: 'Session is archived.',
    }));

    const backgroundTools = capabilities?.backgroundTools;
    const registry = harness.getInput()?.resources.sessionExecutions;
    if (!backgroundTools || !registry) throw new Error('Background Tool capability is not bound.');
    const unsubscribeFailing = backgroundTools.onChanged(() => { throw new Error('Channel unavailable'); });
    const healthy = vi.fn();
    const unsubscribeHealthy = backgroundTools.onChanged(healthy);
    expect(() => registry.notifyBackgroundToolsChanged('session')).not.toThrow();
    expect(healthy).toHaveBeenCalledExactlyOnceWith('session');
    unsubscribeFailing();
    unsubscribeHealthy();

    await handle.close();
  });

  it('runs the configured Built-in Provider through factory, create, staging, start, and publication', async () => {
    const trace: string[] = [];
    const providerUnit: LoadedRuntimeUnit = {
      unitId: 'builtin-traced-provider',
      source: 'builtin',
      orderKey: 'builtin-traced-provider',
      required: true,
      initiallyEnabled: true,
      dependencies: [],
      create() {
        trace.push('create');
        return {
          registration: {
            id: 'builtin-traced-provider',
            source: 'builtin',
            register(api) {
              trace.push('registration');
              api.registerProvider(testProvider('traced-provider'));
            },
          },
          start() { trace.push('start'); },
          stop() {},
        };
      },
    };
    const harness = createHarness({
      providerFactory: () => {
        trace.push('factory');
        return providerUnit;
      },
    });

    harness.runtimeOptions.onEvent = (event) => {
      harness.events.push(event);
      if (event.type === 'app_ready') trace.push('ready');
    };
    const createApplication = (input: RuntimeApplicationKernelInput) => {
      trace.push('kernel');
      return harness.createApplication(input);
    };

    const handle = await buildRuntimeHandle(harness.runtimeOptions, createApplication);

    expect(trace).toEqual(['factory', 'create', 'registration', 'start', 'kernel', 'ready']);
    await handle.close();
  });

  it('does not create a Built-in Provider Unit when llm.builtin is absent', async () => {
    const providerFactory = vi.fn(() => createProviderUnit());
    const harness = createHarness({ builtinConfigured: false, providerFactory });

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(providerFactory).not.toHaveBeenCalled();
    expect(harness.getInput()?.snapshotAccess.currentSnapshot().providers).toEqual([]);
    expect(harness.events.some((event) => event.type === 'app_ready')).toBe(true);
    await handle.close();
  });

  it('keeps a builtin Provider first when an external Provider starts in the same Snapshot', async () => {
    const externalProviderUnit = createLoadedRuntimeUnit({
      registration: {
        id: 'external-test-provider',
        source: 'external',
        register(api) { api.registerProvider(testProvider('external-provider')); },
      },
      required: false,
    });
    const harness = createHarness({ additionalLoadedUnits: [externalProviderUnit] });

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(harness.getInput()?.snapshotAccess.currentSnapshot().providers.map(({ id }) => id))
      .toEqual(['test-provider', 'external-provider']);
    await handle.close();
  });

  it('logs optional Unit creation detail locally while keeping the warning event redacted', async () => {
    const secret = 'extension-secret-in-error';
    const warningLog = vi.spyOn(Logger.get('RuntimeBuilder'), 'warn');
    const invalidUnit: LoadedRuntimeUnit = Object.freeze({
      unitId: 'invalid-external',
      source: 'external',
      orderKey: 'invalid-external',
      required: false,
      initiallyEnabled: true,
      dependencies: Object.freeze([]),
      create() { throw new Error(secret); },
    });
    const harness = createHarness({ additionalLoadedUnits: [invalidUnit] });

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(harness.events).toContainEqual({
      type: 'warning',
      info: expect.objectContaining({
        scope: 'startup',
        severity: 'warning',
        code: 'UNIT_INVALID',
        message: 'An optional Runtime Unit was rejected during startup.',
        unitId: 'invalid-external',
      }),
    });
    expect(JSON.stringify(harness.events)).not.toContain(secret);
    expect(warningLog).toHaveBeenCalledWith('runtime startup warning', {
      code: 'UNIT_INVALID',
      unitId: 'invalid-external',
      detail: secret,
      phase: 'create',
    });
    await handle.close();
  });

  it('emits a UNIT_CONFLICT warning when an external Provider loses resolution', async () => {
    const conflictingUnit = createLoadedRuntimeUnit({
      registration: {
        id: 'conflicting-external',
        source: 'external',
        register(api) { api.registerProvider(testProvider('test-provider')); },
      },
      required: false,
    });
    const harness = createHarness({ additionalLoadedUnits: [conflictingUnit] });

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(harness.events).toContainEqual({
      type: 'warning',
      info: expect.objectContaining({
        scope: 'startup',
        severity: 'warning',
        code: 'UNIT_CONFLICT',
        message: 'An external Runtime Unit lost deterministic conflict resolution.',
        unitId: 'conflicting-external',
      }),
    });
    expect(harness.getInput()?.snapshotAccess.currentSnapshot().providers.map(({ id }) => id))
      .toEqual(['test-provider']);
    await handle.close();
  });

  it('publishes an empty Provider Snapshot without inventing a default Provider', async () => {
    const harness = createHarness({ providerUnit: createProviderUnit([]) });

    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    expect(harness.createApplication).toHaveBeenCalledTimes(1);
    expect(harness.getInput()?.snapshotAccess.currentSnapshot().providers).toEqual([]);
    expect(harness.events.some((event) => event.type === 'app_ready')).toBe(true);
    await handle.close();
  });

  it('attributes required Provider Unit create failure and cleans earlier candidates', async () => {
    const providerFailure = new Error('provider construction failed');
    const failingProviderUnit: LoadedRuntimeUnit = {
      unitId: 'builtin-llm-provider',
      source: 'builtin',
      orderKey: 'builtin-llm-provider',
      required: true,
      initiallyEnabled: true,
      dependencies: [],
      create() { throw providerFailure; },
    };
    const harness = createHarness({ providerUnit: failingProviderUnit });

    await expect(buildRuntimeHandle(harness.runtimeOptions, harness.createApplication))
      .rejects.toBe(providerFailure);

    expect(harness.createApplication).not.toHaveBeenCalled();
    expect(harness.events).toContainEqual(expect.objectContaining({
      type: 'error',
      info: expect.objectContaining({
        unitId: 'builtin-llm-provider',
        phase: 'create',
      }),
    }));
    expect(harness.events.some((event) => event.type === 'app_ready')).toBe(false);
    expect(harness.baseStop).toHaveBeenCalledTimes(1);
  });

  it('releases the agent home lock when bootstrap fails', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    vi.mocked(acquireAgentHomeLock).mockResolvedValueOnce({ release });
    vi.mocked(bootstrapRuntime).mockImplementationOnce(async (_options, _dependencies, cleanup) => {
      cleanup.onCleanupCompleted?.(true);
      throw new Error('bootstrap failed');
    });
    const harness = createHarness();

    await expect(buildRuntimeHandle(harness.runtimeOptions, harness.createApplication))
      .rejects.toThrow('bootstrap failed');

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('fails closed when earlier candidate cleanup fails after Provider create failure', async () => {
    const failingProviderUnit: LoadedRuntimeUnit = {
      unitId: 'builtin-llm-provider',
      source: 'builtin',
      orderKey: 'builtin-llm-provider',
      required: true,
      initiallyEnabled: true,
      dependencies: [],
      create() { throw new Error('provider construction failed'); },
    };
    const harness = createHarness({
      providerUnit: failingProviderUnit,
      baseStop: () => { throw new Error('candidate cleanup failed'); },
    });

    await expect(buildRuntimeHandle(harness.runtimeOptions, harness.createApplication))
      .rejects.toMatchObject({
        blocker: expect.objectContaining({
          phase: 'candidate-cleanup',
          unitId: 'base',
          message: 'candidate cleanup failed',
        }),
      });

    expect(harness.createApplication).not.toHaveBeenCalled();
    expect(harness.events.some((event) => event.type === 'app_ready')).toBe(false);
    expect(harness.baseStop).toHaveBeenCalledTimes(1);
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).not.toHaveBeenCalled();
  });

  it('starts maintenance after readiness and drains an aborted pass before releasing Agent Home', async () => {
    let finish!: () => void;
    let start!: (signal: AbortSignal) => void;
    const sweepStarted = new Promise<AbortSignal>(resolve => { start = resolve; });
    const sweepFinished = new Promise<void>(resolve => { finish = resolve; });
    const harness = createHarness({
      async sessionSweep(signal) {
        start(signal);
        await sweepFinished;
      },
    });
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);
    let closing: ReturnType<typeof handle.close> | undefined;
    try {
      expect(harness.sessionSweep).not.toHaveBeenCalled();
      const signal = await sweepStarted;
      closing = handle.close();
      expect(signal.aborted).toBe(true);
      expect(harness.sessionClose).not.toHaveBeenCalled();
      const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
      expect(lock?.release).not.toHaveBeenCalled();
      finish();
      await closing;
      expect(harness.sessionClose).toHaveBeenCalledTimes(1);
      expect(lock?.release).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await (closing ?? handle.close());
    }
  });

  it('runs work-directory reclamation after Child expiry even if the sweep fails', async () => {
    const harness = createHarness();
    const { workSweep, sessionSweep } = harness;
    workSweep.mockRejectedValueOnce(new Error('index read failed'));
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);
    try {
      await vi.waitFor(() => expect(workSweep).toHaveBeenCalledOnce());
      expect(sessionSweep).toHaveBeenCalledBefore(workSweep);
    } finally {
      await handle.close();
    }
  });

  it('cleans up startup resources when application creation fails', async () => {
    const memoryClose = vi.fn();
    const harness = createHarness({ memoryClose });
    const failure = new Error('application creation failed');

    await expect(buildRuntimeHandle(
      harness.runtimeOptions,
      () => { throw failure; },
    )).rejects.toBe(failure);

    expect(harness.baseStop).toHaveBeenCalledTimes(1);
    expect(memoryClose).toHaveBeenCalledTimes(1);
    expect(harness.sessionClose).toHaveBeenCalledTimes(1);
    expect(harness.processShutdown).toHaveBeenCalledTimes(1);
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).toHaveBeenCalledTimes(1);
  });

  it('retains ownership when bootstrap cleanup cannot confirm closure', async () => {
    const harness = createHarness();
    const failure = new Error('bootstrap failed');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.mocked(bootstrapRuntime).mockImplementationOnce(async (_options, _dependencies, cleanup) => {
      cleanup.onCleanupCompleted?.(false);
      throw failure;
    });
    try {
      await expect(buildRuntimeHandle(harness.runtimeOptions, harness.createApplication)).rejects.toBe(failure);
      const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
      expect(lock?.release).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('lock retained until process exit'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('retains ownership when a settled cleanup rejects', async () => {
    const harness = createHarness({ sessionClose: async () => { throw new Error('session close failed'); } });
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);
    const report = await handle.close();
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).not.toHaveBeenCalled();
    expect(report.failed).toContainEqual({ resource: 'sessionManager', message: 'session close failed' });
    expect(report.residuals).toContainEqual(expect.objectContaining({ phase: 'agent-home-lock' }));
    expect(report.completed).not.toContain('agentHomeLock');
  });

  it('does not release ownership if application shutdown unexpectedly throws', async () => {
    const harness = createHarness();
    const failure = new Error('shutdown failed');
    harness.close.mockRejectedValueOnce(failure);
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);
    await expect(handle.close()).rejects.toBe(failure);
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).not.toHaveBeenCalled();
  });

  it('validates deadline options before acquiring Home ownership', async () => {
    const harness = createHarness();
    await expect(buildRuntimeHandle({
      ...harness.runtimeOptions,
      deadlinePolicy: { shutdownOverallMs: 0 },
    }, harness.createApplication)).rejects.toThrow('shutdownOverallMs');
    expect(acquireAgentHomeLock).not.toHaveBeenCalled();
  });

  it('shares one close operation across callers', async () => {
    const harness = createHarness();
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    const first = handle.close('first');
    const second = handle.close('second');

    expect(first).toBe(second);
    await expect(first).resolves.toEqual(expect.objectContaining({
      startedAt: harness.shutdownReport.startedAt,
      completed: expect.arrayContaining([expect.stringMatching(/^unit:base:/), 'logger']),
      failed: [],
    }));
    expect(harness.close).toHaveBeenCalledTimes(1);
    expect(harness.close).toHaveBeenCalledWith('first', expect.anything());
    expect(harness.sessionClose).toHaveBeenCalledTimes(1);
    expect(harness.processShutdown).toHaveBeenCalledTimes(1);
    expect(harness.sessionClose.mock.invocationCallOrder[0])
      .toBeLessThan(harness.processShutdown.mock.invocationCallOrder[0]!);
    expect(harness.baseStop).toHaveBeenCalledTimes(1);
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).toHaveBeenCalledTimes(1);
  });

  it('returns a frozen residual report when Memory close never settles', async () => {
    const deadlineDriver = new ManualDeadlineDriver();
    const memoryClose = vi.fn(() => new Promise<void>(() => undefined));
    const harness = createHarness({ memoryClose });
    const handle = await buildRuntimeHandle(
      { ...harness.runtimeOptions, deadlineDriver },
      harness.createApplication,
    );

    const close = handle.close('memory deadline');
    await vi.waitFor(() => expect(memoryClose).toHaveBeenCalledTimes(1));
    deadlineDriver.advanceBy(60_000);
    const report = await close;

    expect(report.outcome).toBe('deadline-exhausted');
    expect(report.residuals).toEqual(expect.arrayContaining([
      expect.objectContaining({ owner: 'resource', phase: 'memory-close' }),
      expect.objectContaining({ owner: 'resource', phase: 'logger-close' }),
      expect.objectContaining({ owner: 'resource', phase: 'agent-home-lock' }),
    ]));
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.residuals)).toBe(true);
    const lock = await vi.mocked(acquireAgentHomeLock).mock.results[0]?.value;
    expect(lock?.release).not.toHaveBeenCalled();
  });

  it('returns a frozen residual report when Logger close never settles', async () => {
    const deadlineDriver = new ManualDeadlineDriver();
    const loggerClose = vi.spyOn(Logger, 'close').mockReturnValue(
      new Promise<void>(() => undefined),
    );
    const harness = createHarness();
    const handle = await buildRuntimeHandle(
      { ...harness.runtimeOptions, deadlineDriver },
      harness.createApplication,
    );

    const close = handle.close('logger deadline');
    await vi.waitFor(() => expect(loggerClose).toHaveBeenCalledTimes(1));
    expect(deadlineDriver.pendingCount).toBeGreaterThan(0);
    deadlineDriver.advanceBy(60_000);
    const report = await close;
    loggerClose.mockRestore();

    expect(report.outcome).toBe('deadline-exhausted');
    expect(report.residuals).toHaveLength(2);
    expect(report.residuals).toEqual(expect.arrayContaining([
      expect.objectContaining({ owner: 'resource', phase: 'logger-close' }),
      expect.objectContaining({ owner: 'resource', phase: 'agent-home-lock' }),
    ]));
    expect(Object.isFrozen(report)).toBe(true);
  });

  it('fans out turn events through the pinned Channel projection', async () => {
    const harness = createHarness();
    const send = vi.fn();
    harness.channelBindingsForTurn.mockReturnValue(Object.freeze([{
      id: 'old-generation-channel',
      interaction: {
        sendInteractionRequest: () => ({ status: 'unavailable' as const, reason: 'delivery_failed' as const }),
        sendInteractionClosed: () => {},
      },
      send,
    }]));
    await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    harness.getInput()!.fanoutAgentEvent({
      type: 'text_delta',
      sessionId: 'session',
      turnId: 'turn-old',
      text: 'done',
    });

    expect(harness.channelBindingsForTurn).toHaveBeenCalledWith('turn-old');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('uses the captured Root projection for Child events without changing their source', async () => {
    const harness = createHarness();
    const send = vi.fn();
    const routing = { rootTurnId: 'root-turn', ancestorSessionIds: ['parent', 'root'] };
    harness.presentationRouteForEvent.mockReturnValue(routing);
    harness.channelBindingsForTurn.mockImplementation(turnId => turnId === 'root-turn' ? [{
      id: 'pinned-root-channel', send,
      interaction: {
        sendInteractionRequest: () => ({ status: 'unavailable', reason: 'delivery_failed' }),
        sendInteractionClosed() {},
      },
    }] : undefined);
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);
    const event = { type: 'text_delta' as const, sessionId: 'child', turnId: 'child-turn', text: 'child' };
    await harness.getInput()!.fanoutAgentEvent(event);
    expect(harness.channelBindingsForTurn).toHaveBeenCalledWith('root-turn');
    expect(harness.channelBindingsForTurn).not.toHaveBeenCalledWith('child-turn');
    expect(send).toHaveBeenCalledExactlyOnceWith(event, routing);
    await handle.close();
  });

  it('isolates stuck and repeatedly rejecting preview targets without queuing terminal results or observing output', async () => {
    const harness = createHarness();
    const healthy = vi.fn();
    const stuck = vi.fn((event: AgentEvent) => event.type === 'tool_output_delta'
      ? new Promise<void>(() => {}) : undefined);
    const rejecting = vi.fn(async (event: AgentEvent) => {
      if (event.type === 'tool_output_delta') throw new Error('Preview not delivered');
    });
    const observer = vi.fn();
    const interaction = {
      sendInteractionRequest: () => ({ status: 'unavailable' as const, reason: 'delivery_failed' as const }),
      sendInteractionClosed() {},
    };
    harness.channelBindingsForTurn.mockReturnValue([
      { id: 'stuck', send: stuck, interaction },
      { id: 'rejecting', send: rejecting, interaction },
      { id: 'healthy', send: healthy, interaction },
    ]);
    const handle = await buildRuntimeHandle({ ...harness.runtimeOptions, onAgentEvent: observer }, harness.createApplication);
    const { fanoutAgentEvent } = harness.getInput()!;
    const identity = { sessionId: 'main', turnId: 'turn', callId: 'call', executionId: 'execution' };
    for (const seq of [1, 2, 3]) {
      await fanoutAgentEvent({ type: 'tool_output_delta', ...identity, seq, text: 'preview' });
      // Let a rejected send clear its in-flight flag.
      await Promise.resolve();
    }
    const final = { type: 'tool_output_terminal' as const, ...identity, outcome: 'success' as const, content: 'done' };
    await fanoutAgentEvent(final);
    expect(stuck.mock.calls.map(([event]) => event.type)).toEqual(['tool_output_delta', 'tool_output_terminal']);
    expect(rejecting).toHaveBeenCalledTimes(4);
    expect(healthy.mock.calls.map(([event]) => event.seq ?? event.type)).toEqual([1, 2, 3, final.type]);
    expect(observer).not.toHaveBeenCalled();
    expect((await handle.close()).failed).toEqual([]);
  });

  it('publishes loaded Unit enable and disable changes through composition control', async () => {
    const harness = createHarness();
    const handle = await buildRuntimeHandle(harness.runtimeOptions, harness.createApplication);

    const enabled = await handle.composition.enableUnit('optional-unit');
    const disabled = await handle.composition.disableUnit('optional-unit');

    expect(enabled).toEqual(expect.objectContaining({
      outcome: 'published',
      previousGeneration: 1,
      generation: 2,
      change: { operation: 'enable', unitId: 'optional-unit' },
    }));
    expect(disabled).toEqual(expect.objectContaining({
      outcome: 'published',
      previousGeneration: 2,
      generation: 3,
      change: { operation: 'disable', unitId: 'optional-unit' },
    }));
    expect(harness.getInput()?.snapshotAccess.currentSnapshot().generation).toBe(3);
    await vi.waitFor(() => expect(harness.optionalStop).toHaveBeenCalledTimes(1));
  });
});
