import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CurrentCallApprovalCapability } from '../core/approval/index.js';
import type { SettingsActionResult } from '../core/settings/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformSupport, probe } from '@microsoft/mxc-sdk/v1';
import sharp from 'sharp';
import { ModelInvocationError } from '../core/model-invocation/index.js';
import { unusedInvocationPort } from '../test-fixtures/provider.js';
import type {
  ApprovalClosedResult,
  ApprovalDecision,
  ApprovalRequest,
  Channel,
  ChannelCompletion,
  ChannelRunRequest,
  ChannelRuntimeCapabilities,
  TurnInteractionResponse,
} from '../core/channel/index.js';
import type {
  AgentEvent,
  SteeringMessage,
} from '../core/runner/index.js';
import { AgentRunner, DefaultAsyncToolExecutionFramework, SessionExecutions } from '../core/runner/index.js';
import type { RunParams, RunResult } from '../core/runner/types.js';
import type { Tool, ToolExecutionOutput } from '../core/tools/types.js';
import type { RuntimeContributionUnit } from '../core/registry/index.js';
import { createLoadedRuntimeUnit, type LoadedRuntimeUnit } from './composition/runtime-unit.js';
import { ModelResolver } from '../core/model-resolution/index.js';
import type {
  ModelReference,
  ProviderProjectionEntry,
  ResolvedModel,
} from '../core/model-resolution/index.js';
import type {
  AgentEntry,
  ApplicationConfigProjection,
} from '../platform/config/types.js';
import { createDefaultAgentConfig } from '../platform/config/default-composition.js';
import { DEFAULT_LOGGER_CONFIG } from '../platform/logger/index.js';
import { loadAgentConfig } from '../platform/config/agent-config-loader.js';
import { RuntimeApp } from './RuntimeApp.js';
import { SessionMessageScheduler } from './scheduling/session-message-scheduler.js';
import { CompositionCoordinator } from './composition/composition-coordinator.js';
import * as runtimeBootstrap from './composition/bootstrap.js';
import { RuntimeCompositionManager } from './composition/runtime-composition-manager.js';
import { SandboxRuntimeState } from './composition/sandbox-runtime.js';
import * as smartApproval from './policy/smart-approval.js';
import * as toolAuthorization from './policy/tool-authorization.js';
import { createBuiltinLlmProviderUnit } from '../builtins/providers/builtin/index.js';
import { createEnvironmentContribution } from '../builtins/tools/environment/contribution.js';
import { createFilesystemPlan } from '../builtins/tools/environment/common/filesystem-plan.js';
import { resolveSandboxConfig } from '../builtins/tools/environment/process/sandbox/config.js';
import { createMxcCommandRunner } from '../builtins/tools/environment/process/sandbox/mxc-runner.js';
import * as environment from '../builtins/tools/environment/index.js';
import { runCommand } from '../builtins/tools/environment/process/run-command.js';
import type { RuntimeHandle } from './composition/runtime-composition.js';
import type {
  RunTurnParams,
  RunTurnResult,
  RuntimeDependencies,
  RuntimeEvent,
} from './types.js';
import type { RuntimeDeadlineDriver, RuntimeDeadlineRaceResult } from './runtime-deadline.js';
import { Logger } from '../platform/logger/index.js';
import { randomUUID } from 'node:crypto';
import { SessionManager } from '../core/session/SessionManager.js';
import { SystemPromptBuilder } from '../core/prompt/SystemPromptBuilder.js';
import type { SystemPromptBuildParams } from '../core/prompt/types.js';
import { ensureAgentContext } from '../core/agent-context/index.js';
import { DEFAULT_MEMORY_CONFIG } from '../core/memory/index.js';

// Fail-closed tests intentionally retain ownership; real lock behavior is covered in process integration tests.
vi.mock('./composition/agent-home-lock.js', () => ({
  acquireAgentHomeLock: async () => ({ release: async () => {} }),
}));

async function requestApprovalForTest(
  capability: CurrentCallApprovalCapability | undefined,
  request: Parameters<CurrentCallApprovalCapability['request']>[0],
  signal: AbortSignal,
) {
  if (!capability) throw new Error('Missing Approval capability.');
  const candidate = await capability.request(request, signal);
  capability.complete(request.id, candidate);
  return candidate;
}

function testApplicationConfig(
  defaultModel: { readonly providerId: string; readonly modelId: string } | null = {
    providerId: 'test',
    modelId: 'test-model',
  },
  configuredAgents: {
    readonly steeringEnabled?: boolean;
    readonly maxLlmCallsPerTurn?: number;
    readonly maxSubagentDepth?: number;
    readonly list?: readonly AgentEntry[];
  } = {},
  memoryEnabled = false,
): ApplicationConfigProjection {
  return {
    llm: {
      ...(defaultModel === null ? {} : { defaultModel }),
      builtin: { sources: [{
        id: 'relay',
        baseURL: 'https://example.test/v1',
        models: [{ modelId: 'test-model', protocol: 'openai-responses' }],
      }] },
    },
    agents: {
      memory: { ...DEFAULT_MEMORY_CONFIG, enabled: memoryEnabled },
      steeringEnabled: configuredAgents.steeringEnabled ?? false,
      ...(configuredAgents.maxLlmCallsPerTurn === undefined
        ? {}
        : { maxLlmCallsPerTurn: configuredAgents.maxLlmCallsPerTurn }),
      maxSubagentDepth: configuredAgents.maxSubagentDepth ?? 1,
      defaults: createDefaultAgentConfig(),
      list: configuredAgents.list ?? [],
    },
    logger: structuredClone(DEFAULT_LOGGER_CONFIG),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error('Expected an object.');
  }
  return value;
}

function settingsSection(result: SettingsActionResult, id: string): Record<string, unknown> {
  if (!result.ok) throw new Error('Expected successful Settings result.');
  const output = record(result.output);
  if ('section' in output) return record(output['section']);
  const sections = output['sections'];
  if (!Array.isArray(sections)) throw new Error('Expected Settings sections.');
  const section = sections.map(record).find(candidate => candidate['id'] === id);
  if (!section) throw new Error(`Missing Settings section: ${id}`);
  return section;
}

function supportsNativeSandboxRuntime(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major !== 24 || minor === undefined || minor < 21) return false;
  if (process.platform === 'win32') return probe().tier === 'base-container';
  return process.platform === 'linux' && getPlatformSupport().availableMethods.includes('bubblewrap');
}

let rootTurnSequence = 0;

function messageSchedulerForTest(handle: RuntimeHandle): SessionMessageScheduler {
  const scheduler: unknown = Reflect.get(handle.application, 'messageScheduler');
  if (!(scheduler instanceof SessionMessageScheduler)) {
    throw new Error('Expected the Runtime Session scheduler.');
  }
  return scheduler;
}

function queueMessagesForTest(
  handle: RuntimeHandle,
  sessionId: string,
  requestIds: readonly string[],
): SessionMessageScheduler {
  const scheduler = messageSchedulerForTest(handle);
  for (const requestId of requestIds) {
    scheduler.enqueue({
      sessionId,
      requestId,
      originMessageId: `message-${requestId}`,
      message: requestId,
      reasoningPolicy: { effort: 'medium' },
    });
  }
  return scheduler;
}

async function runRootTurnForTest(
  handle: RuntimeHandle,
  params: Omit<RunTurnParams, 'requestId' | 'turnId' | 'originMessageId'> & {
    requestId?: string;
    turnId?: string;
    originMessageId?: string;
  },
): Promise<RunTurnResult> {
  rootTurnSequence++;
  const application = handle.application as unknown as {
    startRootTurn(input: RunTurnParams): Promise<RunTurnResult>;
  };
  messageSchedulerForTest(handle).reserve(params.sessionId);
  return application.startRootTurn({
    ...params,
    requestId: params.requestId ?? `test-request-${rootTurnSequence}`,
    turnId: params.turnId ?? `test-turn-${rootTurnSequence}`,
    originMessageId: params.originMessageId ?? '',
  });
}

class ManualDeadlineDriver implements RuntimeDeadlineDriver {
  private nowMs = 0;
  private readonly deadlines = new Set<{
    deadline: number;
    resolve: (result: RuntimeDeadlineRaceResult<unknown>) => void;
  }>();

  now(): number {
    return this.nowMs;
  }

  get pendingCount(): number {
    return this.deadlines.size;
  }

  race<T>(operation: Promise<T>, absoluteDeadline: number): Promise<RuntimeDeadlineRaceResult<T>> {
    return new Promise((resolve) => {
      let settled = false;
      const waiter = {
        deadline: absoluteDeadline,
        resolve: (result: RuntimeDeadlineRaceResult<unknown>) => {
          if (settled) return;
          settled = true;
          this.deadlines.delete(waiter);
          resolve(result as RuntimeDeadlineRaceResult<T>);
        },
      };
      this.deadlines.add(waiter);
      void operation.then(
        (value) => waiter.resolve({ outcome: 'completed', value }),
        (error: unknown) => waiter.resolve({
          outcome: 'failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      if (absoluteDeadline <= this.nowMs) waiter.resolve({ outcome: 'deadline-exhausted' });
    });
  }

  advanceBy(milliseconds: number): void {
    this.nowMs += milliseconds;
    for (const waiter of [...this.deadlines]) {
      if (waiter.deadline <= this.nowMs) waiter.resolve({ outcome: 'deadline-exhausted' });
    }
  }
}

describe('RuntimeApp', () => {
  let agentHome: string;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'runtime-app-test-'));
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  it('routes Agent state, Environment Tools, and prompts to agentHome', async () => {
    const selectedAgentHome = join(agentHome, 'agent-home');
    const createSessionManager = vi.fn(() => ({
      sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
      getSubagentPresentationRoute: vi.fn(),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      getPersistedSession: vi.fn(() => sessionEntry('main')),
      prepareSessionWorkDirectory: vi.fn(async (id: string) => join(selectedAgentHome, 'work', id, 'files')),
    }) as never);
    const createMemoryManager = vi.fn(async () => null);
    const getBuiltinContributionUnits = vi.fn(() => []);
    const build = vi.fn(() => 'SYSTEM_PROMPT');

    const app = await RuntimeApp.create({
      agentHome: selectedAgentHome,
      applicationConfig: testApplicationConfig(undefined, {}, true),
      cliOverrides: { tools: { deny: ['task'] } },
      dependencies: createTestDependencies({
        createSessionManager,
        createMemoryManager,
        getBuiltinContributionUnits,
        createSystemPromptBuilder: () => ({ build }) as never,
      }),
    });

    await runRootTurnForTest(app, {
      sessionId: 'main',
      message: 'verify path ownership',
      promptMode: 'full',
    });

    expect(createSessionManager).toHaveBeenCalledWith(selectedAgentHome, expect.any(Object));
    expect(createMemoryManager).toHaveBeenCalledWith(expect.objectContaining({ agentHome: selectedAgentHome }));
    expect(getBuiltinContributionUnits).toHaveBeenCalledWith(
      expect.objectContaining({ agentHome: selectedAgentHome }),
      null,
    );
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ agentHome: selectedAgentHome }));
    expect(await readdir(selectedAgentHome)).toEqual(expect.arrayContaining([
      'IDENTITY.md',
      'SOUL.md',
      'AGENTS.md',
      'TOOLS.md',
    ]));
    await app.close();
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'uses the Sandbox generation captured at Root Turn admission even if a replacement is published before prompt construction',
    async () => {
      const execTempDirectory = join(agentHome, 'replacement-exec-temp');
      const config = resolveSandboxConfig({ mode: 'strict', write: [agentHome, tmpdir()] });
      let publishReplacement!: () => void;
      let publishedRuntime: ReturnType<SandboxRuntimeState['capture']> | undefined;
      const capturedRuntimes: ReturnType<SandboxRuntimeState['capture']>[] = [];
      const captureRuntime = SandboxRuntimeState.prototype.capture;
      const capture = vi.spyOn(SandboxRuntimeState.prototype, 'capture').mockImplementation(function (this: SandboxRuntimeState) {
        publishReplacement = () => {
          this.publish({
            config,
            commandRunner: vi.fn(),
            createTurnFilesystemPlan: async () => createFilesystemPlan(config, [], [], execTempDirectory),
          });
          publishedRuntime = captureRuntime.call(this);
        };
        const runtime = captureRuntime.call(this);
        capturedRuntimes.push(runtime);
        return runtime;
      });
      const build = vi.fn((_params: SystemPromptBuildParams) => 'SYSTEM_PROMPT');
      const setup = createTestDependencies({
        getBuiltinContributionUnits: () => [createEnvironmentContribution({
          agentHome, webFetchEnabled: false, execEnabled: true,
        })],
        createSystemPromptBuilder: () => Object.assign(new SystemPromptBuilder(), { build }),
      });
      const createSessionManager = setup.createSessionManager!;
      let app: RuntimeHandle | undefined;
      try {
        app = await RuntimeApp.create({
          agentHome,
          applicationConfig: testApplicationConfig(),
          dependencies: {
            ...setup,
            createSessionManager(home, options) {
              const sessions = createSessionManager(home, options);
              vi.spyOn(sessions, 'prepareSessionWorkDirectory').mockImplementationOnce(async (sessionId) => {
                publishReplacement();
                const directory = join(home, 'work', sessionId, 'files');
                await mkdir(directory, { recursive: true });
                return directory;
              });
              return sessions;
            },
          },
        });
        const params = { sessionId: 'main', message: 'check prompt paths', promptMode: 'full' } as const;
        const initial = capturedRuntimes[0];
        await runRootTurnForTest(app, params);
        const smartSession = await app.application.createSession({ permissionMode: 'smart' });
        expect(smartSession.permission.mode).toBe('smart');
        await runRootTurnForTest(app, params);
        expect(initial).toMatchObject({ generation: 0, config: { mode: 'off' } });
        expect(Object.isFrozen(initial)).toBe(true);
        expect(capturedRuntimes).toContain(initial);
        expect(capturedRuntimes).toContain(publishedRuntime);
        expect(publishedRuntime).toMatchObject({ generation: 1 });
        expect(build.mock.calls.map(([prompt]) => ({
          sessionFilesDirectory: prompt.sessionFilesDirectory,
          hostTempDirectory: prompt.hostTempDirectory,
          execTempDirectory: prompt.execTempDirectory,
        }))).toEqual([
          {
            sessionFilesDirectory: join(agentHome, 'work', 'main', 'files'),
            hostTempDirectory: tmpdir(),
            execTempDirectory: undefined,
          },
          {
            sessionFilesDirectory: join(agentHome, 'work', 'main', 'files'),
            hostTempDirectory: tmpdir(),
            execTempDirectory,
          },
        ]);
      } finally {
        capture.mockRestore();
        await app?.close();
      }
    },
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'fails closed when Environment access receives a mismatched active Turn',
    async () => {
      const hostFile = join(agentHome, 'host-readable.txt');
      await writeFile(hostFile, 'HOST_SECRET');
      let readOutcome: 'success' | 'failed' | undefined;
      let readContent: string | undefined;
      const dependencies = createTestDependencies({
        createAgentRunner: () => ({
          async run(params: RunParams): Promise<RunResult> {
            if (!params.signal) throw new Error('Expected a Root Turn signal.');
            const read = params.toolProjection.resolve('read_file');
            if (!read) throw new Error('Read File Tool was not registered.');
            const result = await read.execute({ path: hostFile }, {
              sessionId: 'mismatched-session',
              subagentDepth: params.subagentDepth ?? 0,
              turnId: params.turnId,
              callId: randomUUID(),
              executionId: randomUUID(),
              signal: params.signal,
              registerSnapshot: () => {},
              authorize: async () => {},
            });
            readOutcome = result.outcome;
            readContent = result.content;
            return {
              text: 'done',
              content: [{ type: 'text', text: 'done' }],
              stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1 },
              toolRounds: 0,
            };
          },
        }) as never,
        getBuiltinContributionUnits: (options) => [createEnvironmentContribution({
          agentHome: options.agentHome,
          webFetchEnabled: false,
          execEnabled: false,
          sandbox: options.sandbox,
          resolveFilesystemPlan: options.resolveFilesystemPlan,
        })],
      });
      let app: RuntimeHandle | undefined;
      try {
        app = await RuntimeApp.create({
          agentHome,
          applicationConfig: testApplicationConfig(),
          dependencies,
        });
        await runRootTurnForTest(app, {
          sessionId: 'main',
          message: 'read with mismatched identity',
          promptMode: 'full',
        });
        expect(readOutcome).toBe('failed');
        expect(readContent).toContain('valid active Turn');
        expect(readContent).not.toContain('HOST_SECRET');
      } finally {
        await app?.close();
      }
    },
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'routes Exec by turnId and preserves the generation captured at Root Turn admission',
    async () => {
      const config = resolveSandboxConfig({ mode: 'strict', write: [agentHome] });
      const sandboxRunner = vi.fn(runCommand);
      let publishEnabled!: () => void;
      let publishDisabled!: () => void;
      const captureRuntime = SandboxRuntimeState.prototype.capture;
      const capture = vi.spyOn(SandboxRuntimeState.prototype, 'capture').mockImplementation(function (
        this: SandboxRuntimeState,
      ) {
        publishEnabled = () => this.publish({
          config,
          commandRunner: sandboxRunner,
          createTurnFilesystemPlan: async () => createFilesystemPlan(config),
        });
        publishDisabled = () => this.publish({ config: resolveSandboxConfig({ mode: 'off' }) });
        return captureRuntime.call(this);
      });
      const outcomes: string[] = [];
      const turnIds: string[] = [];
      const dependencies = createTestDependencies({
        createAgentRunner: () => ({
          async run(params: RunParams): Promise<RunResult> {
            if (!params.signal) throw new Error('Expected a Root Turn signal.');
            if (outcomes.length === 0) publishEnabled();
            else if (outcomes.length === 1) publishDisabled();
            const exec = params.toolProjection.resolve('exec');
            if (!exec) throw new Error('Exec Tool was not registered.');
            const result = await exec.execute({ command: 'node --version' }, {
              sessionId: params.sessionId,
              subagentDepth: params.subagentDepth ?? 0,
              turnId: params.turnId,
              callId: randomUUID(),
              executionId: randomUUID(),
              signal: new AbortController().signal,
              registerSnapshot: () => {},
              authorize: async () => {},
            });
            if (result.outcome !== 'success') throw new Error(result.content);
            outcomes.push(result.outcome);
            turnIds.push(params.turnId);
            return {
              text: 'done',
              content: [{ type: 'text', text: 'done' }],
              stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1 },
              toolRounds: 0,
            };
          },
        }) as never,
        getBuiltinContributionUnits: (options) => [createEnvironmentContribution({
          agentHome: options.agentHome,
          webFetchEnabled: false,
          execEnabled: true,
          commandRunner: options.commandRunner,
          sandbox: options.sandbox,
          resolveFilesystemPlan: options.resolveFilesystemPlan,
        })],
      });
      let app: RuntimeHandle | undefined;
      try {
        app = await RuntimeApp.create({
          agentHome,
          applicationConfig: testApplicationConfig(),
          dependencies,
        });
        for (let index = 0; index < 3; index++) {
          await runRootTurnForTest(app, {
            sessionId: 'main',
            message: `run ${index}`,
            promptMode: 'full',
          });
        }
        expect(outcomes).toEqual(['success', 'success', 'success']);
        expect(sandboxRunner).toHaveBeenCalledTimes(1);
        expect(sandboxRunner.mock.calls[0]?.[0].turnId).toBe(turnIds[1]);
      } finally {
        capture.mockRestore();
        await app?.close();
      }
    },
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'keeps Root authorization constraints and filesystem prechecks on the captured Sandbox generation',
    async () => {
      const oldRoot = join(agentHome, 'old-sandbox-root');
      const newRoot = join(agentHome, 'new-sandbox-root');
      const execTempDirectory = join(agentHome, 'replacement-exec-temp');
      const initialConfig = resolveSandboxConfig({ mode: 'strict', write: [oldRoot, tmpdir()] });
      const replacementConfig = resolveSandboxConfig({ mode: 'strict', write: [newRoot, tmpdir()] });
      const capturedRuntimes: ReturnType<SandboxRuntimeState['capture']>[] = [];
      let publishedRuntime: ReturnType<SandboxRuntimeState['capture']> | undefined;
      let publishReplacement!: () => void;
      const captureRuntime = SandboxRuntimeState.prototype.capture;
      const captureSpy = vi.spyOn(SandboxRuntimeState.prototype, 'capture').mockImplementation(function (this: SandboxRuntimeState) {
        publishReplacement = () => {
          this.publish({
            config: replacementConfig,
            commandRunner: vi.fn(),
            createTurnFilesystemPlan: async () =>
              createFilesystemPlan(replacementConfig, [], [], execTempDirectory),
          });
          publishedRuntime = captureRuntime.call(this);
        };
        const runtime = captureRuntime.call(this);
        capturedRuntimes.push(runtime);
        return runtime;
      });
      const evaluatorInputs: Parameters<typeof smartApproval.createToolAuthorizationEvaluator>[0][] = [];
      const createEvaluator = smartApproval.createToolAuthorizationEvaluator;
      const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator')
        .mockImplementation((input) => {
          evaluatorInputs.push(input);
          return createEvaluator(input);
        });
      const portInputs: Parameters<typeof toolAuthorization.createToolAuthorizationPort>[0][] = [];
      const createPort = toolAuthorization.createToolAuthorizationPort;
      const portSpy = vi.spyOn(toolAuthorization, 'createToolAuthorizationPort')
        .mockImplementation((input) => {
          portInputs.push(input);
          return createPort(input);
        });
      const dependencies = createTestDependencies({
        getBuiltinContributionUnits: ({
          agentHome: home, sandbox, commandRunner, resolveFilesystemPlan,
        }) => [createEnvironmentContribution({
          agentHome: home, sandbox, commandRunner, resolveFilesystemPlan,
          webFetchEnabled: false, execEnabled: true,
        })],
      });
      const createSessionManager = dependencies.createSessionManager!;
      let app: RuntimeHandle | undefined;
      try {
        const configuration = testApplicationConfig();
        app = await RuntimeApp.create({
          agentHome,
          applicationConfig: {
            ...configuration,
            agents: { ...configuration.agents, sandbox: initialConfig },
          },
          dependencies: {
            ...dependencies,
            createSessionManager(home, options) {
              const sessions = createSessionManager(home, options);
              vi.spyOn(sessions, 'prepareSessionWorkDirectory').mockImplementationOnce(async (sessionId) => {
                publishReplacement();
                const directory = join(home, 'work', sessionId, 'files');
                await mkdir(directory, { recursive: true });
                return directory;
              });
              return sessions;
            },
          },
        });
        await runRootTurnForTest(app, {
          sessionId: 'main', message: 'check authorization generation', promptMode: 'none',
        });

        expect(evaluatorInputs[0]).toMatchObject({
          sandboxEnabled: true, resourceConstraints: initialConfig,
        });
        const plan = await portInputs[0]?.resolveFilesystemPlan?.();
        expect(plan?.grants.some(grant => grant.root === oldRoot)).toBe(true);
        expect(plan?.grants.some(grant => grant.root === newRoot)).toBe(false);
        expect(capturedRuntimes[1]).toMatchObject({ generation: 0, config: initialConfig });
        expect(publishedRuntime).toMatchObject({ generation: 1, config: replacementConfig });
      } finally {
        captureSpy.mockRestore();
        evaluatorSpy.mockRestore();
        portSpy.mockRestore();
        await app?.close();
      }
    },
  );

  it('captures named Agent metadata and bodies during bootstrap without refreshing them on Root reload', async () => {
    const bootstrap = vi.spyOn(runtimeBootstrap, 'bootstrapRuntime');
    let app: RuntimeHandle | undefined;
    try {
      app = await RuntimeApp.create({
        agentHome,
        applicationConfig: testApplicationConfig(),
        dependencies: createTestDependencies(),
      });
      const result: Awaited<ReturnType<typeof runtimeBootstrap.bootstrapRuntime>> | undefined
        = await bootstrap.mock.results[0]?.value;
      const snapshot = result?.resources.agentDefinitions;
      expect(snapshot?.definitions.map(definition => definition.id))
        .toEqual(['explorer', 'researcher', 'reviewer']);
      const reviewer = snapshot?.definitions.find(definition => definition.id === 'reviewer');
      expect(reviewer?.contextFiles).toHaveLength(4);
      expect(reviewer?.contextFiles[0].content).not.toContain('description:');
      await writeFile(join(agentHome, 'agents', 'reviewer', 'IDENTITY.md'),
        '---\ndescription: Changed on disk\n---\nChanged body');
      await app.application.reloadContextFiles();
      expect(result?.resources.agentDefinitions).toBe(snapshot);
      expect(reviewer?.description).not.toBe('Changed on disk');
      expect(reviewer?.contextFiles[0].content).not.toContain('Changed body');
    } finally {
      await app?.close();
      bootstrap.mockRestore();
    }
  });

  it('closes SessionManager before managed processes and reports both resources', async () => {
    const cleanupOrder: string[] = [];
    const closeSessionManager = vi.fn(async () => {
      cleanupOrder.push('sessionManager');
    });
    const shutdownManagedProcesses = vi.fn(async () => {
      cleanupOrder.push('managedProcesses');
    });
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: closeSessionManager,
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
        }) as never,
        createMemoryManager: async () => null,
        managedProcessLifecycle: {
          cleanupSession: vi.fn(async () => undefined),
          shutdown: shutdownManagedProcesses,
        },
      }),
    });

    const report = await app.close();

    expect(cleanupOrder).toEqual(['sessionManager', 'managedProcesses']);
    expect(report.completed).toEqual(expect.arrayContaining([
      'sessionManager',
      'managedProcesses',
    ]));
  });

  it('reports SessionManager cleanup failure without skipping managed processes', async () => {
    const shutdownManagedProcesses = vi.fn(async () => undefined);
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => {
            throw new Error('session cleanup failed');
          }),
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
        }) as never,
        createMemoryManager: async () => null,
        managedProcessLifecycle: {
          cleanupSession: vi.fn(async () => undefined),
          shutdown: shutdownManagedProcesses,
        },
      }),
    });

    const report = await app.close();

    expect(report.failed).toContainEqual({
      resource: 'sessionManager',
      message: 'session cleanup failed',
    });
    expect(shutdownManagedProcesses).toHaveBeenCalledTimes(1);
  });

  it('rejects archive, delete, and fork while a Session is active or queued', async () => {
    const releaseRun = createDeferred<void>();
    const archiveSession = vi.fn(async (sessionId: string) => ({
      ...sessionEntry(sessionId),
      archivedAt: 2,
    }));
    const deleteSession = vi.fn(async () => undefined);
    const forkSession = vi.fn(async () => sessionEntry('fork'));
    const runnerRun = vi.fn(async (): Promise<RunResult> => {
      await releaseRun.promise;
      return {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
          archiveSession,
          prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
          deleteSession,
          forkSession,
        }) as never,
        createAgentRunner: () => ({ run: runnerRun }) as never,
        createMemoryManager: async () => null,
      }),
    });

    const assertBusy = async () => {
      await expect(app.application.archiveSession('main')).rejects.toMatchObject({
        code: 'SESSION_BUSY',
      });
      await expect(app.application.deleteSession('main')).rejects.toMatchObject({
        code: 'SESSION_BUSY',
      });
      await expect(app.application.forkSession('main')).rejects.toMatchObject({
        code: 'SESSION_BUSY',
      });
    };

    const activeTurn = runRootTurnForTest(app, {
      sessionId: 'main',
      message: 'active',
      promptMode: 'full',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));
    await assertBusy();
    releaseRun.resolve();
    await activeTurn;

    const scheduler = queueMessagesForTest(app, 'main', ['queued']);
    await assertBusy();
    scheduler.dropPending('main');

    expect(archiveSession).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(forkSession).not.toHaveBeenCalled();
    await app.close();
  });

  it('cleans Session-owned processes on deletion and all processes on shutdown', async () => {
    const deletionOrder: string[] = [];
    const assertSessionDeletable = vi.fn(() => {
      deletionOrder.push('validate');
    });
    const deleteSession = vi.fn(async () => {
      deletionOrder.push('delete');
    });
    const cleanupSession = vi.fn(async () => {
      deletionOrder.push('cleanup');
    });
    const shutdown = vi.fn(async () => undefined);
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
          assertSessionDeletable,
          deleteSession,
        }) as never,
        createMemoryManager: async () => null,
        managedProcessLifecycle: { cleanupSession, shutdown },
      }),
    });

    await app.application.deleteSession('main');
    expect(deleteSession).toHaveBeenCalledWith('main');
    expect(cleanupSession).toHaveBeenCalledWith('main');
    expect(deletionOrder).toEqual(['validate', 'cleanup', 'validate', 'delete']);

    const report = await app.close();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(report.completed).toContain('managedProcesses');
  });

  it('keeps a Session intact when managed process cleanup fails', async () => {
    const deleteSession = vi.fn(async () => undefined);
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
          assertSessionDeletable: vi.fn(),
          deleteSession,
        }) as never,
        createMemoryManager: async () => null,
        managedProcessLifecycle: {
          cleanupSession: vi.fn(async () => {
            throw new Error('process cleanup failed');
          }),
          shutdown: vi.fn(async () => undefined),
        },
      }),
    });

    await expect(app.application.deleteSession('main')).rejects.toThrow('process cleanup failed');
    expect(deleteSession).not.toHaveBeenCalled();
    await app.close();
  });

  it('acquires Extensions during Runtime Bootstrap from generic Host startup facts', async () => {
    const installDir = join(agentHome, 'installation');
    const environment = Object.freeze({});
    await writeFile(join(agentHome, 'config.json'), '{}\n', 'utf8');
    const snapshot = await loadAgentConfig({ agentHome });
    const create = vi.fn(() => ({
      registration: { id: 'external-bootstrap', source: 'external' as const, register() {} },
      start() {},
      stop() {},
    }));
    const acquiredUnit: LoadedRuntimeUnit = Object.freeze({
      unitId: 'external-bootstrap',
      source: 'external',
      orderKey: 'external-bootstrap',
      required: false,
      initiallyEnabled: true,
      dependencies: Object.freeze([]),
      create,
    });
    const discovery = Object.freeze({
      candidates: Object.freeze([Object.freeze({
        descriptor: Object.freeze({
          manifestVersion: 1 as const,
          id: 'disabled-extension',
          version: '1.0.0',
          entry: 'entry.js',
          configSchema: Object.freeze({ type: 'object' }),
        }),
        installationPath: join(installDir, 'extensions', 'disabled-extension'),
        entryPath: join(installDir, 'extensions', 'disabled-extension', 'entry.js'),
      })]),
      diagnostics: Object.freeze([]),
    });
    const diagnostics = Object.freeze([Object.freeze({
      category: 'disabled' as const,
      code: 'extension_disabled' as const,
      extensionId: 'disabled-extension',
    })]);
    const acquireExtensions = vi.fn(async () => Object.freeze({
      discovery,
      loadedUnits: Object.freeze([acquiredUnit]),
      diagnostics,
    }));
    const bootstrap = vi.spyOn(runtimeBootstrap, 'bootstrapRuntime');
    let app: RuntimeHandle | undefined;
    try {
      app = await RuntimeApp.create({
        agentHome,
        applicationConfig: testApplicationConfig(),
        startupContext: {
          installDir,
          configuration: snapshot,
          environment,
        },

        dependencies: createTestDependencies({ acquireExtensions }),
      });

      expect(acquireExtensions).toHaveBeenCalledOnce();
      expect(acquireExtensions).toHaveBeenCalledWith({
        extensionsDir: join(installDir, 'extensions'),
        extensionsConfig: snapshot.extensions,
        environment,
      });
      expect(create).toHaveBeenCalledOnce();
      expect(acquireExtensions.mock.invocationCallOrder[0])
        .toBeLessThan(create.mock.invocationCallOrder[0]!);
      const result = await bootstrap.mock.results[0]?.value;
      expect(result?.extensionMetadata?.discovery).toBe(discovery);
      expect(result?.extensionMetadata?.diagnostics).toBe(diagnostics);
      expect(Object.isFrozen(result?.extensionMetadata)).toBe(true);
      expect(result?.extensionMetadata).not.toHaveProperty('loadedUnits');
    } finally {
      bootstrap.mockRestore();
      await app?.close();
    }
  });

  it('shares Settings with Channels and embedding, publishing saved LLM updates and restoring failed drafts', async () => {
    const chat = vi.fn(async () => ({
      content: [], toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 },
    }));
    const builtin = {
      sources: [{
        id: 'relay', baseURL: 'https://settings.example/v1',
        models: [{ modelId: 'one', protocol: 'openai-responses' }],
      }],
    };
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: { builtin, defaultModel: { providerId: 'builtin', modelId: 'relay:one' } },
    }));
    const configuration = await loadAgentConfig({ agentHome, environment: {} });
    const testChannel = createTestChannel('settings-channel');
    let capabilities: ChannelRuntimeCapabilities | undefined;
    testChannel.channel.bindRuntimeCapabilities = (value) => { capabilities = value; };
    const app = await RuntimeApp.create({
      agentHome,
      startupContext: { installDir: join(agentHome, 'installation'), configuration, environment: {} },
      loadedUnits: [testChannel.unit],

      dependencies: createTestDependencies({
        createBuiltinProviderUnit: (config) => createBuiltinLlmProviderUnit(config, {
          createClient: () => ({ chat, chatStream: () => { throw new Error('Unexpected stream.'); } }),
        }),
        createMemoryManager: async () => null,
      }),
    });
    function revisionOf(output: unknown): string {
      if (output === null || typeof output !== 'object') throw new Error('Expected Settings output.');
      const value: unknown = 'section' in output ? output.section
        : 'sections' in output && Array.isArray(output.sections) ? output.sections[0] : undefined;
      if (value === null || typeof value !== 'object' || !('revision' in value) || typeof value.revision !== 'string') {
        throw new Error('Expected section revision.');
      }
      return value.revision;
    }
    try {
      expect(capabilities?.settings).toBe(app.application.settings);
      const loaded = await app.application.settings.execute({ requestId: 'load', action: 'load', input: {} });
      expect(loaded).toMatchObject({ ok: true, output: { modelCatalog: { providers: [
        expect.objectContaining({ providerId: 'builtin', configurationSectionId: 'llm' }),
      ] } } });
      const beforeTest = await readFile(join(agentHome, 'config.json'), 'utf8');
      const beforeCatalog = (await app.application.getModelCatalog());
      expect(await app.application.settings.execute({
        requestId: 'test-draft', action: 'test_llm_model',
        input: {
          reference: { providerId: 'builtin', modelId: 'relay:one' },
          builtin: { settings: builtin },
        },
      })).toMatchObject({ ok: true, output: { outcome: 'completed' } });
      expect(chat).toHaveBeenCalledOnce();
      expect((await app.application.getModelCatalog())).toEqual(beforeCatalog);
      expect(await readFile(join(agentHome, 'config.json'), 'utf8')).toBe(beforeTest);
      const draft = {
        builtin: {
          sources: [{
            ...builtin.sources[0],
            models: [...builtin.sources[0].models, { modelId: 'two', protocol: 'openai-responses' }],
          }],
        },
        defaultModel: { providerId: 'builtin', modelId: 'relay:two' },
      };
      const saved = await app.application.settings.execute({
        requestId: 'save', action: 'update',
        input: { sectionId: 'llm', expectedRevision: revisionOf(loaded.output), settings: draft },
      });
      expect(saved).toMatchObject({ ok: true });
      const catalog = (await app.application.getModelCatalog());
      expect(catalog).toMatchObject({
        generation: 2,
        defaultSelection: { state: 'available', reference: { providerId: 'builtin', modelId: 'relay:two' } },
      });
      const failed = await app.application.settings.execute({
        requestId: 'failed-draft', action: 'update',
        input: {
          sectionId: 'llm', expectedRevision: revisionOf(saved.output), settings: draft,
          credentials: { '/builtin/sources/relay/apiKey': { operation: 'replace', value: '${UNAVAILABLE_KEY}' } },
        },
      });
      expect(failed).toMatchObject({ ok: false, error: { code: 'application_failed_rolled_back' } });
      expect((await app.application.getModelCatalog())).toEqual(catalog);
      expect(JSON.parse(await readFile(join(agentHome, 'config.json'), 'utf8')).llm).toEqual(draft);
      expect(revisionOf(failed.output)).not.toBe(revisionOf(saved.output));
    } finally {
      const report = await app.close();
      expect(report.failed).toEqual([]);
      expect(report.residuals).toEqual([]);
    }
    expect(await app.application.settings.execute({ requestId: 'closed', action: 'update', input: {} }))
      .toMatchObject({ ok: false, error: { code: 'runtime_closing' } });
  });

  it('publishes successful Sandbox toggles and leaves the previous runtime active after preparation fails', async () => {
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      agents: { sandbox: resolveSandboxConfig() },
    }));
    const configuration = await loadAgentConfig({ agentHome, environment: {} });
    const execTempDirectory = join(agentHome, 'sandbox-temp');
    const environmentSpies = [
      vi.spyOn(environment, 'getSandboxDependencyReads').mockResolvedValue([]),
      vi.spyOn(environment, 'getHostPathReads').mockResolvedValue([]),
      vi.spyOn(environment, 'resolveExecTempDirectory').mockResolvedValue(execTempDirectory),
      vi.spyOn(environment, 'ensureExecTempDirectory').mockResolvedValue(execTempDirectory),
    ];
    const enabledNetwork = process.platform === 'win32' ? 'outbound-and-loopback' : 'outbound';
    let failRunnerPreparation = false;
    const createSandboxCommandRunner = vi.fn<RuntimeDependencies['createSandboxCommandRunner']>(async () => {
      if (failRunnerPreparation) throw new Error('private-native-probe-error');
      return () => { throw new Error('Sandbox command was not expected in this test.'); };
    });
    let app: RuntimeHandle | undefined;
    try {
      app = await RuntimeApp.create({
        agentHome,
        startupContext: { installDir: join(agentHome, 'installation'), configuration, environment: {} },
        dependencies: createTestDependencies({ createSandboxCommandRunner }),
      });

      const loaded = await app.application.settings.execute({ requestId: 'sandbox-load', action: 'load', input: {} });
      const initial = settingsSection(loaded, 'agents:sandbox');
      if (typeof initial['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
      const enabled = await app.application.settings.execute({
        requestId: 'sandbox-enable', action: 'update',
        input: {
          sectionId: 'agents:sandbox', expectedRevision: initial['revision'],
          settings: { mode: 'strict', network: enabledNetwork },
        },
      });
      expect(enabled).toMatchObject({
        ok: true, output: { applicationOutcome: 'applied', section: { restartRequired: false } },
      });
      if (enabledNetwork === 'outbound-and-loopback') {
        expect(enabled).toMatchObject({
          output: { warnings: [{ code: 'sandbox_host_loopback', message: expect.stringContaining('bidirectional') }] },
        });
      }
      const enabledSection = settingsSection(enabled, 'agents:sandbox');
      if (typeof enabledSection['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
      const disabled = await app.application.settings.execute({
        requestId: 'sandbox-disable', action: 'update',
        input: {
          sectionId: 'agents:sandbox', expectedRevision: enabledSection['revision'],
          settings: resolveSandboxConfig(),
        },
      });
      expect(disabled).toMatchObject({
        ok: true, output: { applicationOutcome: 'applied', section: { restartRequired: false } },
      });

      failRunnerPreparation = true;
      const disabledSection = settingsSection(disabled, 'agents:sandbox');
      if (typeof disabledSection['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
      const failedEnable = await app.application.settings.execute({
        requestId: 'sandbox-failed-enable', action: 'update',
        input: {
          sectionId: 'agents:sandbox', expectedRevision: disabledSection['revision'],
          settings: { mode: 'strict', network: 'outbound' },
        },
      });
      expect(failedEnable).toMatchObject({
        ok: false, error: { code: 'application_failed_rolled_back' },
        output: { applicationOutcome: 'failed', fileState: 'restored', rollback: 'completed' },
      });
      expect(JSON.stringify(failedEnable)).not.toContain('private-native-probe-error');
      expect(createSandboxCommandRunner).toHaveBeenCalledTimes(2);
      const saved = record(JSON.parse(await readFile(join(agentHome, 'config.json'), 'utf8')));
      expect(record(record(saved['agents'])['sandbox'])).toEqual(resolveSandboxConfig());
      const reloaded = await app.application.settings.execute({ requestId: 'sandbox-reload', action: 'load', input: {} });
      expect(settingsSection(reloaded, 'agents:sandbox')).toMatchObject({
        settings: resolveSandboxConfig(), appliedSettings: resolveSandboxConfig(),
        restartRequired: false, applicationStatus: 'current',
      });
    } finally {
      await app?.close();
      for (const spy of environmentSpies) spy.mockRestore();
    }
  });

  it.skipIf(!supportsNativeSandboxRuntime())('hot-switches native Exec containment through live channel Turns', async () => {
    const workspace = join(agentHome, 'sandbox-workspace');
    const privateDirectory = join(workspace, 'private');
    await mkdir(privateDirectory, { recursive: true });
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: testApplicationConfig().llm,
      agents: { sandbox: resolveSandboxConfig() },
    }));
    const configuration = await loadAgentConfig({ agentHome, environment: {} });
    const sandboxConfig = resolveSandboxConfig({
      mode: 'strict',
      network: 'none',
      write: [workspace],
      deny: [privateDirectory],
    });
    const disabledConfig = resolveSandboxConfig();
    const nativeBackends = new Set<string>();
    let failRunnerPreparation = false;
    const sandboxResults: Array<{ label: string; outcome: string; content: string }> = [];
    const commands: Array<{ label: string; command: string }> = [];
    const createSandboxCommandRunner: RuntimeDependencies['createSandboxCommandRunner'] = async (
      config,
      home,
      dependencyReads,
    ) => {
      if (failRunnerPreparation) throw new Error('injected-native-runner-preparation-failure');
      const runner = await createMxcCommandRunner(config, home, undefined, dependencyReads);
      nativeBackends.add(process.platform === 'win32' ? 'Windows MXC BaseContainer' : 'Linux bubblewrap');
      return runner;
    };
    const testChannel = createApprovalTestChannel('sandbox-native-hot-toggle', { approvalRequests: [] });
    let app: RuntimeHandle | undefined;
    try {
      app = await RuntimeApp.create({
        agentHome,
        loadedUnits: [testChannel.unit],
        startupContext: { installDir: join(agentHome, 'installation'), configuration, environment: {} },
        dependencies: createTestDependencies({
          createAgentRunner: () => ({
            async run(params: RunParams): Promise<RunResult> {
              const next = commands.shift();
              if (!next) throw new Error('No native Sandbox command was queued for this Turn.');
              const exec = params.toolProjection.resolve('exec');
              if (!exec) throw new Error('Exec Tool was not registered for this Turn.');
              const result = await exec.execute({ command: next.command, cwd: workspace }, {
                sessionId: params.sessionId,
                subagentDepth: params.subagentDepth ?? 0,
                turnId: params.turnId,
                callId: randomUUID(),
                executionId: randomUUID(),
                signal: params.signal ?? new AbortController().signal,
                registerSnapshot: () => {},
                authorize: async () => {},
              });
              sandboxResults.push({ label: next.label, outcome: result.outcome, content: result.content });
              return {
                text: result.content,
                content: [{ type: 'text', text: result.content }],
                stopReason: result.outcome === 'success' ? 'end_turn' : 'error',
                usage: { inputTokens: 1, outputTokens: 1 },
                toolRounds: 1,
              };
            },
          }) as never,
          createSandboxCommandRunner,
          getBuiltinContributionUnits: options => [createEnvironmentContribution({
            agentHome: options.agentHome,
            webFetchEnabled: false,
            execEnabled: true,
            commandRunner: options.commandRunner,
            sandbox: options.sandbox,
            resolveFilesystemPlan: options.resolveFilesystemPlan,
          })],
        }),
      });

      const { sessionId } = await app.application.createSession();
      await mkdir(join(agentHome, 'work', sessionId, 'files'), { recursive: true });
      const runCommandTurn = async (label: string, command: string) => {
        commands.push({ label, command });
        await testChannel.dispatch({ sessionId, message: label });
        expect(commands).toHaveLength(0);
        const result = sandboxResults.at(-1);
        expect(result?.label).toBe(label);
        return result!;
      };
      const updateSandbox = async (settings: ReturnType<typeof resolveSandboxConfig>, requestId: string) => {
        const loaded = await app!.application.settings.execute({ requestId: `${requestId}-load`, action: 'load', input: {} });
        const section = settingsSection(loaded, 'agents:sandbox');
        if (typeof section['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
        return app!.application.settings.execute({
          requestId,
          action: 'update',
          input: { sectionId: 'agents:sandbox', expectedRevision: section['revision'], settings },
        });
      };

      const hostDirectBefore = await runCommandTurn(
        'host-direct-before',
        `node -e "require('node:fs').writeFileSync('private/host-before.txt','HOST_DIRECT_BEFORE')"`,
      );
      expect(hostDirectBefore?.outcome).toBe('success');
      expect(await readFile(join(privateDirectory, 'host-before.txt'), 'utf8')).toBe('HOST_DIRECT_BEFORE');

      const enabled = await updateSandbox(sandboxConfig, 'sandbox-native-enable');
      expect(enabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
      const allowed = await runCommandTurn(
        'sandbox-allowed',
        `node -e "require('node:fs').writeFileSync('allowed.txt','SANDBOX_ALLOWED')"`,
      );
      expect(allowed?.outcome).toBe('success');
      expect(await readFile(join(workspace, 'allowed.txt'), 'utf8')).toBe('SANDBOX_ALLOWED');

      const denied = await runCommandTurn(
        'sandbox-denied',
        `node -e "require('node:fs').writeFileSync('private/denied.txt','SANDBOX_DENIED')"`,
      );
      expect(denied?.outcome).toBe('failed');
      await expect(readFile(join(privateDirectory, 'denied.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      const disabled = await updateSandbox(disabledConfig, 'sandbox-native-disable');
      expect(disabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
      const hostDirectAfter = await runCommandTurn(
        'host-direct-after',
        `node -e "require('node:fs').writeFileSync('private/host-after.txt','HOST_DIRECT_AFTER')"`,
      );
      expect(hostDirectAfter?.outcome).toBe('success');
      expect(await readFile(join(privateDirectory, 'host-after.txt'), 'utf8')).toBe('HOST_DIRECT_AFTER');

      failRunnerPreparation = true;
      const failedEnable = await updateSandbox(sandboxConfig, 'sandbox-native-failed-enable');
      expect(failedEnable).toMatchObject({
        ok: false,
        error: { code: 'application_failed_rolled_back' },
        output: { applicationOutcome: 'failed', fileState: 'restored', rollback: 'completed' },
      });
      expect(JSON.stringify(failedEnable)).not.toContain('injected-native-runner-preparation-failure');
      const saved = record(JSON.parse(await readFile(join(agentHome, 'config.json'), 'utf8')));
      expect(record(record(saved['agents'])['sandbox'])).toEqual(disabledConfig);
      const afterFailedEnable = await runCommandTurn(
        'host-direct-after-failed-enable',
        `node -e "require('node:fs').writeFileSync('private/host-after-failure.txt','HOST_DIRECT_AFTER_FAILURE')"`,
      );
      expect(afterFailedEnable?.outcome).toBe('success');
      expect(await readFile(join(privateDirectory, 'host-after-failure.txt'), 'utf8')).toBe('HOST_DIRECT_AFTER_FAILURE');
      failRunnerPreparation = false;

      for (let cycle = 1; cycle <= 20; cycle++) {
        const cycleEnabled = await updateSandbox(sandboxConfig, `sandbox-native-cycle-${cycle}-enable`);
        expect(cycleEnabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
        if (cycle === 20) {
          const lastNativeTurn = await runCommandTurn(
            'sandbox-cycle-twenty',
            `node -e "require('node:fs').writeFileSync('cycle-twenty.txt','SANDBOX_CYCLE_TWENTY')"`,
          );
          expect(lastNativeTurn?.outcome).toBe('success');
          expect(await readFile(join(workspace, 'cycle-twenty.txt'), 'utf8')).toBe('SANDBOX_CYCLE_TWENTY');
        }
        const cycleDisabled = await updateSandbox(disabledConfig, `sandbox-native-cycle-${cycle}-disable`);
        expect(cycleDisabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
      }

      const finalHostDirect = await runCommandTurn(
        'host-direct-after-twenty-cycles',
        `node -e "require('node:fs').writeFileSync('private/host-after-cycles.txt','HOST_DIRECT_AFTER_CYCLES')"`,
      );
      expect(finalHostDirect?.outcome).toBe('success');
      expect(await readFile(join(privateDirectory, 'host-after-cycles.txt'), 'utf8')).toBe('HOST_DIRECT_AFTER_CYCLES');
      const expectedBackend = process.platform === 'win32' ? 'Windows MXC BaseContainer' : 'Linux bubblewrap';
      expect([...nativeBackends]).toEqual([expectedBackend]);
    } finally {
      await app?.close();
    }
  }, 180_000);

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('publishes Session modes without auto-approving Sandbox-off Root and Child writes', async () => {
    const workspace = join(agentHome, 'fixture-workspace');
    await mkdir(workspace);
    const sandbox = { mode: 'strict', network: 'outbound', write: [workspace] };
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: testApplicationConfig().llm,
      agents: { sandbox, list: [{ id: 'reviewer', description: 'write fixture' }] },
    }));
    const configuration = await loadAgentConfig({ agentHome, environment: {} });
    const execTempDirectory = join(agentHome, 'sandbox-temp');
    const environmentSpies = [
      vi.spyOn(environment, 'getSandboxDependencyReads').mockResolvedValue([]),
      vi.spyOn(environment, 'getHostPathReads').mockResolvedValue([]),
      vi.spyOn(environment, 'resolveExecTempDirectory').mockResolvedValue(execTempDirectory),
      vi.spyOn(environment, 'ensureExecTempDirectory').mockResolvedValue(execTempDirectory),
    ];
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let getCapturedMode: RunParams['getSessionPermissionMode'];
    const sessions = new SessionManager(agentHome);
    const rootPath = join(agentHome, 'old-root.txt');
    const childPath = join(agentHome, 'old-child.txt');
    const newPath = join(workspace, 'new-root.txt');
    const approvalRequests: ApprovalRequest[] = [];
    const approvalClosures: Array<{ request: ApprovalRequest; result: ApprovalClosedResult }> = [];
    const approvalChannel = createApprovalTestChannel('sandbox-allow-all', {
      approvalRequests, approvalClosures, autoDecision: null,
    });
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const { sessionId, turnId, signal, toolAuthorization } = params;
      const depth = params.subagentDepth ?? 0;
      const write = async (path: string) => {
        const tool = params.toolProjection.resolve('write_file');
        if (!tool || !signal || !toolAuthorization) throw new Error('Missing fixture write authorization.');
        const call = { turnId, callId: randomUUID(), executionId: randomUUID(), toolName: 'write_file' };
        const input = { path, content: 'fixture' };
        await sessions.appendToolExecutionAccepted(sessionId, call);
        const result = await tool.execute(input, {
          ...call, sessionId, subagentDepth: depth, signal, registerSnapshot: () => {},
          authorize: request => toolAuthorization.authorize({
            ...call, sessionId, unitId: 'builtin-environment', input,
          }, request, signal),
        });
        expect(result.outcome, result.content).toBe('success');
      };
      if (params.message === 'hold captured mode') {
        getCapturedMode = params.getSessionPermissionMode;
        entered.resolve();
        await release.promise;
      } else if (depth > 0) {
        await write(childPath);
      } else if (params.message === 'new Sandbox-on Turn') {
        await write(newPath);
      } else {
        const task = params.toolProjection.resolve('task');
        if (!task || !signal) throw new Error('Missing fixture Task Tool.');
        const callId = randomUUID();
        const input = { subagent_type: 'reviewer', description: 'write fixture', prompt: 'write the Child file' };
        await sessions.appendMessage(sessionId, {
          turnId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'task', input }],
        });
        const [, result] = await Promise.all([
          write(rootPath),
          task.execute(input, {
            sessionId, turnId, callId, executionId: randomUUID(), subagentDepth: depth,
            signal, registerSnapshot: () => {}, authorize: async () => {},
          }),
        ]);
        expect(result.outcome, result.content).toBe('success');
      }
      return {
        text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
      };
    });
    let app: RuntimeHandle | undefined;
    let unsubscribe = () => {};
    let unsubscribeSandbox = () => {};
    let initialSandboxMode: string | undefined;
    const sandboxModeChanges: string[] = [];
    approvalChannel.channel.bindRuntimeCapabilities = (capabilities) => {
      initialSandboxMode = capabilities.sandbox.getMode();
      unsubscribeSandbox = capabilities.sandbox.onModeChanged(mode => sandboxModeChanges.push(mode));
    };
    try {
      app = await RuntimeApp.create({
        agentHome,
        loadedUnits: [approvalChannel.unit],
        startupContext: { installDir: join(agentHome, 'installation'), configuration, environment: {} },
        dependencies: createTestDependencies({
          createSessionManager: () => sessions,
          createAgentRunner: () => ({ run }) as never,
          getBuiltinContributionUnits: options => [createEnvironmentContribution({
            ...options, webFetchEnabled: false, execEnabled: false,
          })],
          createSandboxCommandRunner: async () => () => {
            throw new Error('Sandbox command was not expected in this test.');
          },
        }),
      });
      expect(initialSandboxMode).toBe('strict');
      const smart = await app.application.createSession({ permissionMode: 'smart' });
      const explicitlyManual = await app.application.createSession({ permissionMode: 'smart' });
      const allowAll = await app.application.createSession({ permissionMode: 'allow_all' });
      const changes: Array<{ sessionId: string; mode: string }> = [];
      unsubscribe = app.application.onSessionPermissionModeChanged(state => changes.push(state));

      const running = runRootTurnForTest(app, {
        sessionId: smart.sessionId, message: 'hold captured mode', promptMode: 'full',
      });
      await entered.promise;
      expect(getCapturedMode?.()).toBe('smart');

      const loaded = await app.application.settings.execute({ requestId: 'load-sandbox', action: 'load', input: {} });
      const initialSection = settingsSection(loaded, 'agents:sandbox');
      if (typeof initialSection['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
      const disabled = await app.application.settings.execute({
        requestId: 'disable-sandbox', action: 'update',
        input: {
          sectionId: 'agents:sandbox', expectedRevision: initialSection['revision'],
          settings: resolveSandboxConfig(),
        },
      });
      expect(disabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
      expect(sandboxModeChanges).toEqual(['off']);
      expect(app.application.getSessionPermissionMode(smart.sessionId).mode).toBe('smart');
      expect(getCapturedMode?.()).toBe('smart');
      expect(changes.filter(change => change.sessionId === smart.sessionId).map(change => change.mode))
        .toEqual([]);

      app.application.setSessionPermissionMode({
        sessionId: explicitlyManual.sessionId, mode: 'manual',
      });
      const pendingAllowAll = runRootTurnForTest(app, {
        sessionId: allowAll.sessionId, turnId: 'old-sandbox-off-turn',
        message: 'write from Root and Child', promptMode: 'full',
      });
      void pendingAllowAll.catch(() => {}); // The test may shut down while these writes are pending.
      await vi.waitFor(() => expect(approvalRequests).toHaveLength(2));
      expect(approvalRequests.map(request => request.sessionId)).toEqual([allowAll.sessionId, allowAll.sessionId]);
      const turnIds = new Set(approvalRequests.map(request => request.turnId));
      expect(turnIds.size).toBe(2);
      expect(turnIds.has('old-sandbox-off-turn')).toBe(true);
      const disabledSection = settingsSection(disabled, 'agents:sandbox');
      if (typeof disabledSection['revision'] !== 'string') throw new Error('Expected Sandbox revision.');
      const enabled = await app.application.settings.execute({
        requestId: 'enable-sandbox', action: 'update',
        input: {
          sectionId: 'agents:sandbox', expectedRevision: disabledSection['revision'],
          settings: sandbox,
        },
      });
      expect(enabled).toMatchObject({ ok: true, output: { applicationOutcome: 'applied' } });
      expect(sandboxModeChanges).toEqual(['off', 'strict']);
      expect(app.application.getSessionPermissionMode(smart.sessionId).mode).toBe('smart');
      expect(app.application.getSessionPermissionMode(explicitlyManual.sessionId).mode).toBe('manual');
      expect(getCapturedMode?.()).toBe('smart');
      await expect(readFile(rootPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(childPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(approvalClosures).toEqual([]);
      expect(changes.filter(change => change.sessionId === smart.sessionId).map(change => change.mode))
        .toEqual([]);
      expect(changes.filter(change => change.sessionId === explicitlyManual.sessionId).map(change => change.mode))
        .toEqual(['manual']);
      expect(changes.filter(change => change.sessionId === allowAll.sessionId).map(change => change.mode))
        .toEqual(['manual', 'allow_all']);

      for (const { id } of approvalRequests) {
        approvalChannel.respond({ id, kind: 'approval', outcome: 'submitted', decision: 'allow' });
      }
      await pendingAllowAll;
      expect(approvalClosures.map(({ result }) => result)).toEqual([
        { code: 'approved', source: 'user' }, { code: 'approved', source: 'user' },
      ]);
      expect(await readFile(rootPath, 'utf8')).toBe('fixture');
      expect(await readFile(childPath, 'utf8')).toBe('fixture');
      await runRootTurnForTest(app, { sessionId: allowAll.sessionId, message: 'new Sandbox-on Turn', promptMode: 'full' });
      expect(await readFile(newPath, 'utf8')).toBe('fixture');
      expect(approvalRequests).toHaveLength(2);
      release.resolve();
      await running;
    } finally {
      release.resolve();
      unsubscribe();
      unsubscribeSandbox();
      await app?.close();
      for (const spy of environmentSpies) spy.mockRestore();
    }
  });

  it('admits an existing canonical session and rejects an unknown identity', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const getPersistedSession = vi.fn((candidate: string) =>
      candidate === sessionId ? sessionEntry(sessionId) : undefined,
    );
    const build = vi.fn(() => 'SYSTEM_PROMPT');
    const runnerRun = vi.fn(async (_params: RunParams): Promise<RunResult> => ({
      text: 'hello',
      content: [{ type: 'text', text: 'hello' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 2 },
      toolRounds: 0,
    }));

    const deps = createTestDependencies({
      createSessionManager: () => ({
        sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
        getSubagentPresentationRoute: vi.fn(),
        initialize: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        getPersistedSession,
        prepareSessionWorkDirectory: vi.fn(async (sessionId: string) => join(agentHome, 'work', sessionId, 'files')),
      }) as never,
      createSystemPromptBuilder: () => ({ build } as never),
      createAgentRunner: () => ({ run: runnerRun } as never),
      createMemoryManager: async () => null,
    });

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: deps,
    });

    const result = await runRootTurnForTest(app, {
      sessionId: sessionId,
      message: 'Hello runtime',
      promptMode: 'full',
    });

    expect(getPersistedSession).toHaveBeenCalledWith(sessionId);
    expect(build).toHaveBeenCalled();
    expect(runnerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        message: 'Hello runtime',
        userPrompt: expect.stringContaining('</turn_start>\n\nHello runtime'),
        resolvedModel: expect.objectContaining({
          identity: { providerId: 'test', modelId: 'test-model' },
          referenceSource: 'config-default',
        }),
        systemPrompt: 'SYSTEM_PROMPT',
      }),
    );
    expect(result.sessionId).toBe(sessionId);
    expect(result.text).toBe('hello');
    expect(app.application.getState().phase).toBe('ready');

    runnerRun.mockClear();
    await expect(runRootTurnForTest(app, {
      sessionId: '00000000-0000-4000-8000-000000000002',
      message: 'unknown',
      promptMode: 'full',
    })).rejects.toThrow('was not found');
    expect(runnerRun).not.toHaveBeenCalled();
    await app.close();
  });

  it('uses the injected application projection without rereading Workspace configuration', async () => {
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      agents: {
        memory: {
          enabled: false,
          chunking: { chunkChars: 800, overlapChars: 80 },
        },
      },
      logger: {},
    }), 'utf8');
    const snapshot = await loadAgentConfig({ agentHome: agentHome });
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      agents: { memory: { enabled: true } },
    }), 'utf8');
    const createMemoryManager = vi.fn(async () => null);

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: {
        ...snapshot.application,
        llm: testApplicationConfig().llm,
      },
      dependencies: createTestDependencies({ createMemoryManager }),
    });

    expect(createMemoryManager).toHaveBeenCalledWith(expect.objectContaining({
      agentHome: agentHome,
      enabled: false,
      chunking: { chunkChars: 800, overlapChars: 80 },
    }));
    await app.close();
  });

  it('uses hardcoded defaults without reading config.json when no projection is supplied', async () => {
    await writeFile(join(agentHome, 'config.json'), '{ invalid json', 'utf8');
    const createMemoryManager = vi.fn(async () => null);

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({ createMemoryManager }),
    });

    expect(createMemoryManager).toHaveBeenCalledWith(expect.objectContaining({
      agentHome: agentHome,
      enabled: false,
    }));
    await app.close();
  });

  it('uses the global Runner limit unless the Turn supplies an override', async () => {
    const runnerRun = vi.fn(async (_params: RunParams): Promise<RunResult> => ({
      text: 'ok',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      toolRounds: 0,
    }));
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(undefined, {
        maxLlmCallsPerTurn: 7,
      }),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun }) as never,
      }),
    });

    await runRootTurnForTest(app, {
      sessionId: 'global-limit',
      message: 'global',
      promptMode: 'full',
    });
    await runRootTurnForTest(app, {
      sessionId: 'turn-limit',
      message: 'turn',
      promptMode: 'full',
      maxLlmCalls: 2,
    });

    expect(runnerRun.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ maxLlmCalls: 7 }));
    expect(runnerRun.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ maxLlmCalls: 2 }));
    await app.close();
  });

  it('returns a deep-frozen transport-safe Catalog with an available default', async () => {
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({ createMemoryManager: async () => null }),
    });

    const catalog = (await app.application.getModelCatalog());
    expect(catalog).toEqual({
      generation: 1,
      defaultSelection: {
        state: 'available',
        reference: { providerId: 'test', modelId: 'test-model' },
      },
      providers: [{
        providerId: 'test',
        displayName: 'test',
        models: [
          {
            modelId: 'test-model',
            displayName: 'Test Model',
            capabilities: {
              reasoning: {
                thinking: ['off'],
                efforts: ['high', 'low'],
              },
            },
          },
          { modelId: 'parent-model', displayName: 'parent-model' },
        ],
      }],
    });
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.defaultSelection)).toBe(true);
    expect(Object.isFrozen(catalog.providers)).toBe(true);
    expect(Object.isFrozen(catalog.providers[0]?.models)).toBe(true);
    expect(Object.isFrozen(catalog.providers[0]?.models[0])).toBe(true);
    expect(Object.isFrozen(catalog.providers[0]?.models[0]?.capabilities)).toBe(true);
    expect(Object.isFrozen(
      catalog.providers[0]?.models[0]?.capabilities?.reasoning,
    )).toBe(true);
    expect(Object.isFrozen(
      catalog.providers[0]?.models[0]?.capabilities?.reasoning?.thinking,
    )).toBe(true);
    expect(Object.isFrozen(
      catalog.providers[0]?.models[0]?.capabilities?.reasoning?.efforts,
    )).toBe(true);
    expect(JSON.parse(JSON.stringify(catalog))).toEqual(catalog);
    await app.close();
  });

  it('composes the real Built-in Unit with an empty Catalog without network I/O', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: {
        llm: {
          defaultModel: { providerId: 'builtin', modelId: 'staged-model' },
          builtin: { sources: [] },
        },
        agents: {
          memory: { ...DEFAULT_MEMORY_CONFIG, enabled: false },
          steeringEnabled: false,
          maxSubagentDepth: 1,
          defaults: createDefaultAgentConfig(),
          list: [],
        },
        logger: structuredClone(DEFAULT_LOGGER_CONFIG),
      },
      cliOverrides: { tools: { deny: ['task'] } },
      dependencies: { createMemoryManager: async () => null },
    });

    expect((await app.application.getModelCatalog())).toMatchObject({
      defaultSelection: {
        state: 'unavailable',
        reference: { providerId: 'builtin', modelId: 'staged-model' },
        reason: 'model_rejected',
      },
      providers: [{
        providerId: 'builtin',
        displayName: 'Built-in LLM',
        models: [],
      }],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    await app.close();
    fetchSpy.mockRestore();
  });

  it.each([
    {
      label: 'unset',
      model: undefined,
      expected: { state: 'unset' },
      expectedCategory: 'reference_invalid',
    },
    {
      label: 'provider unavailable',
      model: { providerId: 'missing', modelId: 'preferred' },
      expected: {
        state: 'unavailable',
        reference: { providerId: 'missing', modelId: 'preferred' },
        reason: 'provider_unregistered',
      },
      expectedCategory: 'provider_unregistered',
    },
    {
      label: 'model unavailable',
      model: { providerId: 'test', modelId: 'missing' },
      expected: {
        state: 'unavailable',
        reference: { providerId: 'test', modelId: 'missing' },
        reason: 'model_rejected',
      },
      expectedCategory: 'model_rejected',
    },
  ])('reports a $label configured default without startup fallback', async ({
    model,
    expected,
    expectedCategory,
  }) => {
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(model ?? null),

      dependencies: createTestDependencies({ createMemoryManager: async () => null }),
    });

    expect((await app.application.getModelCatalog()).defaultSelection).toEqual(expected);
    await expect(runRootTurnForTest(app, {
      sessionId: `default-${expectedCategory}`,
      message: 'must not fall back',
      promptMode: 'full',
    })).rejects.toMatchObject({
      info: { resolutionCategory: expectedCategory },
    });
    await app.close();
  });

  it('keeps the last published Catalog readable while closing', async () => {
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({ createMemoryManager: async () => null }),
    });

    const closing = app.close();
    expect((await app.application.getModelCatalog())).toMatchObject({
      generation: 1,
      defaultSelection: { state: 'available' },
      providers: [{ providerId: 'test' }],
    });
    await closing;
  });

  it.each([
    {
      label: 'inherited',
      selection: undefined,
      expectedIdentity: { providerId: 'test', modelId: 'parent-model' },
    },
    {
      label: 'concrete',
      selection: { providerId: 'child', modelId: 'child-model' },
      expectedIdentity: { providerId: 'child', modelId: 'child-model' },
    },
  ])('delegates a real Parent task through fresh $label Child resolution', async ({
    selection,
    expectedIdentity,
  }: {
    selection: ModelReference | undefined;
    expectedIdentity: { providerId: string; modelId: string };
  }) => {
    const identityPath = join(agentHome, 'agents', 'reviewer', 'IDENTITY.md');
    const oldRoot = join(agentHome, 'old-sandbox-root');
    const newRoot = join(agentHome, 'new-sandbox-root');
    const initialConfig = resolveSandboxConfig({ mode: 'strict', write: [oldRoot, tmpdir()] });
    const replacementConfig = resolveSandboxConfig();
    let publishReplacement!: () => void;
    let publishedRuntime: ReturnType<SandboxRuntimeState['capture']> | undefined;
    const captureRuntime = SandboxRuntimeState.prototype.capture;
    const captureSpy = vi.spyOn(SandboxRuntimeState.prototype, 'capture').mockImplementation(function (this: SandboxRuntimeState) {
      publishReplacement = () => {
        this.publish({
          config: replacementConfig,
        });
        publishedRuntime = captureRuntime.call(this);
      };
      return captureRuntime.call(this);
    });
    const evaluatorInputs: Parameters<typeof smartApproval.createToolAuthorizationEvaluator>[0][] = [];
    const createEvaluator = smartApproval.createToolAuthorizationEvaluator;
    const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator')
      .mockImplementation((input) => {
        evaluatorInputs.push(input);
        return createEvaluator(input);
      });
    const portInputs: Parameters<typeof toolAuthorization.createToolAuthorizationPort>[0][] = [];
    const createPort = toolAuthorization.createToolAuthorizationPort;
    const portSpy = vi.spyOn(toolAuthorization, 'createToolAuthorizationPort')
      .mockImplementation((input) => {
        portInputs.push(input);
        return createPort(input);
      });
    await mkdir(join(agentHome, 'agents', 'reviewer'), { recursive: true });
    await writeFile(identityPath, '---\ndescription: Startup reviewer metadata\n---\nSTARTUP_REVIEWER_BODY');
    let parentModel: ResolvedModel | undefined;
    let childModel: ResolvedModel | undefined;
    let parentApprovalCapability: RunParams['approvalCapability'];
    const approvalRequests: ApprovalRequest[] = [];
    const retainTransientSubagentTranscript = vi.fn(async () => {});
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (params.sessionId === 'main') {
        parentModel = params.resolvedModel;
        parentApprovalCapability = params.approvalCapability;
        publishReplacement();
        const taskTool = params.toolProjection.resolve('task');
        if (!taskTool || !params.signal) throw new Error('Parent task wiring is incomplete.');
        const taskResult = await taskTool.execute({
          subagent_type: 'reviewer',
          description: 'review',
          prompt: 'inspect the patch',
        }, {
          sessionId: params.sessionId,
          turnId: params.turnId,
          callId: 'task-use-1',
          executionId: 'task-execution-1',
          registerSnapshot: () => {},
          subagentDepth: 0,
          signal: params.signal,
          authorize: async () => {},
        });
        return {
          text: taskResult.content,
          content: [{ type: 'text', text: taskResult.content }],
          stopReason: 'end_turn',
          usage: { inputTokens: 5, outputTokens: 2 },
          toolRounds: 1,
        };
      }
      childModel = params.resolvedModel;
      expect(params.systemPrompt).toContain('STARTUP_REVIEWER_BODY');
      expect(params.systemPrompt).not.toContain('Startup reviewer metadata');
      expect(params.systemPrompt).not.toContain('EDITED_REVIEWER_BODY');
      expect(params.approvalCapability).toBe(parentApprovalCapability);
      if (!params.approvalCapability || !params.signal) {
        throw new Error('Child Approval capability is missing.');
      }
      const approval = await requestApprovalForTest(params.approvalCapability, {
        callId: 'child-tool-call',
        toolName: 'child_tool',
        id: randomUUID(), executionId: `execution-${'child-tool-call'}`, operations: [{ action: 'tool_call' as const, input: {} }],
        sessionId: params.sessionId,
        turnId: params.turnId,
      }, params.signal);
      expect(approval).toEqual({ code: 'approved', source: 'user' });
      return {
        text: 'child result',
        content: [{ type: 'text', text: 'child result' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 3, outputTokens: 1 },
        toolRounds: 0,
      };
    });
    const makeProvider = (id: string) => ({
      id,
      protocol: 'test',
      getModelCatalog: async () => ({ models: [{ modelId: id === 'child' ? 'child-model' : 'parent-model' }], resolveModel: (modelId: string, connection: { endpointId: string }) => ({
        ok: true as const,
        descriptor: { invocationPort: unusedInvocationPort,
          identity: { providerId: id, modelId },
          protocol: 'test',
          connection,
          facts: {
            effectiveContextLimit: 200_000,
            maximumOutputTokens: 8192,
            toolUse: true,
          },
        },
      }),  }),

      resolveConnection: () => ({ ok: true as const, connection: { endpointId: `${id}-endpoint` } }),

    });
    const events: AgentEvent[] = [];
    const approvalChannel = createApprovalTestChannel('subagent-approval', {
      approvalRequests,
      autoDecision: 'allow',
    });
    let app: RuntimeHandle | undefined;
    try {
      const configuration = testApplicationConfig(
        {
          providerId: 'test',
          modelId: 'parent-model',
        },
        {
          list: [{
            id: 'reviewer',
            description: 'reviews code',
            model: selection,
          }],
        },
      );
      app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [approvalChannel.unit],
        applicationConfig: {
          ...configuration,
          agents: { ...configuration.agents, sandbox: initialConfig },
        },
        dependencies: createTestDependencies({
          createSystemPromptBuilder: () => new SystemPromptBuilder(),
          createBuiltinProviderUnit: () => createTestProviderUnit([
            makeProvider('test'),
            makeProvider('child'),
          ]),
          createSessionManager: () => ({
            sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
            getSubagentPresentationRoute: vi.fn(),
            initialize: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
            getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
            registerPreparingSubagentSession: vi.fn(),
            clearPreparingSubagentSession: vi.fn(),
            createTransientSubagentTranscript: vi.fn(async () => {}),
            retainTransientSubagentTranscript,
            prepareSessionWorkDirectory: vi.fn(async (id: string) => {
              const directory = join(agentHome, 'work', id, 'files');
              await mkdir(directory, { recursive: true });
              return directory;
            }),
            beginSubagentPresentation: vi.fn(async () => {}),
            endSubagentPresentation: vi.fn(async () => {}),
            clearSubagentPresentation: vi.fn(),
          }) as never,
          createAgentRunner: () => ({
            run: runnerRun,
          }) as never,
          createMemoryManager: async () => null,
        }),
        onAgentEvent: (event) => events.push(event),
      });

      await writeFile(identityPath, '---\ndescription: Edited metadata\n---\nEDITED_REVIEWER_BODY');
      const result = await runRootTurnForTest(app, {
        sessionId: 'main',
        message: 'delegate',
        promptMode: 'full',
      });

      const start = events.find((event) => event.type === 'subagent_start');
      expect(start).toBeDefined();
      expect(result.text).toBe(
        `Subagent completed.\nsessionId: ${start?.sessionId}\nResult:\nchild result`,
      );
      expect(parentModel?.identity).toEqual({ providerId: 'test', modelId: 'parent-model' });
      expect(childModel?.identity).toEqual(expectedIdentity);
      expect(childModel).not.toBe(parentModel);
      expect(events.filter((event) => event.type === 'subagent_start')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'subagent_end')).toHaveLength(1);
      expect(retainTransientSubagentTranscript).toHaveBeenCalledTimes(1);
      expect(approvalRequests).toEqual([
        expect.objectContaining({
          sessionId: 'main',
          turnId: start?.turnId,
          callId: 'child-tool-call',
          toolName: 'child_tool',
        }),
      ]);
      expect(evaluatorInputs).toHaveLength(2);
      expect(evaluatorInputs.map(input => ({
        sandboxEnabled: input.sandboxEnabled,
        resourceConstraints: input.resourceConstraints,
      }))).toEqual([
        { sandboxEnabled: true, resourceConstraints: initialConfig },
        { sandboxEnabled: true, resourceConstraints: initialConfig },
      ]);
      const childFilesystemPlan = await portInputs[1]?.resolveFilesystemPlan?.();
      expect(childFilesystemPlan?.grants.some(grant => grant.root === oldRoot)).toBe(true);
      expect(childFilesystemPlan?.grants.some(grant => grant.root === newRoot)).toBe(false);
      expect(publishedRuntime).toMatchObject({ generation: 1, config: replacementConfig });

    } finally {
      captureSpy.mockRestore();
      evaluatorSpy.mockRestore();
      portSpy.mockRestore();
      await app?.close();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'authorizes Root Session files only for the Root while preserving Child workspace access',
    async () => {
      const workspace = join(agentHome, 'fixture-workspace');
      await mkdir(workspace);
      const sessions = new SessionManager(agentHome);
      const config = testApplicationConfig(undefined, {
        list: [{ id: 'reviewer', description: 'file authorization fixture' }],
      });
      let rootPath: string;
      const run = async (params: RunParams): Promise<RunResult> => {
        const { sessionId, turnId, signal, toolAuthorization } = params;
        if (!signal || !toolAuthorization) throw new Error('Missing fixture Turn authorization.');
        const authorizeWrite = async (path: string) => {
          const call = { turnId, callId: randomUUID(), executionId: randomUUID(), toolName: 'write_file' };
          await sessions.appendToolExecutionAccepted(sessionId, call);
          await toolAuthorization.authorize({
            ...call, sessionId, unitId: 'builtin-environment', input: { path, content: 'fixture' },
          }, { operations: [{ action: 'write', files: [{ operation: 'create', path }] }] }, signal);
        };

        let text = 'Child authorization checked';
        if ((params.subagentDepth ?? 0) === 0) {
          await expect(authorizeWrite(rootPath)).resolves.toBeUndefined();
          const task = params.toolProjection.resolve('task');
          if (!task) throw new Error('Missing fixture Task Tool.');
          const callId = randomUUID();
          const input = { subagent_type: 'reviewer', description: 'check authorization', prompt: 'check file access' };
          await sessions.appendMessage(sessionId, {
            turnId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'task', input }],
          });
          const result = await task.execute(input, {
            sessionId, turnId, callId, executionId: randomUUID(), subagentDepth: 0,
            signal, registerSnapshot: () => {}, authorize: async () => {},
          });
          expect(result.outcome, result.content).toBe('success');
          text = result.content;
        } else {
          await expect(authorizeWrite(rootPath)).rejects.toMatchObject({ code: 'policy_denied' });
          await expect(authorizeWrite(join(workspace, 'result.txt'))).resolves.toBeUndefined();
        }
        return {
          text, content: [{ type: 'text', text }], stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
        };
      };
      const app = await RuntimeApp.create({
        agentHome,
        applicationConfig: {
          ...config, agents: { ...config.agents, sandbox: resolveSandboxConfig({ mode: 'strict', write: [workspace] }) },
        },
        dependencies: createTestDependencies({
          createSessionManager: () => sessions,
          createAgentRunner: () => ({ run }) as never,
          getBuiltinContributionUnits: options => [createEnvironmentContribution({
            ...options, webFetchEnabled: false, execEnabled: false,
          })],
        }),
      });
      try {
        const { sessionId } = await app.application.createSession({ permissionMode: 'allow_all' });
        rootPath = join(agentHome, 'work', sessionId, 'files', 'private.txt');
        const result = await runRootTurnForTest(app, { sessionId, message: 'delegate', promptMode: 'full' });
        expect(result.text).toContain('Child authorization checked');
      } finally {
        await app.close();
      }
    },
  );

  it('captures independent Root/Child Skills and loads current instructions without retaining stale paths', async () => {
    await ensureAgentContext(agentHome);
    for (const name of ['root-skill', 'child-skill']) {
      await mkdir(join(agentHome, 'skills', name), { recursive: true });
      await writeFile(join(agentHome, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name} summary\n---\n${name} instructions`);
    }
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: testApplicationConfig().llm,
      agents: { defaults: { skills: ['root-skill'] } },
    }));
    const configuration = await loadAgentConfig({ agentHome });
    const entered = createDeferred<void>();
    const proceed = createDeferred<void>();
    let roots = 0;
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const loader = params.toolProjection.resolve('skill');
      if (!loader || !params.signal) throw new Error('Missing Skill Tool wiring.');
      const context = {
        sessionId: params.sessionId, turnId: params.turnId, callId: 'load-skill',
        executionId: 'execution', registerSnapshot: () => {},
        subagentDepth: params.subagentDepth ?? 0, signal: params.signal,
                                                  authorize: async () => {},
      };
      if ((params.subagentDepth ?? 0) === 0 && ++roots === 1) {
        expect(params.systemPrompt).toContain('- root-skill: root-skill summary');
        expect(params.systemPrompt).not.toContain('root-skill instructions');
        entered.resolve();
        await proceed.promise;
        expect((await loader.execute({ name: 'root-skill' }, context)).content).toContain('CURRENT instructions');
        expect((await loader.execute({ name: 'child-skill' }, context)).outcome).toBe('failed');
        const task = params.toolProjection.resolve('task');
        if (!task) throw new Error('Missing Task Tool.');
        expect((await task.execute({
          subagent_type: 'reviewer', description: 'review', prompt: 'Use child-skill to review.',
        }, context)).outcome).toBe('success');
      } else {
        expect(params.systemPrompt).toContain('- child-skill: child-skill summary');
        expect(params.systemPrompt).not.toContain('- root-skill:');
        expect((await loader.execute({ name: 'child-skill' }, context)).outcome).toBe('success');
        expect((await loader.execute({ name: 'root-skill' }, context)).outcome).toBe('failed');
      }
      return {
        text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome, startupContext: { installDir: agentHome, configuration, environment: {} },
      dependencies: createTestDependencies({
        acquireExtensions: async () => ({
          loadedUnits: [], discovery: { candidates: [], diagnostics: [] }, diagnostics: [],
        }),
        createSystemPromptBuilder: () => new SystemPromptBuilder(),
        createAgentRunner: () => ({ run }) as never,
      }),
    });
    try {
      const running = runRootTurnForTest(app, { sessionId: 'main', message: '/skill root-skill task', promptMode: 'full' });
      await entered.promise;
      const loaded = await app.application.settings.execute({ requestId: 'load', action: 'load', input: {} });
      const output = loaded.output;
      if (!output || typeof output !== 'object' || !('sections' in output) || !Array.isArray(output.sections)) {
        throw new Error('Missing Settings sections.');
      }
      const section: unknown = output.sections.find((value: unknown) =>
        value !== null && typeof value === 'object' && 'id' in value && value.id === 'agents:skills');
      if (!section || typeof section !== 'object' || !('revision' in section)) throw new Error('Missing Skills revision.');
      expect(await app.application.settings.execute({
        requestId: 'update', action: 'update', input: {
          sectionId: 'agents:skills', expectedRevision: section.revision, settings: { skills: ['child-skill'] },
        },
      })).toMatchObject({ ok: true });
      await writeFile(join(agentHome, 'skills', 'root-skill', 'SKILL.md'),
        '---\nname: root-skill\ndescription: root-skill summary\n---\nCURRENT instructions');
      proceed.resolve();
      await expect(running).resolves.toMatchObject({ text: 'done' });
      await runRootTurnForTest(app, { sessionId: 'main', message: 'next', promptMode: 'full' });
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      proceed.resolve();
      await app.close();
    }
  });

  it('runs a Child with a denied Skill Tool without scanning an invalid Skills root', async () => {
    await ensureAgentContext(agentHome);
    await writeFile(join(agentHome, 'skills'), 'Not a directory');
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: testApplicationConfig().llm,
      agents: { list: [{ id: 'reviewer', skills: ['review'], tools: { deny: ['skill'] } }] },
    }));
    const configuration = await loadAgentConfig({ agentHome });
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if ((params.subagentDepth ?? 0) === 0) {
        const task = params.toolProjection.resolve('task');
        if (!task || !params.signal) throw new Error('Missing Task Tool or Turn signal.');
        expect(await task.execute({
          subagent_type: 'reviewer', description: 'review', prompt: 'Review without Skills.',
        }, {
          sessionId: params.sessionId, turnId: params.turnId, callId: 'delegate',
          executionId: 'execution', registerSnapshot: () => {},
          subagentDepth: 0, signal: params.signal,
                            authorize: async () => {},
        })).toMatchObject({ outcome: 'success' });
      } else {
        if (!params.toolPolicy) throw new Error('Missing Child Tool policy.');
        expect(params.toolProjection.visibleDefinitions(params.toolPolicy).map(tool => tool.name)).not.toContain('skill');
        expect(params.systemPrompt).not.toContain('# Available Skills');
      }
      return {
        text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome, startupContext: { installDir: agentHome, configuration, environment: {} },
      dependencies: createTestDependencies({
        acquireExtensions: async () => ({
          loadedUnits: [], discovery: { candidates: [], diagnostics: [] }, diagnostics: [],
        }),
        createSystemPromptBuilder: () => new SystemPromptBuilder(),
        createAgentRunner: () => ({ run }) as never,
      }),
    });
    try {
      await runRootTurnForTest(app, { sessionId: 'main', message: 'Delegate a review', promptMode: 'full' });
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('uses latest global execution and Child Tool policies while keeping admitted Root parameters', async () => {
    await ensureAgentContext(agentHome);
    await writeFile(join(agentHome, 'agents', 'explorer', 'IDENTITY.md'), '# Invalid specialist');
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({
      llm: testApplicationConfig().llm,
      agents: {
        steeringEnabled: false, maxLlmCallsPerTurn: 7,
        maxSubagentDepth: 3,
        defaults: { tools: { deny: ['write_file'] } },
        list: [{ id: 'reviewer', tools: { deny: ['exec'] } }, { id: 'missing', enabled: false }],
      },
    }));
    const configuration = await loadAgentConfig({ agentHome });
    const entered = createDeferred<void>();
    const proceed = createDeferred<void>();
    const events: AgentEvent[] = [];
    let roots = 0;
    const result: RunResult = {
      text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
    };
    async function delegate(params: RunParams, id: string, prompt: string) {
      const task = params.toolProjection.resolve('task');
      if (!task || !params.signal) throw new Error('Task wiring is incomplete.');
      expect(params.toolPolicy.isDenied('task')).toBe(false);
      return task.execute({ subagent_type: id, description: prompt, prompt }, {
        sessionId: params.sessionId, turnId: params.turnId, callId: `task-${prompt}`,
        executionId: `execution-${prompt}`, registerSnapshot: () => {},
        subagentDepth: params.subagentDepth ?? 0, signal: params.signal,
                                                  authorize: async () => {},
      });
    }
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const policy = params.toolPolicy;
      if ((params.subagentDepth ?? 0) === 0) {
        roots++;
        const scheduler = queueMessagesForTest(app, params.sessionId, ['steering-probe']);
        const claimed = params.steeringSource?.claimReady() ?? [];
        expect(claimed).toHaveLength(roots === 2 ? 1 : 0);
        scheduler.dropPending(params.sessionId);
        if (roots === 1) {
          expect(params.maxLlmCalls).toBe(7);
          expect(params.steeringSource?.includesHostCompletions).toBe(true);
          entered.resolve();
          await proceed.promise;
          expect(params.maxLlmCalls).toBe(7);
          expect(params.steeringSource?.includesHostCompletions).toBe(true);
          expect(policy.isDenied('write_file')).toBe(true);
          expect(policy.isDenied('edit_file')).toBe(false);
          expect(params.systemPrompt).toContain('- reviewer:');
          expect(params.systemPrompt).not.toContain('- explorer:');
          expect(await delegate(params, 'reviewer', 'review')).toMatchObject({ outcome: 'success' });
          expect(await delegate(params, 'explorer', 'invalid-fallback')).toMatchObject({ outcome: 'success' });
          expect(await delegate(params, 'unknown', 'unknown-fallback')).toMatchObject({ outcome: 'success' });
          expect(await delegate(params, 'missing', 'disabled')).toMatchObject({
            outcome: 'failed', content: expect.stringContaining('disabled'),
          });
        } else {
          expect(params.maxLlmCalls).toBe(roots === 2 ? 2 : 4);
          expect(params.steeringSource?.includesHostCompletions).toBe(true);
          expect(policy.isDenied('task')).toBe(roots === 3);
          expect(policy.isDenied('write_file')).toBe(false);
          expect(policy.isDenied('edit_file')).toBe(true);
          expect(params.systemPrompt).not.toContain('- reviewer:');
        }
      } else {
        expect(params.maxLlmCalls).toBe(2);
        expect(policy.isDenied('task')).toBe(params.subagentDepth === 2);
        expect(policy.isDenied('write_file')).toBe(false);
        expect(policy.isDenied('edit_file')).toBe(true);
        expect(policy.isDenied('demo_tool')).toBe(false);
        if (params.message === 'review') {
          expect(policy.isDenied('exec')).toBe(true);
          expect(await delegate(params, 'researcher', 'recursive')).toMatchObject({ outcome: 'success' });
          expect(policy.isDenied('exec')).toBe(true);
        } else {
          expect(policy.isDenied('exec')).toBe(false);
        }
      }
      return result;
    });
    const app = await RuntimeApp.create({
      agentHome,
      startupContext: { installDir: agentHome, configuration, environment: {} },
      dependencies: createTestDependencies({
        acquireExtensions: async () => ({
          loadedUnits: [], discovery: { candidates: [], diagnostics: [] }, diagnostics: [],
        }),
        createSystemPromptBuilder: () => new SystemPromptBuilder(),
        createAgentRunner: () => ({ run }) as never,
      }),
      onAgentEvent: event => { events.push(event); },
    });
    async function update(sectionId: string, settings: unknown) {
      const loaded = await app.application.settings.execute({ requestId: 'load', action: 'load', input: {} });
      const output = loaded.output;
      if (output === null || typeof output !== 'object' || !('sections' in output) || !Array.isArray(output.sections)) {
        throw new Error('Expected Settings sections.');
      }
      const section: unknown = output.sections.find((value: unknown) =>
        value !== null && typeof value === 'object' && 'id' in value && value.id === sectionId);
      if (section === null || typeof section !== 'object' || !('revision' in section)) throw new Error('Missing revision.');
      expect(await app.application.settings.execute({
        requestId: `save-${sectionId}`, action: 'update',
        input: { sectionId, expectedRevision: section.revision, settings },
      })).toMatchObject({ ok: true });
    }
    try {
      expect(app.application.getAvailableSubagents().map(entry => entry.id))
        .toEqual(['general-purpose', 'researcher', 'reviewer']);
      const running = runRootTurnForTest(app, { sessionId: 'main', message: 'delegate', promptMode: 'full' });
      await entered.promise;
      await update('agents:execution', { steeringEnabled: true, maxSubagentDepth: 2, maxLlmCallsPerTurn: 2 });
      await update('agents:defaults', { tools: { deny: ['edit_file'] } });
      proceed.resolve();
      await expect(running).resolves.toMatchObject({ text: 'done' });
      expect(events.filter(event => event.type === 'subagent_start').map(event => event.subagentType))
        .toEqual(['reviewer', 'researcher', 'general-purpose', 'general-purpose']);
      await update('agent:reviewer', { enabled: false });
      expect(app.application.getAvailableSubagents().map(entry => entry.id))
        .toEqual(['general-purpose', 'researcher']);
      await runRootTurnForTest(app, { sessionId: 'main', message: 'next prompt', promptMode: 'full' });
      expect(roots).toBe(2);
      await update('agents:execution', { steeringEnabled: false, maxSubagentDepth: 0, maxLlmCallsPerTurn: 4 });
      await runRootTurnForTest(app, { sessionId: 'main', message: 'delegation disabled', promptMode: 'full' });
      expect(roots).toBe(3);
    } finally {
      proceed.resolve();
      await app.close();
    }
  });

  it('retains a recursive execution in the Root using real Session persistence', async () => {
    const sessions = new SessionManager(agentHome);
    const rootEntered = createDeferred<void>();
    const continueRoot = createDeferred<void>();
    const oldChannel = createTestChannel('old-observer');
    const nextChannel = createTestChannel('next-observer');
    const oldSend = vi.spyOn(oldChannel.channel, 'send');
    const nextSend = vi.spyOn(nextChannel.channel, 'send');
    let emit: ((event: AgentEvent) => void) | undefined;
    const sessionId = randomUUID();
    await sessions.materializeSession({ sessionId, createdAt: 1 });
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const depth = params.subagentDepth ?? 0;
      if (depth === 0) {
        rootEntered.resolve();
        await continueRoot.promise;
      }
      if (params.message === undefined) throw new Error('Expected a user or Child task message.');
      await sessions.appendMessage(params.sessionId, {
        turnId: params.turnId, role: 'user', messageId: randomUUID(), content: params.message,
      });
      emit?.({
        type: 'text_delta', sessionId: params.sessionId, turnId: params.turnId,
        messageId: `native-${depth}`, text: `depth-${depth}`,
      });
      if (depth < 2) {
        const callId = `task-${depth}`;
        await sessions.appendMessage(params.sessionId, {
          turnId: params.turnId, role: 'assistant', messageId: randomUUID(),
          content: [{ type: 'tool_use', id: callId, name: 'task', input: {} }],
        });
        const task = params.toolProjection.resolve('task');
        if (!task || !params.signal) throw new Error('Recursive task wiring is incomplete.');
        const result = await task.execute({
          subagent_type: 'reviewer', description: 'nested task', prompt: 'continue',
        }, {
          sessionId: params.sessionId, turnId: params.turnId, callId,
          executionId: `execution-${depth}`, registerSnapshot: () => {},
          subagentDepth: depth, signal: params.signal,
                                authorize: async () => {},
        });
        expect(result.outcome).toBe('success');
      }
      const text = `completed-${depth}`;
      await sessions.appendMessage(params.sessionId, {
        turnId: params.turnId, role: 'assistant', messageId: randomUUID(), content: text,
      });
      return {
        text, content: [{ type: 'text', text }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: depth < 2 ? 1 : 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [
        oldChannel.unit,
        createLoadedRuntimeUnit({
          registration: {
            id: 'next-observer-unit', source: 'external',
            register(api) {
              api.registerChannel({ id: nextChannel.channel.id, create: () => nextChannel.channel });
            },
          },
          required: false, initiallyEnabled: false,
        }),
      ],
      applicationConfig: testApplicationConfig(undefined, {
        maxSubagentDepth: 2, list: [{ id: 'reviewer', description: 'recursive reviewer' }],
      }),

      dependencies: createTestDependencies({
        createSessionManager: () => sessions,
        createAgentRunner: config => {
          emit = config.onEvent;
          return { run: runnerRun } as never;
        },
      }),
    });
    try {
      const running = runRootTurnForTest(app, {
        sessionId, turnId: 'retention-root-turn', message: 'delegate', promptMode: 'full',
      });
      await rootEntered.promise;
      await expect(app.composition.enableUnit('next-observer-unit')).resolves.toMatchObject({
        outcome: 'published', generation: 2,
      });
      continueRoot.resolve();
      await expect(running).resolves.toMatchObject({ text: 'completed-0' });
      const page = sessions.getHistory({ sessionId, limit: 1 });
      expect(page.scopes).toHaveLength(2);
      expect(page.scopes?.every(scope => scope.status === 'terminal' && scope.outcome === 'ok')).toBe(true);
      expect(page.items.filter(item => item.sourceSessionId).every(item => item.messageId)).toBe(true);
      expect(page.items.filter(item => item.content === 'completed-2')).toHaveLength(1);
      expect(sessions.getMessages(sessionId)).toHaveLength(3);
      const a = page.scopes?.find(scope => scope.depth === 1);
      const b = page.scopes?.find(scope => scope.depth === 2);
      expect(oldSend).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'text_delta', sessionId: b?.sessionId }),
        { rootTurnId: 'retention-root-turn', ancestorSessionIds: [a?.sessionId, sessionId] },
      );
      const descendants = new Set(page.scopes?.map(scope => scope.sessionId));
      const descendantCalls = oldSend.mock.calls.filter(([event]) =>
        'sessionId' in event && event.sessionId !== undefined && descendants.has(event.sessionId));
      expect(descendantCalls).toHaveLength(6);
      expect(descendantCalls.every(([, routing]) => routing?.rootTurnId === 'retention-root-turn')).toBe(true);
      expect(nextSend.mock.calls.filter(([event]) =>
        'sessionId' in event && event.sessionId !== undefined && descendants.has(event.sessionId))).toHaveLength(0);
      for (const scope of page.scopes ?? []) {
        await sessions.deleteTransientSubagentTranscript(scope.sessionId);
      }
      const reloaded = new SessionManager(agentHome);
      expect(reloaded.getHistory({ sessionId }).items).toEqual(page.items);
      await reloaded.close();
    } finally {
      await app.close();
    }
  });

  it.skipIf(process.platform !== 'win32' || probe().tier !== 'base-container')(
    'hands off one file across three Runtime levels using an explicitly writable workspace',
    async () => {
      const workspace = join(agentHome, 'fixture-workspace');
      const path = join(workspace, 'handoff.txt');
      await mkdir(workspace);
      await writeFile(join(workspace, 'transform.cjs'), [
        'const fs = require("node:fs");',
        'const path = "handoff.txt";',
        'fs.writeFileSync(path, fs.readFileSync(path, "utf8") + "-grandchild");',
      ].join('\n'));
      const sandbox = resolveSandboxConfig({ mode: 'strict', write: [workspace] });
      const runner = await createMxcCommandRunner(sandbox, agentHome);
      const sessions = new SessionManager(agentHome);
      const sessionId = randomUUID();
      await sessions.materializeSession({ sessionId, createdAt: 1 });
      const run = async (params: RunParams): Promise<RunResult> => {
        const depth = params.subagentDepth ?? 0;
        const { message, signal, turnId } = params;
        if (!signal) throw new Error('Expected a Runtime execution signal.');
        if (typeof message !== 'string') throw new Error('Expected a text-only fixture prompt.');
        await sessions.appendMessage(params.sessionId, { turnId, role: 'user', content: message });

        async function call(name: string, input: Record<string, unknown>): Promise<string> {
          const tool = params.toolProjection.resolve(name);
          if (!tool || !signal) throw new Error(`Missing fixture tool: ${name}`);
          const callId = randomUUID();
          if (name === 'task') {
            await sessions.appendMessage(params.sessionId, {
              turnId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name, input }],
            });
          }
          const output = await tool.execute(input, {
            sessionId: params.sessionId, turnId, callId, executionId: randomUUID(),
            subagentDepth: depth, signal, registerSnapshot: () => {}, authorize: async () => {},
          });
          expect(output.outcome, output.content).toBe('success');
          return output.content;
        }

        let text: string;
        if (depth === 2) {
          expect(message).toBe(path);
          await call('exec', { command: 'node transform.cjs', cwd: workspace });
          text = message;
        } else {
          const input = depth === 0 ? path : message;
          if (depth === 0) await call('write_file', { path: input, content: 'root' });
          else expect(await call('read_file', { path: input })).toMatch(/\n\nroot$/);
          const result = await call('task', { subagent_type: 'reviewer', description: 'pass file', prompt: input });
          const returned = result.split('\nResult:\n')[1];
          expect(returned).toBe(input);
          text = depth === 0 ? await call('read_file', { path: returned }) : returned;
        }
        await sessions.appendMessage(params.sessionId, { turnId, role: 'assistant', content: text });
        return {
          text, content: [{ type: 'text', text }], stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 1,
        };
      };
      const app = await RuntimeApp.create({
        agentHome,
        applicationConfig: testApplicationConfig(undefined, {
          maxSubagentDepth: 2, list: [{ id: 'reviewer', description: 'file handoff fixture' }],
        }),
        dependencies: createTestDependencies({
          createSessionManager: () => sessions,
          createSandboxCommandRunner: async () => runner,
          createAgentRunner: () => ({ run }) as never,
          getBuiltinContributionUnits: (options) => [createEnvironmentContribution({
            agentHome: options.agentHome, sandbox: options.sandbox,
            commandRunner: options.commandRunner,
            resolveFilesystemPlan: options.resolveFilesystemPlan,
            webFetchEnabled: false, execEnabled: true,
          })],
        }),
      });
      try {
        const result = await runRootTurnForTest(app, { sessionId, message: 'delegate', promptMode: 'full' });
        expect(result.text).toMatch(/\n\nroot-grandchild$/);
      } finally {
        await app.close();
      }
    },
  );

  it('uses the captured default for an old Root and the published default for a new Root', async () => {
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const observed = new Map<string, string>();
    const llm = {
      builtin: { sources: [{
        id: 'relay',
        baseURL: 'https://example.test',
        models: [
          { modelId: 'first', protocol: 'openai-responses' as const },
          { modelId: 'second', protocol: 'openai-responses' as const },
        ],
      }] },
      defaultModel: { providerId: 'builtin', modelId: 'relay:first' },
    };
    const start = vi.spyOn(RuntimeCompositionManager.prototype, 'start');
    let app: RuntimeHandle | undefined;
    try {
      app = await RuntimeApp.create({
        agentHome,
        applicationConfig: { ...testApplicationConfig(), llm },

        dependencies: createTestDependencies({
          createBuiltinProviderUnit: createBuiltinLlmProviderUnit,
          createSessionManager: () => ({
            sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
            getSubagentPresentationRoute: vi.fn(),
            initialize: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
            getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
            prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
          }) as never,
          createAgentRunner: () => ({
            async run(params: RunParams): Promise<RunResult> {
              if (params.sessionId === 'old-root') {
                entered.resolve();
                await release.promise;
              }
              observed.set(params.sessionId, params.resolvedModel.identity.modelId);
              return {
                text: 'done',
                content: [{ type: 'text', text: 'done' }],
                stopReason: 'end_turn',
                usage: { inputTokens: 1, outputTokens: 1 },
                toolRounds: 0,
              };
            },
          }) as never,
        }),
      });
      const manager = start.mock.contexts[0];
      if (!(manager instanceof RuntimeCompositionManager)) {
        throw new Error('Runtime composition manager was not created.');
      }
      const old = runRootTurnForTest(app, {
        sessionId: 'old-root', message: 'hold', promptMode: 'full',
      });
      await entered.promise;
      await expect(manager.applyLlmConfiguration({
        ...llm, defaultModel: { providerId: 'builtin', modelId: 'relay:second' },
      })).resolves.toMatchObject({ outcome: 'published', generation: 2 });
      expect((await app.application.getModelCatalog()).defaultSelection).toEqual({
        state: 'available', reference: { providerId: 'builtin', modelId: 'relay:second' },
      });
      await runRootTurnForTest(app, {
        sessionId: 'new-root', message: 'new default', promptMode: 'full',
      });
      release.resolve();
      await old;
      expect(observed.get('old-root')).toBe('relay:first');
      expect(observed.get('new-root')).toBe('relay:second');
    } finally {
      release.resolve();
      await app?.close();
      start.mockRestore();
    }
  });

  it('publishes tool_ctl and distinguishes automatic evaluation from a delivered human approval', async () => {
    const sessions = new SessionManager(agentHome);
    const evaluating = createDeferred<void>();
    const finishEvaluation = createDeferred<void>();
    const admitSecondList = createDeferred<void>();
    const approvalRequests: ApprovalRequest[] = [];
    const channel = createApprovalTestChannel('tool-control-approval', { approvalRequests, autoDecision: null });
    const createEvaluator = smartApproval.createToolAuthorizationEvaluator;
    const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator').mockImplementation(options => {
      const evaluator = createEvaluator(options);
      return {
        ...evaluator,
        async evaluate(...args) {
          evaluating.resolve();
          await finishEvaluation.promise;
          return evaluator.evaluate(...args);
        },
      };
    });
    let lists = 0;
    const workUnit: RuntimeContributionUnit = {
      id: 'builtin-test-tool-control-observation',
      source: 'builtin',
      register(api) {
        api.registerTool({
          name: 'requires_approval',
          description: 'Waits for a human decision',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute(input, ctx) {
            await ctx.authorize({ operations: [{ action: 'tool_call', input }] });
            return { outcome: 'success', content: 'approved work' };
          },
        });
        api.registerHook({
          id: 'observe-approval',
          hookName: 'before_tool_call',
          async handler({ toolName }) {
            if (toolName === 'tool_ctl') {
              await (++lists === 1 ? evaluating.promise : admitSecondList.promise);
            }
            return { action: 'allow' };
          },
        });
      },
    };
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [channel.unit],
      applicationConfig: testApplicationConfig(),
      dependencies: createTestDependencies({
        createSessionManager: () => sessions,
        getBuiltinContributionUnits: () => [workUnit],
        createAgentRunner: config => {
          const runner = new AgentRunner(config);
          return {
            run(params: RunParams) {
              let round = 0;
              return runner.run({
                ...params,
                resolvedModel: {
                  ...params.resolvedModel,
                  invocationPort: {
                    async *chatStream() {
                      yield { type: 'message_start' };
                      if (++round === 1) {
                        for (const [callId, name, input] of [
                          ['work', 'requires_approval', {}],
                          ['automatic', 'tool_ctl', { op: 'list' }],
                          ['human', 'tool_ctl', { op: 'list' }],
                        ] as const) {
                          yield { type: 'tool_call', call: { callId, name, input: {
                            state: 'ready', value: { input },
                          } } };
                        }
                        yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
                        return;
                      }
                      yield { type: 'text_delta', text: 'done' };
                      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
                    },
                    async chat() { throw new Error('not used'); },
                  },
                },
              });
            },
          } as never;
        },
      }),
    });
    const { sessionId } = await app.application.createSession();
    const running = channel.dispatch({ sessionId, message: 'start work', clientId: 'client-1' });
    try {
      expect(app.application.getToolNames()).toContain('tool_ctl');
      const terminalContent = (callId: string) => {
        const lifecycle = sessions.getAsyncToolRecords(sessionId);
        const accepted = lifecycle.filter(entry => entry.type === 'tool_execution_accepted')
          .find(entry => entry.callId === callId);
        const terminal = lifecycle.filter(entry => entry.type === 'tool_execution_terminal')
          .find(entry => entry.executionId === accepted?.executionId);
        return terminal ? JSON.parse(terminal.content) as unknown : undefined;
      };
      await vi.waitFor(() => expect(terminalContent('automatic')).toEqual({
        executions: [{ executionId: expect.any(String), toolName: 'requires_approval', status: 'active' }],
      }));
      expect(approvalRequests).toHaveLength(0);
      finishEvaluation.resolve();
      await vi.waitFor(() => expect(approvalRequests).toHaveLength(1));
      admitSecondList.resolve();
      const [approval] = approvalRequests;
      await vi.waitFor(() => expect(terminalContent('human')).toEqual({
        executions: [{ executionId: approval.executionId, toolName: 'requires_approval', status: 'waiting_approval' }],
      }));
      channel.respond({ id: approval.id, kind: 'approval', outcome: 'submitted', decision: 'allow' });
      await running;
      expect(sessions.getAsyncToolRecords(sessionId)).toContainEqual(expect.objectContaining({
        type: 'tool_execution_terminal', executionId: approval.executionId, outcome: 'success',
      }));
    } finally {
      evaluating.resolve();
      finishEvaluation.resolve();
      admitSecondList.resolve();
      await app.close();
      await running;
      evaluatorSpy.mockRestore();
    }
  });

  it.each([
    { scenario: 'no default model', defaultModel: null },
    { scenario: 'a different default model', defaultModel: { providerId: 'test', modelId: 'test-model' } },
  ])('continues a chain of yielded Tools through idle Host Turns with $scenario', async ({ defaultModel }) => {
    const selectedModel = { providerId: 'test', modelId: 'parent-model' };
    const firstWork = createDeferred<ToolExecutionOutput>();
    const secondWork = createDeferred<ToolExecutionOutput>();
    const finishFirstTerminalWrite = createDeferred<void>();
    const firstContinuation = createDeferred<void>();
    const secondContinuation = createDeferred<void>();
    const requests: Parameters<ResolvedModel['invocationPort']['chatStream']>[0][] = [];
    const events: RuntimeEvent[] = [];
    const agentEvents: AgentEvent[] = [];
    const sessions = new SessionManager(agentHome);
    const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator');
    const hostTurns: Array<{ requestId: string | undefined; turnId: string; model: ResolvedModel['identity'] }> = [];
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(defaultModel),
      onEvent: event => events.push(event),
      onAgentEvent: event => { agentEvents.push(event); },
      dependencies: createTestDependencies({
        createSessionManager: () => sessions,
        getBuiltinContributionUnits: () => [builtinUnit({
          name: 'demo', description: 'Yieldable demo',
          inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
          capabilities: { yield: true },
          execute: input => {
            if (input.count === 1) return firstWork.promise;
            if (input.count === 2) return secondWork.promise;
            throw new Error('Unexpected Tool input.');
          },
        })],
        createAgentRunner: config => {
          const realRunner = new AgentRunner(config);
          return {
            async run(params: RunParams): Promise<RunResult> {
              if (params.turnId === 'initial-turn') {
                expect(params.inputTokenLimit).toBe(50_000);
              }
              if (params.hostCompletion) {
                expect(params).not.toHaveProperty('inputTokenLimit');
                hostTurns.push({
                  requestId: params.requestId, turnId: params.turnId, model: params.resolvedModel.identity,
                });
                const hostEvaluator = evaluatorSpy.mock.calls.at(-1)?.[0];
                expect(hostEvaluator?.getUserAuthorization()).toBeUndefined();
              }
              let calls = 0;
              const result = await realRunner.run({
                ...params,
                resolvedModel: {
                  ...params.resolvedModel,
                  invocationPort: {
                    async *chatStream(request) {
                      calls++;
                      if (params.hostCompletion) requests.push(request);
                      yield { type: 'message_start' };
                      if (calls === 1 && (!params.hostCompletion
                        || params.hostCompletion.content === 'first result')) {
                        const count = params.hostCompletion ? 2 : 1;
                        yield {
                          type: 'tool_call',
                          call: {
                            callId: `call-${count}`, name: 'demo',
                            input: { state: 'ready', value: { input: { count }, control: { yieldAfterMs: 0 } } },
                          },
                        };
                        yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
                        return;
                      }
                      yield { type: 'text_delta', text: 'continued' };
                      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
                    },
                    async chat() { throw new Error('not used'); },
                  },
                },
              });
              if (params.hostCompletion?.content === 'first result') firstContinuation.resolve();
              if (params.hostCompletion?.content === 'second result') secondContinuation.resolve();
              return result;
            },
          } as never;
        },
      }),
    });
    try {
      const { sessionId } = await app.application.createSession();
      await runRootTurnForTest(app, {
        sessionId, turnId: 'initial-turn', message: 'start', promptMode: 'full',
        modelReference: selectedModel, inputTokenLimit: 50_000,
      });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning(sessionId)).toBe(false));
      const firstParent = sessions.getMessages(sessionId).at(-1)?.id;
      const appendTerminal = sessions.appendToolExecutionTerminal.bind(sessions);
      const terminalWrite = vi.spyOn(sessions, 'appendToolExecutionTerminal').mockImplementationOnce(async (...args) => {
        await finishFirstTerminalWrite.promise;
        return appendTerminal(...args);
      });
      firstWork.resolve({ outcome: 'success', content: 'first result' });
      await vi.waitFor(() => expect(terminalWrite).toHaveBeenCalledOnce());
      expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false);
      await expect(app.application.deleteSession(sessionId)).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      finishFirstTerminalWrite.resolve();
      await vi.waitFor(() => expect(hostTurns).toHaveLength(1));
      await firstContinuation.promise;
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false));
      const secondParent = sessions.getMessages(sessionId).at(-1)?.id;
      secondWork.resolve({ outcome: 'success', content: 'second result' });
      await vi.waitFor(() => expect(hostTurns).toHaveLength(2));
      await secondContinuation.promise;
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false));
      expect(sessions.getMessages(sessionId).filter(record => record.message.role === 'user'))
        .toHaveLength(1);
      const lifecycle = sessions.getAsyncToolRecords(sessionId);
      const accepted = lifecycle.filter(record => record.type === 'tool_execution_accepted');
      const completions = lifecycle.filter(record => record.type === 'host_task_completion');
      expect(accepted).toHaveLength(2);
      expect(completions).toEqual([
        expect.objectContaining({
          turnId: 'initial-turn', parentId: firstParent,
          completion: expect.objectContaining({ executionId: accepted[0]?.executionId, content: 'first result' }),
        }),
        expect.objectContaining({
          turnId: hostTurns[0]?.turnId, parentId: secondParent,
          completion: expect.objectContaining({ executionId: accepted[1]?.executionId, content: 'second result' }),
        }),
      ]);
      expect(requests[0]?.messages).toContainEqual(expect.objectContaining({
        origin: 'host', content: expect.stringContaining('first result'),
      }));
      expect(requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
        origin: 'host', content: expect.stringContaining('second result'),
      }));
      expect(hostTurns.map(turn => turn.model)).toEqual([selectedModel, selectedModel]);
      expect(agentEvents.filter(event => event.type === 'background_executions')).toEqual([
        expect.objectContaining({ sessionId, turnId: 'initial-turn', count: 1 }),
        expect.objectContaining({ sessionId, turnId: hostTurns[0]?.turnId, count: 1 }),
      ]);
      expect(JSON.stringify({ messages: sessions.getMessages(sessionId), lifecycle, requests }))
        .not.toContain('background_executions');
      expect(events.filter(event => event.type === 'request_end'
        && hostTurns.some(turn => turn.requestId === event.requestId))).toHaveLength(0);
      await app.application.deleteSession(sessionId);
      expect(sessions.getPersistedSession(sessionId)).toBeUndefined();
    } finally {
      finishFirstTerminalWrite.resolve();
      firstWork.resolve({ outcome: 'success', content: 'cleanup' });
      secondWork.resolve({ outcome: 'success', content: 'cleanup' });
      await app.close();
      evaluatorSpy.mockRestore();
    }
  });

  it.each(['model', 'tool', 'blocked', 'call-limit'] as const)('delivers a completion at the %s boundary with steering disabled', async (boundary) => {
    const work = createDeferred<ToolExecutionOutput>();
    const blockingWork = createDeferred<ToolExecutionOutput>();
    const activeStarted = createDeferred<void>();
    const queuedFinished = createDeferred<void>();
    const resumeModel = createDeferred<void>();
    const sessions = new SessionManager(agentHome);
    const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator');
    const requests: Parameters<ResolvedModel['invocationPort']['chatStream']>[0][] = [];
    const queuedRequests: Parameters<ResolvedModel['invocationPort']['chatStream']>[0][] = [];
    const hostRequests: Parameters<ResolvedModel['invocationPort']['chatStream']>[0][] = [];
    const events: RuntimeEvent[] = [];
    const channel = createTestChannel('host-fifo');
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [channel.unit],
      applicationConfig: testApplicationConfig(undefined, { steeringEnabled: false }),
      onEvent: event => events.push(event),
      dependencies: createTestDependencies({
        createSessionManager: () => sessions,
        getBuiltinContributionUnits: () => [
          builtinUnit({
            name: 'demo', description: 'Yieldable demo',
            inputSchema: { type: 'object', properties: {} },
            capabilities: { yield: true },
            execute: () => work.promise,
          }),
          builtinUnit({
            name: 'blocking', description: 'Ordinary Tool',
            inputSchema: { type: 'object', properties: {} },
            execute: () => { activeStarted.resolve(); return blockingWork.promise; },
          }),
        ],
        createAgentRunner: config => {
          const realRunner = new AgentRunner(config);
          return {
            async run(params: RunParams): Promise<RunResult> {
              const evaluator = evaluatorSpy.mock.calls.at(-1)?.[0];
              const authority = evaluator?.getUserAuthorization();
              let calls = 0;
              const result = await realRunner.run({
                ...params,
                resolvedModel: {
                  ...params.resolvedModel,
                  invocationPort: {
                    async *chatStream(request) {
                      calls++;
                      yield { type: 'message_start' };
                      if (params.message === 'start' && calls === 1) {
                        yield {
                          type: 'tool_call',
                          call: {
                            callId: 'old-call', name: 'demo',
                            input: { state: 'ready', value: { input: {}, control: { yieldAfterMs: 0 } } },
                          },
                        };
                        yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
                        return;
                      }
                      if (params.message === 'active') {
                        requests.push(request);
                        if (calls === 1) {
                          if (boundary === 'tool') {
                            yield {
                              type: 'tool_call',
                              call: { callId: 'blocking-call', name: 'blocking', input: { state: 'ready', value: { input: {} } } },
                            };
                            yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
                            return;
                          }
                          activeStarted.resolve();
                          await resumeModel.promise;
                        } else {
                          expect(evaluator?.getUserAuthorization()).toBe(authority);
                        }
                      }
                      if (params.message === 'queued user') queuedRequests.push(request);
                      if (params.hostCompletion) hostRequests.push(request);
                      yield { type: 'text_delta', text: 'done' };
                      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
                    },
                    async chat() { throw new Error('not used'); },
                  },
                },
              });
              if (params.message === 'queued user') queuedFinished.resolve();
              return result;
            },
          } as never;
        },
      }),
    });
    let active: Promise<RunTurnResult> | undefined;
    try {
      const { sessionId } = await app.application.createSession();
      await runRootTurnForTest(app, { sessionId, turnId: 'old-turn', message: 'start', promptMode: 'full' });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning(sessionId)).toBe(false));
      active = runRootTurnForTest(app, {
        sessionId, turnId: 'active-turn', message: 'active', promptMode: 'full',
        ...(boundary === 'call-limit' ? { maxLlmCalls: 1 } : {}),
      });
      await activeStarted.promise;
      if (boundary === 'blocked') {
        await channel.dispatch({ sessionId, message: 'queued user', clientId: 'queued-client' });
        expect(messageSchedulerForTest(app).pendingCount(sessionId)).toBe(1);
      }
      work.resolve({ outcome: 'success', content: 'finished during model' });
      if (boundary !== 'tool') {
        await vi.waitFor(() => expect(messageSchedulerForTest(app).pendingCount(sessionId))
          .toBe(boundary === 'blocked' ? 2 : 1));
        expect(requests).toHaveLength(1);
        resumeModel.resolve();
      } else {
        await vi.waitFor(() => expect(requests).toHaveLength(2));
        expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
          origin: 'host', content: expect.stringContaining('finished during model'),
        }));
        blockingWork.resolve({ outcome: 'success', content: 'blocking complete' });
      }
      await active;
      if (boundary === 'blocked') await queuedFinished.promise;
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false));
      expect(requests).toHaveLength(boundary === 'model' ? 2 : boundary === 'tool' ? 3 : 1);
      if (boundary === 'blocked') expect(queuedRequests).toHaveLength(2);
      expect(hostRequests).toHaveLength(boundary === 'call-limit' ? 1 : 0);
      const receivingRequest = boundary === 'blocked' ? queuedRequests[1]
        : boundary === 'call-limit' ? hostRequests[0] : requests[1];
      expect(receivingRequest?.messages).toContainEqual(expect.objectContaining({
        origin: 'host', content: expect.stringContaining('finished during model'),
      }));
      expect(sessions.getAsyncToolRecords(sessionId).filter(record =>
        record.type === 'host_task_completion' && record.completion.content === 'finished during model',
      )).toEqual([expect.objectContaining({ turnId: 'old-turn' })]);
      expect(events.filter(event => event.type === 'turn_start' && event.sessionId === sessionId))
        .toHaveLength(boundary === 'blocked' || boundary === 'call-limit' ? 3 : 2);
      expect(sessions.getMessages(sessionId).filter(record => record.message.role === 'user'))
        .toHaveLength(boundary === 'blocked' ? 3 : 2);
    } finally {
      work.resolve({ outcome: 'success', content: 'cleanup' });
      blockingWork.resolve({ outcome: 'success', content: 'cleanup' });
      resumeModel.resolve();
      if (active) await Promise.allSettled([active]);
      await app.close();
      evaluatorSpy.mockRestore();
    }
  });

  it('uses actual steering as Host Turn authority without inheriting an approval route', async () => {
    const work = createDeferred<ToolExecutionOutput>();
    const hostStarted = createDeferred<void>();
    const continued = createDeferred<void>();
    const originRequests: ApprovalRequest[] = [];
    const candidateRequests: ApprovalRequest[] = [];
    const origin = createApprovalTestChannel('host-origin', { approvalRequests: originRequests, autoDecision: null });
    const candidate = createApprovalTestChannel('host-candidate', { approvalRequests: candidateRequests, autoDecision: null });
    const evaluatorSpy = vi.spyOn(smartApproval, 'createToolAuthorizationEvaluator');
    let registry!: SessionExecutions;
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [origin.unit, candidate.unit],
      applicationConfig: testApplicationConfig(undefined, { steeringEnabled: true }),
      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
          prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
          appendToolExecutionAccepted: vi.fn(async () => {}),
          appendToolExecutionTerminal: vi.fn(async () => {}),
        }) as never,
        createAgentRunner: config => {
          if (!config.sessionExecutions) throw new Error('Missing execution registry.');
          registry = config.sessionExecutions;
          return {
            async run(params: RunParams): Promise<RunResult> {
              if (!params.signal || !params.retainExecutionGeneration) throw new Error('Missing Root context.');
              if (params.hostCompletion) {
                const evaluatorOptions = evaluatorSpy.mock.calls.at(-1)?.[0];
                const evaluator = evaluatorSpy.mock.results.at(-1)?.value;
                if (!evaluatorOptions || !evaluator || !params.steeringSource) {
                  throw new Error('Missing Host authorization context.');
                }
                expect(evaluatorOptions.getUserAuthorization()).toBeUndefined();
                const assessment = await evaluator.evaluate({
                  sessionId: params.sessionId, turnId: params.turnId, callId: 'approval-call',
                  executionId: 'approval-execution', toolName: 'demo_tool', unitId: 'demo',
                  input: {}, operations: [{ action: 'tool_call', input: {} }],
                }, params.signal);
                expect(assessment.isCurrent()).toBe(true);
                hostStarted.resolve();
                await params.steeringSource.waitUntilPotentiallyReady(params.signal);
                const claimed = params.steeringSource.claimReady();
                expect(claimed).toEqual([expect.objectContaining({ role: 'user', content: 'new instruction' })]);
                expect(evaluatorOptions.getUserAuthorization()).toEqual({ request: 'new instruction', steering: [] });
                expect(assessment.isCurrent()).toBe(false);
                const decision = await requestApprovalForTest(params.approvalCapability, {
                  id: randomUUID(), callId: 'approval-call', executionId: 'approval-execution',
                  toolName: 'demo_tool', operations: [{ action: 'tool_call', input: {} }],
                  sessionId: params.sessionId, turnId: params.turnId,
                }, params.signal);
                expect(decision).toEqual({ code: 'approved', source: 'user' });
                continued.resolve();
              } else {
                const framework = new DefaultAsyncToolExecutionFramework({
                  sessionManager: config.sessionManager, sessionExecutions: registry,
                  reportDetachedFailure: vi.fn(),
                  originModelReference: params.resolvedModel.identity,
                  createExecutionId: () => 'host-authority-execution',
                });
                await framework.submit({
                  callId: 'call', toolName: 'demo', unitId: 'demo', input: {}, yieldAfterMs: 0,
                  execute: () => work.promise,
                }, {
                  sessionId: params.sessionId, turnId: params.turnId, subagentDepth: 0,
                  signal: params.signal, retainGeneration: params.retainExecutionGeneration,
                });
                await framework.waitForNextEvent(new AbortController().signal);
                framework.releaseTurn();
              }
              return {
                text: '', content: [], stopReason: 'end_turn',
                usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0,
              };
            },
          } as never;
        },
      }),
    });
    try {
      await origin.dispatch({ sessionId: 'main', message: 'initial request', clientId: 'initial-client' });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning('main')).toBe(false));
      work.resolve({ outcome: 'success', content: 'background result' });
      await hostStarted.promise;
      await origin.dispatch({ sessionId: 'main', message: 'new instruction', clientId: 'steering-client' });
      await vi.waitFor(() => expect(candidateRequests).toHaveLength(1));
      expect(originRequests).toHaveLength(1);
      expect(candidateRequests[0]).toMatchObject({
        originChannelId: undefined, originClientId: undefined,
      });
      candidate.respond({
        id: candidateRequests[0]!.id, kind: 'approval', outcome: 'submitted', decision: 'allow',
      });
      await continued.promise;
    } finally {
      work.resolve({ outcome: 'success', content: 'cleanup' });
      app.application.abortTurn('main');
      await app.close();
      evaluatorSpy.mockRestore();
    }
  });

  it.each([
    { scenario: 'startup fails', outcome: 'failed', restart: false },
    { scenario: 'preparation is aborted', outcome: 'aborted', restart: false },
    { scenario: 'startup fails before a Runtime restart', outcome: 'failed', restart: true },
  ] as const)('recovers a Host completion on the next Turn after continuation $scenario', async ({ outcome, restart }) => {
    const work = createDeferred<ToolExecutionOutput>();
    const execute = vi.fn(() => work.promise);
    const resolutionStarted = vi.fn();
    const releaseResolution = createDeferred<void>();
    const continuationRun = vi.fn(() => { throw new Error('continuation startup failed'); });
    let sessions = new SessionManager(agentHome);
    const events: RuntimeEvent[] = [];
    const recoveryRequests: Parameters<ResolvedModel['invocationPort']['chatStream']>[0][] = [];
    let registry!: SessionExecutions;
    const createApp = (sessionManager: SessionManager) => RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),
      onEvent: event => events.push(event),
      dependencies: createTestDependencies({
        createSessionManager: () => sessionManager,
        getBuiltinContributionUnits: () => [builtinUnit({
          name: 'demo', description: 'Yieldable demo',
          inputSchema: { type: 'object', properties: {} },
          capabilities: { yield: true },
          execute,
        })],
        createAgentRunner: config => {
          if (!config.sessionExecutions) throw new Error('Missing execution registry.');
          registry = config.sessionExecutions;
          const realRunner = new AgentRunner(config);
          return {
            async run(params: RunParams): Promise<RunResult> {
              if (params.hostCompletion) return continuationRun();
              let calls = 0;
              return realRunner.run({
                ...params,
                resolvedModel: {
                  ...params.resolvedModel,
                  invocationPort: {
                    async *chatStream(request) {
                      calls++;
                      if (params.message === 'recover') recoveryRequests.push(request);
                      yield { type: 'message_start' };
                      if (params.message === 'start' && calls === 1) {
                        yield {
                          type: 'tool_call',
                          call: {
                            callId: 'call', name: 'demo',
                            input: { state: 'ready', value: { input: {}, control: { yieldAfterMs: 0 } } },
                          },
                        };
                        yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
                        return;
                      }
                      yield { type: 'text_delta', text: 'done' };
                      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
                    },
                    async chat() { throw new Error('not used'); },
                  },
                },
              });
            },
          } as never;
        },
      }),
    });
    let app = await createApp(sessions);
    let restoreResolver: (() => void) | undefined;
    try {
      const { sessionId } = await app.application.createSession();
      await runRootTurnForTest(app, { sessionId, turnId: 'original', message: 'start', promptMode: 'full' });
      const accepted = sessions.getAsyncToolRecords(sessionId).find(record => record.type === 'tool_execution_accepted');
      if (!accepted) throw new Error('Missing accepted execution.');
      if (outcome === 'aborted') {
        const resolve = ModelResolver.prototype.resolve;
        const spy = vi.spyOn(ModelResolver.prototype, 'resolve').mockImplementationOnce(async function (
          this: ModelResolver, input, signal,
        ) {
          resolutionStarted();
          await releaseResolution.promise;
          return resolve.call(this, input, signal);
        });
        restoreResolver = () => spy.mockRestore();
      }
      work.resolve({ outcome: 'success', content: 'recoverable' });
      if (outcome === 'aborted') {
        await vi.waitFor(() => expect(resolutionStarted).toHaveBeenCalledOnce());
        expect(app.application.abortTurn(sessionId)).toEqual({ aborted: true, dropped: 0 });
        releaseResolution.resolve();
      }
      await vi.waitFor(() => expect(registry.has(sessionId, accepted.executionId)).toBe(false));
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false));
      expect(events.filter(event => event.type === 'turn_start')).toHaveLength(2);
      const continuationEnd = events.find(event => event.type === 'turn_end' && event.turnId !== 'original');
      if (continuationEnd?.type !== 'turn_end') throw new Error('Missing Host continuation outcome.');
      expect(continuationEnd).toMatchObject({ sessionId, outcome });
      expect(continuationEnd).not.toHaveProperty('originMessageId');
      expect(continuationRun).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0);
      expect(registry.isCompletionSuppressed(sessionId, accepted.executionId)).toBe(false);
      const beforeRecovery = sessions.getAsyncToolRecords(sessionId);
      const terminal = beforeRecovery.find(record => record.type === 'tool_execution_terminal');
      expect(terminal).toMatchObject({
        type: 'tool_execution_terminal', executionId: accepted.executionId, outcome: 'success',
      });
      expect(beforeRecovery.filter(record => record.type === 'host_task_completion')).toEqual([]);
      expect(beforeRecovery.filter(record => record.type === 'turn_aborted')).toEqual(outcome === 'aborted' ? [
        expect.objectContaining({ turnId: continuationEnd.turnId }),
      ] : []);
      if (restart) {
        expect(await app.close()).toMatchObject({ outcome: 'completed' });
        const restartEventOffset = events.length;
        sessions = new SessionManager(agentHome);
        app = await createApp(sessions);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(events.slice(restartEventOffset).filter(event => event.type === 'turn_start')).toEqual([]);
        expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false);
        expect(sessions.getAsyncToolRecords(sessionId)).toEqual(beforeRecovery);
      }
      const recoveryEventOffset = events.length;
      await runRootTurnForTest(app, { sessionId, turnId: 'recovery', message: 'recover', promptMode: 'full' });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy(sessionId)).toBe(false));
      expect(events.slice(recoveryEventOffset).filter(event => event.type === 'turn_start')).toEqual([
        expect.objectContaining({ sessionId, turnId: 'recovery' }),
      ]);
      const afterRecovery = sessions.getAsyncToolRecords(sessionId);
      expect(afterRecovery.filter(record => record.type === 'tool_execution_terminal')).toEqual([terminal]);
      expect(afterRecovery.filter(record => record.type === 'host_task_completion')).toEqual([
        expect.objectContaining({
          type: 'host_task_completion', turnId: 'original',
          completion: expect.objectContaining({ executionId: accepted.executionId, content: 'recoverable' }),
        }),
      ]);
      expect(recoveryRequests[0]?.messages).toContainEqual(expect.objectContaining({
        origin: 'host', content: expect.stringContaining('recoverable'),
      }));
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      work.resolve({ outcome: 'success', content: 'cleanup' });
      releaseResolution.resolve();
      restoreResolver?.();
      await app.close();
    }
  });

  it('presents live executions across failed and aborted Turns while preserving queued completions', async () => {
    const first = createDeferred<ToolExecutionOutput>();
    const second = createDeferred<ToolExecutionOutput>();
    const activeStarted = createDeferred<void>();
    const continued = createDeferred<string>();
    const agentEvents: AgentEvent[] = [];
    const channel = createTestChannel('background-presentation');
    const channelSend = vi.spyOn(channel.channel, 'send');
    let registry!: SessionExecutions;
    let secondSignal!: AbortSignal;
    const app = await RuntimeApp.create({
      agentHome,
      applicationConfig: testApplicationConfig(),
      loadedUnits: [channel.unit],
      onAgentEvent: event => { agentEvents.push(event); },
      dependencies: createTestDependencies({
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
          prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
          appendToolExecutionAccepted: vi.fn(async () => {}),
          appendToolExecutionTerminal: vi.fn(async () => {}),
        }) as never,
        createAgentRunner: config => {
          if (!config.sessionExecutions) throw new Error('Missing execution registry.');
          registry = config.sessionExecutions;
          return {
            async run(params: RunParams): Promise<RunResult> {
              if (!params.signal || !params.retainExecutionGeneration) throw new Error('Missing Root context.');
              if (params.message === 'start') {
                let id = 0;
                const framework = new DefaultAsyncToolExecutionFramework({
                  sessionManager: config.sessionManager, sessionExecutions: registry,
                  reportDetachedFailure: vi.fn(),
                  originModelReference: params.resolvedModel.identity,
                  createExecutionId: () => `abort-queue-${++id}`,
                });
                for (const [index, work] of [first, second].entries()) {
                  await framework.submit({
                    callId: `call-${index}`, toolName: 'demo', unitId: 'demo', input: {}, yieldAfterMs: 0,
                    execute: (_input, context) => {
                      if (index === 1) secondSignal = context.signal;
                      return work.promise;
                    },
                  }, {
                    sessionId: params.sessionId, turnId: params.turnId, subagentDepth: 0,
                    signal: params.signal, retainGeneration: params.retainExecutionGeneration,
                  });
                }
                await framework.waitForNextEvent(new AbortController().signal);
                await framework.waitForNextEvent(new AbortController().signal);
                framework.releaseTurn();
              } else if (params.message === 'fail') {
                throw new Error('Runner startup failed');
              } else if (params.hostCompletion) {
                continued.resolve(params.hostCompletion.executionId);
              } else {
                activeStarted.resolve();
                await new Promise<void>(resolve => params.signal!.addEventListener('abort', () => resolve(), { once: true }));
              }
              return {
                text: '', content: [], stopReason: params.signal.aborted ? 'aborted' : 'end_turn',
                usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0,
              };
            },
          } as never;
        },
      }),
    });
    let active: Promise<RunTurnResult> | undefined;
    try {
      await runRootTurnForTest(app, {
        sessionId: 'main', turnId: 'start', message: 'start', promptMode: 'full',
      });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning('main')).toBe(false));
      await expect(runRootTurnForTest(app, {
        sessionId: 'main', turnId: 'failed', message: 'fail', promptMode: 'full',
      })).rejects.toThrow('Runner startup failed');
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning('main')).toBe(false));
      active = runRootTurnForTest(app, {
        sessionId: 'main', turnId: 'aborted', message: 'active', promptMode: 'full',
      });
      await activeStarted.promise;
      first.resolve({ outcome: 'success', content: 'drop' });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).pendingCount('main')).toBe(1));
      expect(app.application.abortTurn('main')).toEqual({ aborted: true, dropped: 1 });
      expect(registry.isCompletionSuppressed('main', 'abort-queue-1')).toBe(true);
      expect(secondSignal.aborted).toBe(false);
      await active;
      expect(agentEvents.filter(event => event.type === 'background_executions')).toEqual([
        expect.objectContaining({ sessionId: 'main', turnId: 'start', count: 2 }),
        expect.objectContaining({ sessionId: 'main', turnId: 'failed', count: 2 }),
        expect.objectContaining({ sessionId: 'main', turnId: 'aborted', count: 1 }),
      ]);
      expect(channelSend.mock.calls.map(([event]) => event)
        .filter(event => event.type === 'background_executions'))
        .toEqual(agentEvents.filter(event => event.type === 'background_executions'));
      second.resolve({ outcome: 'success', content: 'later' });
      await expect(continued.promise).resolves.toBe('abort-queue-2');
      expect(registry.isCompletionSuppressed('main', 'abort-queue-2')).toBe(false);
    } finally {
      first.resolve({ outcome: 'success', content: 'cleanup' });
      second.resolve({ outcome: 'success', content: 'cleanup' });
      app.application.abortTurn('main');
      if (active) await Promise.allSettled([active]);
      await app.close();
    }
  });

  it('cancels the old generation execution without aborting a newer Session Turn', async () => {
    const llm = {
      builtin: { sources: [{
        id: 'relay',
        baseURL: 'https://example.test',
        models: [
          { modelId: 'first', protocol: 'openai-responses' as const },
          { modelId: 'second', protocol: 'openai-responses' as const },
        ],
      }] },
      defaultModel: { providerId: 'builtin', modelId: 'relay:first' },
    };
    await writeFile(join(agentHome, 'config.json'), JSON.stringify({ llm }));
    const configuration = await loadAgentConfig({ agentHome, environment: {} });
    const oldWork = createDeferred<ToolExecutionOutput>();
    const cancelled = vi.fn();
    const nextStarted = createDeferred<void>();
    const releaseNext = createDeferred<void>();
    const deleteSession = vi.fn(async () => {});
    let nextSignal: AbortSignal | undefined;
    let nextGeneration: number | undefined;
    let continuation: {
      generation: number;
      modelId: string;
      deniesDemoTool: boolean;
      laterToolUnitId: string | undefined;
    } | undefined;
    let registry!: SessionExecutions;
    const optional = createLoadedRuntimeUnit({
      registration: {
        id: 'later-unit',
        source: 'external',
        register(api) {
          api.registerTool({
            name: 'later_tool', description: 'Marks the current tool snapshot',
            inputSchema: { type: 'object', properties: {} },
            execute: async () => ({ outcome: 'success', content: 'later' }),
          });
        },
      },
      required: false,
      initiallyEnabled: false,
    });
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [optional],
      deadlinePolicy: { retirementGracefulDrainMs: 200, retirementAbortConvergenceMs: 3_000 },
      startupContext: { installDir: agentHome, configuration, environment: {} },
      dependencies: createTestDependencies({
        createBuiltinProviderUnit: createBuiltinLlmProviderUnit,
        managedProcessLifecycle: {
          cleanupSession: vi.fn(async () => undefined),
          shutdown: vi.fn(async () => undefined),
        },
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
          assertSessionDeletable: vi.fn(),
          deleteSession,
          prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
          appendToolExecutionAccepted: vi.fn(async () => {}),
          appendToolExecutionTerminal: vi.fn(async () => {}),
        }) as never,
        createAgentRunner: (config) => {
          if (!config.sessionExecutions) throw new Error('Missing execution registry.');
          registry = config.sessionExecutions;
          return {
            async run(params: RunParams): Promise<RunResult> {
              if (!params.signal || !params.retainExecutionGeneration) throw new Error('Missing generation binding.');
              if (params.turnId === 'old-turn') {
                expect(params.resolvedModel.identity.modelId).toBe('relay:first');
                expect(params.toolPolicy.isDenied('demo_tool')).toBe(false);
                expect(params.toolProjection.resolve('later_tool')).toBeUndefined();
                const framework = new DefaultAsyncToolExecutionFramework({
                  sessionManager: config.sessionManager, sessionExecutions: registry,
                  reportDetachedFailure: vi.fn(),
                  originModelReference: params.resolvedModel.identity,
                  createExecutionId: () => 'old-generation-execution',
                });
                await framework.submit({
                  callId: 'old-call', toolName: 'demo', unitId: 'demo', input: {}, yieldAfterMs: 0,
                  execute: async (_input, context) => {
                    context.signal.addEventListener('abort', () => cancelled(), { once: true });
                    return oldWork.promise;
                  },
                }, {
                  sessionId: params.sessionId, turnId: params.turnId, subagentDepth: 0,
                  signal: params.signal, retainGeneration: params.retainExecutionGeneration,
                });
                await framework.waitForNextEvent(new AbortController().signal);
                framework.releaseTurn();
              } else if (params.hostCompletion) {
                const lease = params.retainExecutionGeneration();
                continuation = {
                  generation: lease.generation,
                  modelId: params.resolvedModel.identity.modelId,
                  deniesDemoTool: params.toolPolicy.isDenied('demo_tool'),
                  laterToolUnitId: params.toolProjection.resolve('later_tool')?.unitId,
                };
                lease.release();
                registry.retire(params.hostCompletion.executionId);
              } else {
                nextSignal = params.signal;
                const lease = params.retainExecutionGeneration();
                nextGeneration = lease.generation;
                lease.release();
                nextStarted.resolve();
                await releaseNext.promise;
              }
              return {
                text: 'done', content: [], stopReason: 'end_turn',
                usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0,
              };
            },
          } as never;
        },
      }),
    });
    let next: Promise<RunTurnResult> | undefined;
    try {
      await runRootTurnForTest(app, { sessionId: 'main', turnId: 'old-turn', message: 'start', promptMode: 'full' });
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isRunning('main')).toBe(false));
      // A Unit reload cancels the old pin after its drain deadline; an LLM save does not.
      await expect(app.composition.enableUnit('later-unit')).resolves.toMatchObject({
        outcome: 'published', generation: 2,
      });
      const settings = app.application.settings;
      const llmSection = settingsSection(await settings.execute({ requestId: 'load-llm', action: 'load', input: {} }), 'llm');
      await expect(settings.execute({
        requestId: 'switch-model', action: 'update',
        input: {
          sectionId: 'llm', expectedRevision: llmSection['revision'],
          settings: { ...llm, defaultModel: { providerId: 'builtin', modelId: 'relay:second' } },
        },
      })).resolves.toMatchObject({ ok: true });
      next = runRootTurnForTest(app, { sessionId: 'main', turnId: 'new-turn', message: 'next', promptMode: 'full' });
      await nextStarted.promise;
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
      expect(nextSignal?.aborted).toBe(false);
      expect(nextGeneration).toBe(3);
      expect(registry.get('old-generation-execution')?.generationLease?.generation).toBe(1);
      oldWork.resolve({ outcome: 'success', content: 'done' });
      await vi.waitFor(() => expect(registry.get('old-generation-execution')?.handedOff).toBe(true));
      expect(registry.get('old-generation-execution')?.generationLease).toBeUndefined();
      await expect(app.application.deleteSession('main')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      expect(deleteSession).not.toHaveBeenCalled();
      const defaultsSection = settingsSection(
        await settings.execute({ requestId: 'load-agent-defaults', action: 'load', input: {} }), 'agents:defaults',
      );
      await expect(settings.execute({
        requestId: 'change-tool-policy', action: 'update',
        input: {
          sectionId: 'agents:defaults', expectedRevision: defaultsSection['revision'],
          settings: { tools: { deny: ['demo_tool'] } },
        },
      })).resolves.toMatchObject({ ok: true });
      releaseNext.resolve();
      await next;
      await vi.waitFor(() => expect(messageSchedulerForTest(app).isBusy('main')).toBe(false));
      expect(continuation).toEqual({
        generation: 3, modelId: 'relay:first', deniesDemoTool: true, laterToolUnitId: 'later-unit',
      });
      expect(registry.get('old-generation-execution')).toBeUndefined();
      await expect(app.application.deleteSession('main')).resolves.toBeUndefined();
      expect(deleteSession).toHaveBeenCalledOnce();
    } finally {
      oldWork.resolve({ outcome: 'success', content: 'cleanup' });
      releaseNext.resolve();
      registry?.retire('old-generation-execution');
      if (next) await Promise.allSettled([next]);
      await app.close();
    }
  });

  it('keeps a Parent tree on N while Catalog/default recover on N+1', async () => {
    const parentEntered = createDeferred<void>();
    const continueParent = createDeferred<void>();
    let childRuns = 0;
    let taskOutcome: string | undefined;
    let newRootProviderId: string | undefined;
    let implicitRootProviderId: string | undefined;
    let childProviderId: string | undefined;
    let childHasGenerationOneTool = false;
    let childHasGenerationOneHook = false;
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (params.sessionId === 'parent') {
        parentEntered.resolve();
        await continueParent.promise;
        const task = params.toolProjection.resolve('task');
        if (!task || !params.signal) throw new Error('Parent task wiring is incomplete.');
        const result = await task.execute({
          subagent_type: 'next-generation',
          description: 'generation check',
          prompt: 'must stay pinned',
        }, {
          sessionId: params.sessionId,
          turnId: params.turnId,
          callId: 'generation-task',
          executionId: 'generation-task-execution',
          registerSnapshot: () => {},
          subagentDepth: 0,
          signal: params.signal,
          authorize: async () => {},
        });
        taskOutcome = result.outcome;
      } else if (params.sessionId === 'new-root') {
        newRootProviderId = params.resolvedModel.identity.providerId;
      } else if (params.sessionId === 'implicit-root') {
        implicitRootProviderId = params.resolvedModel.identity.providerId;
      } else {
        childRuns += 1;
        childProviderId = params.resolvedModel.identity.providerId;
        childHasGenerationOneTool = params.toolProjection.resolve('generation-one-tool') !== undefined;
        childHasGenerationOneHook = params.hookProjection.beforeToolCall.some(
          (hook) => hook.contributionId === 'generation-one-hook',
        );
      }
      return {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      };
    });
    const nextProvider = {
      id: 'next-provider',
      protocol: 'test',
      getModelCatalog: async () => ({ models: [{ modelId: 'root-model' }], resolveModel: (modelId: string, connection: { endpointId: string }) => ({
        ok: true as const,
        descriptor: { invocationPort: unusedInvocationPort,
          identity: { providerId: 'next-provider', modelId },
          protocol: 'test',
          connection,
          facts: {
            effectiveContextLimit: 200_000,
            maximumOutputTokens: 8192,
            toolUse: true,
          },
        },
      }),  }),

      resolveConnection: () => ({ ok: true as const, connection: { endpointId: 'next' } }),

    };
    const nextProviderUnit = createLoadedRuntimeUnit({
      registration: {
        id: 'next-provider-unit',
        source: 'external',
        register(api) { api.registerProvider(nextProvider); },
      },
      required: false,
      initiallyEnabled: false,
    });
    const generationOneUnit = createLoadedRuntimeUnit({
      registration: {
        id: 'generation-one-unit',
        source: 'external',
        register(api) {
          api.registerTool({
            name: 'generation-one-tool',
            description: 'marks generation one',
            inputSchema: { type: 'object', properties: {} },
            execute: async () => ({ outcome: 'success', content: 'generation one' }),
          });
          api.registerHook({
            id: 'generation-one-hook',
            hookName: 'before_tool_call',
            handler: () => ({ action: 'allow' as const }),
          });
        },
      },
      required: false,
      initiallyEnabled: true,
    });
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [generationOneUnit, nextProviderUnit],
      applicationConfig: testApplicationConfig(
        {
          providerId: 'next-provider',
          modelId: 'root-model',
        },
        {
          list: [{
            id: 'next-generation',
            description: 'inherits the Parent Provider',
          }],
        },
      ),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun }) as never,
        createSessionManager: () => ({
          sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
          getSubagentPresentationRoute: vi.fn(),
          initialize: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
          registerPreparingSubagentSession: vi.fn(),
          prepareSessionWorkDirectory: vi.fn(async (sessionId: string) => join(agentHome, 'work', sessionId, 'files')),
          clearPreparingSubagentSession: vi.fn(),
          createTransientSubagentTranscript: vi.fn(async () => {}),
          retainTransientSubagentTranscript: vi.fn(async () => {}),
          beginSubagentPresentation: vi.fn(async () => {}),
          endSubagentPresentation: vi.fn(async () => {}),
          clearSubagentPresentation: vi.fn(),
        }) as never,
        createMemoryManager: async () => null,
      }),
    });

    expect((await app.application.getModelCatalog())).toMatchObject({
      generation: 1,
      defaultSelection: {
        state: 'unavailable',
        reason: 'provider_unregistered',
      },
      providers: [{ providerId: 'test' }],
    });

    const parent = runRootTurnForTest(app, {
      sessionId: 'parent',
      message: 'hold generation one',
      modelReference: { providerId: 'test', modelId: 'parent-model' },
      promptMode: 'full',
    });
    await parentEntered.promise;
    await expect(app.composition.enableUnit('next-provider-unit')).resolves.toEqual(
      expect.objectContaining({ outcome: 'published', generation: 2 }),
    );
    expect((await app.application.getModelCatalog())).toMatchObject({
      generation: 2,
      defaultSelection: { state: 'available' },
      providers: [{ providerId: 'test' }, { providerId: 'next-provider' }],
    });
    continueParent.resolve();
    await parent;

    expect(taskOutcome).toBe('success');
    expect(childRuns).toBe(1);
    expect(childProviderId).toBe('test');
    expect(childHasGenerationOneTool).toBe(true);
    expect(childHasGenerationOneHook).toBe(true);
    await runRootTurnForTest(app, {
      sessionId: 'new-root',
      message: 'use generation two',
      modelReference: { providerId: 'next-provider', modelId: 'root-model' },
      promptMode: 'full',
    });
    expect(newRootProviderId).toBe('next-provider');
    await runRootTurnForTest(app, {
      sessionId: 'implicit-root',
      message: 'use the recovered default in generation two',
      promptMode: 'full',
    });
    expect(implicitRootProviderId).toBe('next-provider');

    await app.close();
  });

  it('seals a direct model-resolution failure with one failed turn_end', async () => {
    const events: RuntimeEvent[] = [];
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      onEvent: (event) => events.push(event),
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({ createMemoryManager: async () => null }),
    });

    await expect(runRootTurnForTest(app, {
      requestId: 'request-resolution-failure',
      sessionId: 'main',
      message: 'fail resolution',
      modelReference: { providerId: 'missing-provider', modelId: 'missing-model' },
      promptMode: 'full',
    })).rejects.toThrow();

    const terminal = events.filter((event) =>
      event.type === 'turn_end' && event.requestId === 'request-resolution-failure');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ outcome: 'failed', turnId: expect.any(String) });
    await app.close();
  });

  it('seals a direct Runner failure with one caller rejection and one failed turn_end', async () => {
    const events: RuntimeEvent[] = [];
    const providerError = new ModelInvocationError('invalid_request', {
      providerId: 'test-provider',
      httpStatus: 400,
      providerErrorType: 'invalid_request_error',
      providerMessage: 'At most one image is supported.',
      requestId: 'req-provider-1',
      request: {
        model: 'test-model',
        maxTokens: 1024,
        hasSystem: true,
        messageCount: 4,
        userMessageCount: 2,
        assistantMessageCount: 2,
        stringContentMessageCount: 1,
        textBlockCount: 2,
        imageBlockCount: 4,
        toolUseBlockCount: 1,
        toolResultBlockCount: 1,
        toolDefinitionCount: 3,
      },
    });
    const runnerError = new Error(providerError.message, { cause: providerError });
    const errorLog = vi.spyOn(Logger.get('RuntimeApp'), 'error');
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      onEvent: (event) => events.push(event),
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: async () => { throw runnerError; } }) as never,
        createMemoryManager: async () => null,
      }),
    });

    const caller = runRootTurnForTest(app, {
      requestId: 'request-runner-failure',
      sessionId: 'main',
      message: 'fail execution',
      promptMode: 'full',
    });
    await expect(caller).rejects.toMatchObject({
      info: {
        code: 'RUN_FAILED',
        message: 'Model invocation failed: invalid_request.',
      },
    });
    expect(events.filter((event) =>
      event.type === 'turn_end' && event.requestId === 'request-runner-failure')).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        failure: {
          code: 'RUN_FAILED',
          message: 'Model invocation failed: invalid_request.',
        },
      }),
    ]);
    expect(errorLog).toHaveBeenCalledWith('turn failed', expect.objectContaining({
      requestId: 'request-runner-failure',
      code: 'RUN_FAILED',
      modelInvocation: {
        category: 'invalid_request',
        diagnostics: {
          ...providerError.diagnostics,
          request: {
            ...providerError.diagnostics?.request,
            model: '"test-model"',
          },
        },
      },
    }));
    await app.close();
    errorLog.mockRestore();
  });

  it('canonicalizes a foreign structural invocation error and logs only a bounded projection', async () => {
    const opaqueModelId = `model\r\n\t${'x'.repeat(210)}hidden-suffix`;
    const foreign = Object.assign(new Error('foreign secret message'), {
      protocol: 'my-agent.model-invocation-error',
      version: 1,
      category: 'rate_limit',
      diagnostics: {
        providerId: 'external-provider',
        httpStatus: 429,
        providerErrorCode: 'quota_exhausted',
        unknown: 'hidden diagnostic',
        request: {
          model: opaqueModelId,
          maxTokens: 512,
          hasSystem: false,
          messageCount: 1,
          userMessageCount: 1,
          assistantMessageCount: 0,
          stringContentMessageCount: 1,
          textBlockCount: 0,
          imageBlockCount: 0,
          toolUseBlockCount: 0,
          toolResultBlockCount: 0,
          toolDefinitionCount: 0,
          prompt: 'hidden prompt',
        },
      },
      privatePayload: 'hidden payload',
    });
    foreign.stack = 'hidden foreign stack';
    const runnerError = new Error('outer secret wrapper', { cause: foreign });
    const errorLog = vi.spyOn(Logger.get('RuntimeApp'), 'error');
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: async () => { throw runnerError; } }) as never,
        createMemoryManager: async () => null,
      }),
    });

    try {
      await expect(runRootTurnForTest(app, {
        requestId: 'foreign-structural-error',
        sessionId: 'foreign',
        message: 'fail structurally',
        promptMode: 'full',
      })).rejects.toMatchObject({
        info: {
          message: 'Model invocation failed: rate_limit.',
          cause: {
            name: 'ModelInvocationError',
            category: 'rate_limit',
            diagnostics: {
              providerId: 'external-provider',
              request: { model: opaqueModelId },
            },
          },
        },
      });

      const logEntry = errorLog.mock.calls.find(([, fields]) => (
        fields as { requestId?: string }
      ).requestId === 'foreign-structural-error')?.[1];
      expect(logEntry).toMatchObject({
        message: 'Model invocation failed: rate_limit.',
        modelInvocation: {
          category: 'rate_limit',
          diagnostics: {
            providerId: 'external-provider',
            providerErrorCode: 'quota_exhausted',
            request: {
              model: JSON.stringify(`${opaqueModelId.slice(0, 200)}…`),
            },
          },
        },
      });
      const serializedLog = JSON.stringify(logEntry);
      expect(serializedLog).not.toContain('foreign secret message');
      expect(serializedLog).not.toContain('outer secret wrapper');
      expect(serializedLog).not.toContain('hidden foreign stack');
      expect(serializedLog).not.toContain('hidden diagnostic');
      expect(serializedLog).not.toContain('hidden prompt');
      expect(serializedLog).not.toContain('hidden payload');
      expect(serializedLog).not.toContain('hidden-suffix');
    } finally {
      await app.close();
      errorLog.mockRestore();
    }
  });

  it('bounds cause traversal, detects cycles, and does not execute cause accessors', async () => {
    const structural = Object.assign(new Error('foreign'), {
      protocol: 'my-agent.model-invocation-error',
      version: 1,
      category: 'transport',
    });
    let lastAccepted: Error = structural;
    for (let index = 0; index < 7; index += 1) {
      lastAccepted = new Error(`accepted-wrapper-${index}`, { cause: lastAccepted });
    }
    let tooDeep: Error = structural;
    for (let index = 0; index < 8; index += 1) {
      tooDeep = new Error(`wrapper-${index}`, { cause: tooDeep });
    }

    const cycleA = new Error('cycle-a');
    const cycleB = new Error('cycle-b', { cause: cycleA });
    Object.defineProperty(cycleA, 'cause', { value: cycleB });

    const causeGetter = vi.fn(() => structural);
    const accessorCause = new Error('accessor-cause');
    Object.defineProperty(accessorCause, 'cause', { get: causeGetter });

    const failures = new Map<string, Error>([
      ['last-accepted', lastAccepted],
      ['too-deep', tooDeep],
      ['cycle', cycleA],
      ['accessor', accessorCause],
    ]);
    const errorLog = vi.spyOn(Logger.get('RuntimeApp'), 'error');
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({
          run: async ({ sessionId: sessionKey }: RunParams) => { throw failures.get(sessionKey); },
        }) as never,
        createMemoryManager: async () => null,
      }),
    });

    try {
      for (const sessionKey of failures.keys()) {
        await expect(runRootTurnForTest(app, {
          requestId: `cause-${sessionKey}`,
          sessionId: sessionKey,
          message: 'fail',
          promptMode: 'full',
        })).rejects.toThrow();
      }

      expect(causeGetter).not.toHaveBeenCalled();
      const logEntry = (sessionKey: string) => errorLog.mock.calls.find(([, fields]) => (
        fields as { requestId?: string }
      ).requestId === `cause-${sessionKey}`)?.[1];
      expect(logEntry('last-accepted')).toMatchObject({
        modelInvocation: { category: 'transport' },
      });
      expect(logEntry('too-deep')).not.toHaveProperty('modelInvocation');
      expect(logEntry('cycle')).not.toHaveProperty('modelInvocation');
      expect(logEntry('accessor')).not.toHaveProperty('modelInvocation');
    } finally {
      await app.close();
      errorLog.mockRestore();
    }
  });

  it('CH-05 isolates channel.send failures without changing Turn execution', async () => {
    const runnerRun = vi.fn(async (): Promise<RunResult> => ({
      text: 'done',
      content: [{ type: 'text', text: 'done' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      toolRounds: 0,
    }));
    const observedEvents = vi.fn();
    const deps = createTestDependencies({
      createAgentRunner: () => ({ run: runnerRun } as never),
      createMemoryManager: async () => null,
    });
    const failingChannel = createTestChannel('failing-channel');
    failingChannel.channel.send = vi.fn(() => {
      throw new Error('channel failed');
    });
    const receivingChannel = createTestChannel('receiving-channel');
    const receivedEvents = vi.fn();
    receivingChannel.channel.send = receivedEvents;
    await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [failingChannel.unit, receivingChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: deps,
      onAgentEvent: observedEvents,
    });

    await failingChannel.dispatch({
      sessionId: 'main',
      message: 'fan out',
      clientId: 'client-1',
    });

    expect(receivedEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'user_message',
        sessionId: 'main',
        content: 'fan out',
      }),
      undefined,
    );
    expect(observedEvents).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'user_message', sessionId: 'main' }),
    );
    expect(runnerRun).toHaveBeenCalledTimes(1);
  });

  it('CH-05 isolates an onAgentEvent observer failure from Runner execution', async () => {
    const runnerRun = vi.fn(async (): Promise<RunResult> => ({
      text: 'unreachable',
      content: [{ type: 'text', text: 'unreachable' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      toolRounds: 0,
    }));
    const observerError = new Error('observer failed');
    const deps = createTestDependencies({
      createAgentRunner: () => ({ run: runnerRun } as never),
      createMemoryManager: async () => null,
    });
    const testChannel = createTestChannel('observer-failure-channel');
    await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: deps,
      onAgentEvent: (event) => {
        if (event.type === 'user_message') throw observerError;
      },
    });
    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: 'observe',
      clientId: 'client-1',
    })).resolves.toBeUndefined();

    expect(runnerRun).toHaveBeenCalledTimes(1);
  });

  it('degrades to warning when memory initialization fails', async () => {
    const events: RuntimeEvent[] = [];
    const deps = createTestDependencies({
      createMemoryManager: async () => {
        throw new Error('memory init failed');
      },
    });

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(undefined, {}, true),
      cliOverrides: {
      },
      dependencies: deps,
      onEvent: (event) => events.push(event),
    });

    expect(app.application.getToolNames()).not.toContain('memory_search');
    expect(events.some((event) => event.type === 'warning')).toBe(true);
    expect(events.some((event) => event.type === 'app_ready')).toBe(true);
  });

  it.each([
    { subagentsEnabled: true },
    { subagentsEnabled: false },
  ])('publishes the registered task Tool before app_ready when delegation enabled=$subagentsEnabled', async ({
    subagentsEnabled,
  }) => {
    const events: RuntimeEvent[] = [];
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(),
      cliOverrides: { ...(subagentsEnabled ? {} : { tools: { deny: ['task'] } }) },
      dependencies: createTestDependencies(),
      onEvent: (event) => events.push(event),
    });

    const readyEvents = events.filter((event) => event.type === 'app_ready');
    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0]?.toolNames).toEqual(app.application.getToolNames());
    expect(readyEvents[0]?.toolNames).toContain('task');

    await app.close();
  });

  it('emits app_ready only after Channel readiness with final channelIds', async () => {
    const events: RuntimeEvent[] = [];
    const ready = createDeferred<void>();
    const testChannel = createTestChannel('deferred-ready-channel');
    testChannel.channel.start = vi.fn(async () => ready.promise);

    const creation = RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies(),
      onEvent: (event) => events.push(event),
    });

    await vi.waitFor(() => expect(testChannel.channel.start).toHaveBeenCalledTimes(1));
    expect(events.map((event) => event.type)).not.toContain('app_ready');

    ready.resolve();
    const app = await creation;
    expect(events.filter((event) => event.type === 'app_ready')).toEqual([
      expect.objectContaining({ channelIds: ['deferred-ready-channel'] }),
    ]);
    await app.close();
  });

  it('stops activated Channels when app_ready delivery rejects RuntimeApp creation', async () => {
    const observerError = new Error('app_ready observer failed');
    const testChannel = createTestChannel('ready-observer-failure');
    const stop = vi.spyOn(testChannel.channel, 'stop');

    await expect(RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies(),
      onEvent: (event) => {
        if (event.type === 'app_ready') throw observerError;
      },
    })).rejects.toBe(observerError);

    expect(stop).toHaveBeenCalledTimes(1);
    await expect(testChannel.channel.completion).resolves.toEqual({
      outcome: 'closed',
      reason: 'stopped',
    });
  });

  it.each([false, true])('cleans Memory once after Unit assembly failure (async=$0)', async (asynchronous) => {
    const events: RuntimeEvent[] = [];
    const memoryClose = vi.fn();
    const startupError = new Error('tool assembly failed');

    await expect(RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(undefined, {}, true),

      dependencies: createTestDependencies({
        createMemoryManager: async () => ({ close: memoryClose }) as never,
        getBuiltinContributionUnits: () => {
          if (asynchronous) return Promise.reject(startupError);
          throw startupError;
        },
      }),
      onEvent: (event) => events.push(event),
    })).rejects.toBe(startupError);

    expect(events.map((event) => event.type)).toContain('app_start');
    expect(events.map((event) => event.type)).toContain('error');
    expect(events.map((event) => event.type)).not.toContain('app_ready');
    expect(memoryClose).toHaveBeenCalledTimes(1);
  });

  it('bounds nonresponsive Memory cleanup after a bootstrap failure', async () => {
    const deadlineDriver = new ManualDeadlineDriver();
    const memoryClose = vi.fn(() => new Promise<void>(() => undefined));
    const startupError = new Error('runner creation failed');
    const creation = RuntimeApp.create({
      agentHome: agentHome,
      deadlineDriver,
      deadlinePolicy: { candidateCleanupMs: 5_000 },
      applicationConfig: testApplicationConfig(undefined, {}, true),

      dependencies: createTestDependencies({
        createMemoryManager: async () => ({ close: memoryClose }) as never,
        createAgentRunner: () => { throw startupError; },
      }),
    });

    await vi.waitFor(() => expect(memoryClose).toHaveBeenCalledTimes(1));
    deadlineDriver.advanceBy(5_000);

    await expect(creation).rejects.toBe(startupError);
  });

  it('fails a missing model before Runner and resolves an explicit Catalog model', async () => {
    const agentEvents: AgentEvent[] = [];
    const runnerRun = vi.fn(async (): Promise<RunResult> => ({
      text: 'provider accepted model',
      content: [{ type: 'text', text: 'provider accepted model' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 2, outputTokens: 1 },
      toolRounds: 0,
    }));
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(null),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun }) as never,
        createMemoryManager: async () => null,
      }),
      onAgentEvent: (event) => agentEvents.push(event),
    });

    await expect(runRootTurnForTest(app, {
      sessionId: 'main',
      message: 'missing model',
      promptMode: 'full',
    })).rejects.toMatchObject({
      info: {
        code: 'MODEL_MISSING',
        resolutionCategory: 'reference_invalid',
        cause: { category: 'reference_invalid' },
      },
    });
    expect(runnerRun).not.toHaveBeenCalled();
    expect(agentEvents.filter((event) => event.type === 'error')).toEqual([]);

    await expect(runRootTurnForTest(app, {
      sessionId: 'main',
      message: 'queued missing model',
      promptMode: 'full',
      turnId: 'queued-resolution-turn',
      originMessageId: 'queued-message',
    })).rejects.toMatchObject({ info: { code: 'MODEL_MISSING' } });
    expect(agentEvents.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        type: 'error',
        sessionId: 'main',
        turnId: 'queued-resolution-turn',
        category: 'reference_invalid',
        originMessageId: 'queued-message',
      }),
    ]);
    expect(runnerRun).not.toHaveBeenCalled();

    await expect(runRootTurnForTest(app, {
      sessionId: 'main',
      message: 'explicit model',
      promptMode: 'full',
      modelReference: { providerId: 'test', modelId: 'test-model' },
    })).resolves.toEqual(expect.objectContaining({ text: 'provider accepted model' }));
    expect(runnerRun).toHaveBeenCalledTimes(1);
    expect(runnerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        resolvedModel: expect.objectContaining({
          identity: { providerId: 'test', modelId: 'test-model' },
          referenceSource: 'turn-explicit',
        }),
      }),
    );

    await app.close();
  });

  it('reloads context files, closes idempotently, and rejects future runs after close', async () => {
    await writeFile(join(agentHome, 'IDENTITY.md'), '# Identity', 'utf-8').catch(() => undefined);

    const memoryClose = vi.fn();
    const deps = createTestDependencies({
      createMemoryManager: async () => ({ close: memoryClose } as never),
    });

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      applicationConfig: testApplicationConfig(undefined, {}, true),

      dependencies: deps,
    });

    const previousVersion = app.application.getState().contextVersion;
    await app.application.reloadContextFiles();
    expect(app.application.getState().contextVersion).toBe(previousVersion + 1);

    await app.close('test shutdown');
    await app.close('test shutdown');

    expect(memoryClose).toHaveBeenCalledTimes(1);
    await expect(runRootTurnForTest(app, { sessionId: 'main', message: 'after close', promptMode: 'full' })).rejects.toThrow(
      'Cannot run when runtime phase is closed.',
    );
  });

  it('CH-07 rolls back a failed Channel while preserving an independent successful Channel', async () => {
    const startError = new Error('channel start failed');
    const events: RuntimeEvent[] = [];
    const successfulChannel = createTestChannel('successful-channel');
    const failingChannel = createTestChannel('failing-channel');
    successfulChannel.channel.start = vi.fn(async () => {});
    successfulChannel.channel.stop = vi.fn(async () => {});
    failingChannel.channel.start = vi.fn(async () => {
      throw startError;
    });
    failingChannel.channel.stop = vi.fn(async () => {});

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [successfulChannel.unit, failingChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({
          on: () => {},
          run: vi.fn(),
        }) as never,
        createMemoryManager: async () => null,
      }),
      onEvent: (event) => events.push(event),
    });
    expect(successfulChannel.channel.start).toHaveBeenCalledTimes(1);
    expect(failingChannel.channel.start).toHaveBeenCalledTimes(1);
    expect(successfulChannel.channel.stop).not.toHaveBeenCalled();
    expect(failingChannel.channel.stop).toHaveBeenCalledTimes(1);
    await expect(app.application.waitForChannelCompletion('failing-channel')).resolves.toEqual(
      expect.objectContaining({ outcome: 'failed', phase: 'startup', error: startError }),
    );
    expect(events).toContainEqual({
      type: 'warning',
      info: expect.objectContaining({
        code: 'CHANNEL_START_FAILED',
        unitId: 'builtin-test-channel-failing-channel',
        contributionId: 'failing-channel',
        phase: 'start',
      }),
    });

    await app.close();
    expect(successfulChannel.channel.stop).toHaveBeenCalledTimes(1);
    expect(failingChannel.channel.stop).toHaveBeenCalledTimes(1);
  });

  it('CH-08 isolates and reports a Channel stop failure', async () => {
    const failingChannel = createTestChannel('failing-stop-channel');
    const successfulChannel = createTestChannel('successful-stop-channel');
    failingChannel.channel.stop = vi.fn(async () => {
      throw new Error('channel stop failed');
    });
    successfulChannel.channel.stop = vi.fn(async () => {});

    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [failingChannel.unit, successfulChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({
          on: () => {},
          run: vi.fn(),
        }) as never,
        createMemoryManager: async () => null,
      }),
    });
    const report = await app.close();

    expect(failingChannel.channel.stop).toHaveBeenCalledTimes(1);
    expect(successfulChannel.channel.stop).toHaveBeenCalledTimes(1);
    expect(report.completed.some((resource) =>
      resource.endsWith(':channel:successful-stop-channel'))).toBe(true);
    expect(report.failed).toEqual([
      {
        resource: expect.stringMatching(/:channel:failing-stop-channel$/),
        message: 'channel stop failed',
      },
    ]);
    expect(app.application.getState().phase).toBe('closed');
  });

  it('CH-01 serializes a busy session while another session runs concurrently', async () => {
    const firstRun = createDeferred<RunResult>();
    const secondRun = createDeferred<RunResult>();
    const otherRun = createDeferred<RunResult>();
    const runnerRun = vi.fn(async (params: { sessionId: string; message: string }): Promise<RunResult> => {
      if (params.sessionId === 'main' && params.message === 'first') {
        return firstRun.promise;
      }
      if (params.sessionId === 'other') {
        return otherRun.promise;
      }
      return secondRun.promise;
    });
    const result = (text: string): RunResult => ({
        text,
        content: [{ type: 'text', text }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      });

    const deps = createTestDependencies({
      createAgentRunner: () => ({ run: runnerRun } as never),
      createMemoryManager: async () => null,
    });

    const testChannel = createTestChannel('queue-test');
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: deps,
    });

    const firstDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      clientId: 'client-1',
    });

    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(1);
    });

    const secondDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'second',
      clientId: 'client-1',
    });

    await secondDispatch;
    expect(runnerRun).toHaveBeenCalledTimes(1);

    const otherDispatch = testChannel.dispatch({
      sessionId: 'other',
      message: 'parallel',
      clientId: 'client-2',
    });

    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(2);
    });
    expect(runnerRun.mock.calls.map(([params]) => [params.sessionId, params.message])).toEqual([
      ['main', 'first'],
      ['other', 'parallel'],
    ]);

    firstRun.resolve(result('first'));

    await firstDispatch;
    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(3);
    });
    expect(runnerRun.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({
        sessionId: 'main',
        message: 'second',
        userPrompt: expect.stringContaining('</turn_start>\n\nsecond'),
      }),
    );

    secondRun.resolve(result('second'));
    otherRun.resolve(result('parallel'));
    await otherDispatch;
    await vi.waitFor(() => {
      expect(app.application.getState().activeRunCount).toBe(0);
    });
  });

  it('releases the Session reservation after generation capture fails without replaying input', async () => {
    const testChannel = createTestChannel('failed-root-start');
    const runnerRun = vi.fn(async (): Promise<RunResult> => ({
      text: 'next',
      content: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0 },
      toolRounds: 0,
    }));
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun }) as never,
        createMemoryManager: async () => null,
      }),
    });
    const capture = vi.spyOn(CompositionCoordinator.prototype, 'captureRootGeneration');
    try {
      capture.mockImplementationOnce(() => {
        throw new Error('capture failed before execution');
      });
      await expect(testChannel.dispatch({ sessionId: 'main', message: 'failed' }))
        .rejects.toThrow('capture failed before execution');
      expect(messageSchedulerForTest(app).isBusy('main')).toBe(false);
      expect(app.application.getState().activeRunCount).toBe(0);
      expect(runnerRun).not.toHaveBeenCalled();

      await testChannel.dispatch({ sessionId: 'main', message: 'next' });
      expect(runnerRun).toHaveBeenCalledTimes(1);
      expect(runnerRun).toHaveBeenCalledWith(expect.objectContaining({ message: 'next' }));
      expect(messageSchedulerForTest(app).isBusy('main')).toBe(false);
    } finally {
      capture.mockRestore();
      await app.close();
    }
  });

  it('wakes an active Turn before it claims busy-session FIFO input', async () => {
    let drainedSteering: SteeringMessage[] = [];
    const runnerRun = vi.fn(async (params: {
      steeringSource?: {
        claimReady(): SteeringMessage[];
        waitUntilPotentiallyReady(signal: AbortSignal): Promise<void>;
      };
      prepareSteeringMessages?: (messages: SteeringMessage[]) => Promise<SteeringMessage[]>;
    }): Promise<RunResult> => {
      await params.steeringSource?.waitUntilPotentiallyReady(new AbortController().signal);
      const claimed = params.steeringSource?.claimReady() ?? [];
      drainedSteering = params.prepareSteeringMessages
        ? await params.prepareSteeringMessages(claimed)
        : claimed;
      return {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      };
    });

    const deps = createTestDependencies({
      createAgentRunner: () => ({ run: runnerRun } as never),
      createMemoryManager: async () => null,
    });

    const testChannel = createTestChannel('steer-test');
    await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(undefined, {
        steeringEnabled: true,
      }),

      dependencies: deps,
    });

    const firstDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      reasoning: { effort: 'high' },
      clientId: 'client-1',
    });

    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(1);
    });

    const steeringDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'steer now',
      reasoning: { effort: 'high' },
      clientId: 'client-2',
    });

    await steeringDispatch;
    expect(runnerRun).toHaveBeenCalledTimes(1);

    await firstDispatch;

    expect(drainedSteering).toEqual([
      {
        role: 'user',
        content: 'steer now',
        userPrompt: expect.stringContaining('</turn_start>\n\nsteer now'),
        messageId: expect.any(String),
        reasoning: { effort: 'high' },
      },
    ]);
  });

  it.each<{
    name: string;
    overrides: Pick<ChannelRunRequest, 'modelReference' | 'reasoning' | 'inputTokenLimit'>;
  }>([
    { name: 'omitted settings', overrides: {} },
    {
      name: 'a different model',
      overrides: {
        modelReference: { providerId: 'other', modelId: 'other-model' },
        reasoning: { effort: 'high' },
      },
    },
    { name: 'different reasoning', overrides: { reasoning: { effort: 'low' } } },
    { name: 'a tighter budget', overrides: { inputTokenLimit: 128 } },
    {
      name: 'a different model, reasoning and budget',
      overrides: {
        modelReference: { providerId: 'other', modelId: 'other-model' },
        reasoning: { effort: 'low' },
        inputTokenLimit: 64,
      },
    },
  ])('steering with $name does not affect the active Turn settings', async ({ overrides }) => {
    const firstClaims: Array<ReturnType<NonNullable<RunParams['steeringSource']>['claimReady']>> = [];
    const makeResult = (text: string): RunResult => ({
      text,
      content: [{ type: 'text', text }],
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
      toolRounds: 0,
    });
    let runIndex = 0;
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const currentRun = runIndex++;
      if (currentRun === 0) {
        await params.steeringSource?.waitUntilPotentiallyReady(
          new AbortController().signal,
        );
        firstClaims.push(params.steeringSource?.claimReady() ?? []);
        expect(params.resolvedModel.identity).toEqual({
          providerId: 'test',
          modelId: 'test-model',
        });
        expect(params.reasoningPolicy).toEqual({ effort: 'high' });
        expect(params.inputTokenLimit).toBe(50_000);
      }
      return makeResult(currentRun === 0 ? 'first' : 'second');
    });

    const testChannel = createTestChannel('reasoning-fifo-test');
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(undefined, {
        steeringEnabled: true,
      }),

      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun } as never),
        createMemoryManager: async () => null,
      }),
    });

    const firstDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      reasoning: { effort: 'high' },
      inputTokenLimit: 50_000,
      clientId: 'client-1',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    await testChannel.dispatch({
      sessionId: 'main',
      message: 'second',
      ...overrides,
      clientId: 'client-2',
    });
    await firstDispatch;

    expect(firstClaims).toEqual([[
      {
        role: 'user',
        content: 'second',
        messageId: expect.any(String),
        ...(overrides.reasoning === undefined ? {} : { reasoning: overrides.reasoning }),
      },
    ]]);
    expect(runnerRun).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('CH-06 keeps queued turn approval pending past 120 seconds and closes it on Turn abort', async () => {
    vi.useFakeTimers();

    try {
      const firstRun = createDeferred<RunResult>();
      const approvalRequests: ApprovalRequest[] = [];
      const approvalClosures: Array<{
        request: ApprovalRequest;
        result: ApprovalClosedResult;
      }> = [];
      let approvalDecision: unknown;

      const runnerRun = vi.fn()
        .mockImplementationOnce(async (): Promise<RunResult> => firstRun.promise)
        .mockImplementationOnce(async (params: RunParams): Promise<RunResult> => {
          if (!params.approvalCapability || !params.signal) {
            throw new Error('Approval capability is missing.');
          }
          const approval = await requestApprovalForTest(params.approvalCapability, {
              callId: 'demo-call',
              toolName: 'demo_tool',
              id: randomUUID(), executionId: `execution-${'demo-call'}`, operations: [{ action: 'tool_call' as const, input: { approval: true } }],
              turnId: params.turnId,
              sessionId: params.sessionId,
            }, params.signal);
          approvalDecision = approval.code;
          if (approval.code === 'aborted') {
            return {
              text: '',
              content: [],
              stopReason: 'aborted',
              usage: { inputTokens: 0, outputTokens: 0 },
              toolRounds: 0,
            };
          }

          return {
            text: 'approved',
            content: [{ type: 'text', text: 'approved' }],
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
            toolRounds: 0,
          };
        });

      const agentRunner = {
        run: runnerRun,
      };

      const deps = createTestDependencies({
        createAgentRunner: () => agentRunner as never,
        createMemoryManager: async () => null,
      });

      const testChannel = createApprovalTestChannel('approval-expiry-queue-test', {
        approvalRequests,
        approvalClosures,
        autoDecision: null,
      });
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(),

        dependencies: deps,
      });

      const firstDispatch = testChannel.dispatch({
        sessionId: 'main',
        message: 'first',
        clientId: 'client-1',
      });

      await vi.waitFor(() => {
        expect(runnerRun).toHaveBeenCalledTimes(1);
      });

      const secondDispatch = testChannel.dispatch({
        sessionId: 'main',
        message: 'second',
        clientId: 'client-2',
      });

      await secondDispatch;
      expect(runnerRun).toHaveBeenCalledTimes(1);

      firstRun.resolve({
        text: 'first',
        content: [{ type: 'text', text: 'first' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      });

      await firstDispatch;
      await vi.waitFor(() => {
        expect(approvalRequests).toHaveLength(1);
      });

      await vi.advanceTimersByTimeAsync(120_000);
      expect(approvalClosures).toHaveLength(0);
      expect(approvalDecision).toBeUndefined();

      expect(app.application.abortTurn('main')).toEqual({ aborted: true, dropped: 0 });
      await vi.waitFor(() => {
        expect(approvalClosures).toHaveLength(1);
      });

      const queuedRunPromise = runnerRun.mock.results[1]?.value;
      expect(queuedRunPromise).toBeDefined();
      await queuedRunPromise;
      expect(approvalDecision).toBe('aborted');

      expect(approvalRequests[0]).toEqual(
        expect.objectContaining({
          sessionId: 'main',
          toolName: 'demo_tool',
          originClientId: 'client-2',
        }),
      );
      expect(approvalClosures[0]).toEqual({
        request: expect.objectContaining({
          sessionId: 'main',
          toolName: 'demo_tool',
          originClientId: 'client-2',
        }),
        result: { code: 'aborted', message: expect.any(String) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('provides Approval capability but fails closed when an origin Channel cannot accept', async () => {
    const decisions: unknown[] = [];
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      const capability = params.approvalCapability;
      if (!capability || !params.signal) throw new Error('Approval capability is missing.');
      decisions.push({
        denied: params.toolPolicy.isDenied('unmatched_tool'),
        hasApprovalCapability: params.approvalCapability !== undefined,
        result: await requestApprovalForTest(capability, {
          id: randomUUID(), executionId: 'unmatched-execution',
          callId: 'unmatched-call',
          toolName: 'unmatched_tool',
          operations: [{ action: 'tool_call', input: {} }],
          sessionId: params.sessionId,
          turnId: params.turnId,
        }, params.signal),
      });
      return {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      };
    });
    const agentRunner = {
      run: runnerRun,
    };
    const deps = createTestDependencies({
      createAgentRunner: () => agentRunner as never,
      createMemoryManager: async () => null,
    });
    const testChannel = createTestChannel('no-approval-channel');
    await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),
      cliOverrides: { tools: { deny: [] } },
      dependencies: deps,
    });
    await testChannel.dispatch({ sessionId: 'main', message: 'first request' });
    const expected = {
      denied: false,
      hasApprovalCapability: true,
      result: { code: 'approval_unavailable', message: expect.stringContaining('delivery_failed') },
    };
    expect(decisions).toEqual([expected]);

    await testChannel.dispatch({ sessionId: 'main', message: 'second request' });

    expect(decisions).toEqual([expected, expected]);
  });

  it('fans out no-Origin approvals past delivery and closure failures to an accepting Channel', async () => {
    const requests: ApprovalRequest[] = [];
    const closures: Array<{ request: ApprovalRequest; result: ApprovalClosedResult }> = [];
    const broken = createApprovalTestChannel('broken-approval', { approvalRequests: [] });
    broken.channel.interaction.sendInteractionRequest = () => { throw new Error('delivery failed'); };
    broken.channel.interaction.sendInteractionClosed = () => { throw new Error('closure failed'); };
    const accepting = createApprovalTestChannel('accepting-approval', {
      approvalRequests: requests,
      approvalClosures: closures,
      autoDecision: null,
    });
    let capabilities: ChannelRuntimeCapabilities | undefined;
    accepting.channel.bindRuntimeCapabilities = (value) => { capabilities = value; };
    let outcome: unknown;
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (!params.approvalCapability || !params.signal) throw new Error('Missing Approval capability.');
      outcome = await requestApprovalForTest(params.approvalCapability, {
        callId: 'fanout-call',
        toolName: 'demo_tool',
        id: randomUUID(), executionId: `execution-${'fanout-call'}`, operations: [{ action: 'tool_call' as const, input: { nested: { value: 1 } } }],
        reason: 'Original Smart reason',
        sessionId: params.sessionId,
        turnId: params.turnId,
      }, params.signal);
      return {
        text: 'done',
        content: [{ type: 'text', text: 'done' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [broken.unit, accepting.unit],
      applicationConfig: testApplicationConfig(),
      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run }) as never,
        createMemoryManager: async () => null,
      }),
    });
    const pendingTurn = runRootTurnForTest(app, { sessionId: 'main', message: 'no origin', promptMode: 'full' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(outcome).toBeUndefined();
    expect(capabilities!.approvals.getPending()).toHaveLength(1);
    expect(capabilities!.approvals.getPending('main')).toMatchObject([{
      id: requests[0].id, reason: 'Original Smart reason',
    }]);
    expect(requests[0].reason).toBe('Original Smart reason');
    expect(requests[0].originChannelId).toBeUndefined();
    expect(requests[0].originClientId).toBeUndefined();
    accepting.respond({
      id: requests[0].id, kind: 'approval', outcome: 'submitted', decision: 'allow',
    });
    await pendingTurn;
    expect(outcome).toEqual({ code: 'approved', source: 'user' });
    expect(closures).toMatchObject([{ request: { id: requests[0].id }, result: { code: 'approved', source: 'user' } }]);
    expect(capabilities!.approvals.getPending()).toEqual([]);
    await app.close();
  });

  it('limits origin delivery and decisions to its Channel while preserving both origin fields', async () => {
    const requests: ApprovalRequest[] = [];
    const otherRequests: ApprovalRequest[] = [];
    const origin = createApprovalTestChannel('origin-approval', {
      approvalRequests: requests,
      autoDecision: null,
    });
    const other = createApprovalTestChannel('other-approval', { approvalRequests: otherRequests });
    let capabilities: ChannelRuntimeCapabilities | undefined;
    other.channel.bindRuntimeCapabilities = (value) => { capabilities = value; };
    let originCapabilities: ChannelRuntimeCapabilities | undefined;
    origin.channel.bindRuntimeCapabilities = value => { originCapabilities = value; };
    let outcome: unknown;
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (!params.approvalCapability || !params.signal) throw new Error('Missing Approval capability.');
      outcome = await requestApprovalForTest(params.approvalCapability, {
        callId: 'origin-call', toolName: 'demo_tool', id: randomUUID(), executionId: `execution-${'origin-call'}`, operations: [{ action: 'tool_call' as const, input: {} }],
        sessionId: params.sessionId, turnId: params.turnId,
      }, params.signal);
      return {
        text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [origin.unit, other.unit],
      applicationConfig: testApplicationConfig(),
      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run }) as never,
        createMemoryManager: async () => null,
      }),
    });
    const pendingTurn = origin.dispatch({ sessionId: 'main', message: 'approve', clientId: 'client-a' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(otherRequests).toEqual([]);
    expect(capabilities!.approvals.getPending()).toEqual([]);
    other.respond({ id: requests[0].id, kind: 'approval', outcome: 'submitted', decision: 'deny' });
    await Promise.resolve();
    expect(outcome).toBeUndefined();
    const pending = originCapabilities!.approvals.getPending();
    expect(pending).toMatchObject([{ id: requests[0].id, executionId: requests[0].executionId }]);
    expect(pending[0]).not.toHaveProperty('originChannelId');
    expect(pending[0]).not.toHaveProperty('originClientId');
    expect(pending[0]).not.toHaveProperty('input');
    origin.respond({ id: requests[0].id, kind: 'approval', outcome: 'submitted', decision: 'allow' });
    await pendingTurn;
    other.respond({ id: requests[0].id, kind: 'approval', outcome: 'submitted', decision: 'deny' });
    expect(outcome).toEqual({ code: 'approved', source: 'user' });
    expect(capabilities!.approvals.getPending()).toEqual([]);
    await app.close();
  });

  it.each(['openai-responses', 'openai-chat-completions', 'anthropic-messages'] as const)('sends only the image approved by the originating Channel via %s', async (protocol) => {
    const names = ['main.png', 'detail.png'];
    const paths = names.map(name => join(agentHome, name));
    const images = await Promise.all(['#138acd', '#f0a844'].map(background => sharp({
      create: { width: 2, height: 3, channels: 3, background },
    }).png().toBuffer()));
    await Promise.all(paths.map((path, index) => writeFile(path, images[index]!)));
    const sessionId = randomUUID();
    await new SessionManager(agentHome).materializeSession({ sessionId, createdAt: Date.now() });
    const approvals: ApprovalRequest[] = [];
    const channel = createApprovalTestChannel('image-approval', { approvalRequests: approvals, autoDecision: null });
    const events: RuntimeEvent[] = [];
    type WireMessage = { content?: Array<{
      type: string;
      image_url?: string | { url: string };
      source?: { media_type: string; data: string };
    }> };
    const sent: Array<{
      tools: Array<{ name?: string; function?: { name: string } }>;
      input?: WireMessage[];
      messages?: WireMessage[];
    }> = [];
    const baseConfig = testApplicationConfig({ providerId: 'builtin', modelId: 'relay:test-model' });
    const builtin = baseConfig.llm.builtin;
    if (!builtin) throw new Error('Expected a builtin Provider fixture.');
    const app = await RuntimeApp.create({
      agentHome,
      loadedUnits: [channel.unit],
      applicationConfig: {
        ...baseConfig,
        llm: { ...baseConfig.llm, builtin: { sources: [{
          ...builtin.sources[0]!, models: [{ modelId: 'test-model', protocol }],
        }] } },
      },
      onEvent: event => events.push(event),
      dependencies: {
        getBuiltinContributionUnits: () => [createEnvironmentContribution({
          agentHome, webFetchEnabled: false, execEnabled: false,
        })],
        createBuiltinProviderUnit: config => createBuiltinLlmProviderUnit(config, {
          fetch: async (_input, init) => {
            sent.push(JSON.parse(String(init?.body)));
            if (protocol === 'anthropic-messages') {
              const first = sent.length === 1;
              const events = [
                { type: 'message_start', message: { model: 'test-model', usage: { input_tokens: 10 } } },
                ...(first ? names.flatMap((path, index) => [
                  { type: 'content_block_start', index, content_block: {
                    type: 'tool_use', id: `image-${index}`, name: 'read_image', input: {},
                  } },
                  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ input: { path } }) } },
                  { type: 'content_block_stop', index },
                ]) : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Only the detail image was available.' } }]),
                { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } },
                { type: 'message_stop' },
              ];
              return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
                headers: { 'content-type': 'text/event-stream' },
              });
            }
            if (protocol === 'openai-chat-completions') {
              const first = sent.length === 1;
              const delta = first ? {
                tool_calls: names.map((path, index) => ({
                  index, id: `image-${index}`, type: 'function',
                  function: { name: 'read_image', arguments: JSON.stringify({ input: { path } }) },
                })),
              } : { content: 'Only the detail image was available.' };
              const chunks = [
                { model: 'test-model', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] },
                { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
              ];
              return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
                headers: { 'content-type': 'text/event-stream' },
              });
            }
            const events = [
              { type: 'response.created', response: { model: 'test-model' } },
              ...(sent.length === 1
                ? names.map((path, index) => ({
                    type: 'response.output_item.done',
                    item: { type: 'function_call', call_id: `image-${index}`, name: 'read_image', arguments: JSON.stringify({ input: { path } }) },
                  }))
                : [{ type: 'response.output_text.delta', delta: 'Only the detail image was available.' }]),
              { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2 } } },
            ];
            return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        }),
      },
    });
    const running = channel.dispatch({
      sessionId, clientId: 'image-client',
      message: 'Use main.png as the environment reference and detail.png as extra detail.',
    });
    try {
      await vi.waitFor(() => expect(approvals).toHaveLength(2));
      expect(sent).toHaveLength(1);
      expect(sent[0]?.tools.map(tool => tool.name ?? tool.function?.name)).toContain('read_image');
      for (const [index, path] of paths.entries()) {
        const approval = approvals.find(item => item.callId === `image-${index}`);
        expect(approval).toMatchObject({
          toolName: 'read_image', originClientId: 'image-client',
          operations: [{ action: 'read', targets: [{ path, type: 'file' }] }],
        });
        channel.respond({
          id: approval!.id, kind: 'approval', outcome: 'submitted', decision: index === 0 ? 'deny' : 'allow',
        });
      }
      await running;
      expect(sent).toHaveLength(2);
      const pictured = (index: number) => (sent[index]?.input ?? sent[index]?.messages ?? [])
        .flatMap(item => Array.isArray(item.content) ? item.content : [])
        .filter(block => block.type === 'input_image' || block.type === 'image_url' || block.type === 'image')
        .map(block => block.source
          ? `data:${block.source.media_type};base64,${block.source.data}`
          : typeof block.image_url === 'string' ? block.image_url : block.image_url?.url);
      expect(pictured(0)).toEqual([]);
      expect(pictured(1)).toEqual([`data:image/png;base64,${images[1]!.toString('base64')}`]);
      expect(JSON.stringify(sent[1])).toContain('denied');
      expect(events).toContainEqual(expect.objectContaining({
        type: 'turn_end', outcome: 'completed', result: expect.objectContaining({ text: 'Only the detail image was available.' }),
      }));
    } finally {
      await app.close();
      await running;
    }
  });

  it.each(['none', 'unavailable', 'throwing'] as const)(
    'fails closed for no-Origin Approval when candidates are %s',
    async (candidate) => {
      const unavailable = createTestChannel('unavailable-approval');
      if (candidate === 'throwing') {
        unavailable.channel.interaction.sendInteractionRequest = () => { throw new Error('adapter failure'); };
      }
      let outcome: unknown;
      const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
        if (!params.approvalCapability || !params.signal) throw new Error('Missing Approval capability.');
        outcome = await requestApprovalForTest(params.approvalCapability, {
          callId: 'unavailable-call', toolName: 'demo_tool', id: randomUUID(), executionId: `execution-${'unavailable-call'}`, operations: [{ action: 'tool_call' as const, input: {} }],
          sessionId: params.sessionId, turnId: params.turnId,
        }, params.signal);
        return {
          text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
        };
      });
      const app = await RuntimeApp.create({
        agentHome,
        loadedUnits: candidate === 'none' ? [] : [unavailable.unit],
        applicationConfig: testApplicationConfig(),
        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run }) as never,
          createMemoryManager: async () => null,
        }),
      });
      await runRootTurnForTest(app, { sessionId: 'main', message: 'no origin', promptMode: 'full' });
      expect(outcome).toEqual({ code: 'approval_unavailable', message: expect.stringContaining('delivery_failed') });
      await app.close();
    },
  );

  it('does not deliver an already-settled no-Origin request after a synchronous decision', async () => {
    const firstRequests: ApprovalRequest[] = [];
    const secondRequests: ApprovalRequest[] = [];
    const first = createApprovalTestChannel('first-approval', { approvalRequests: firstRequests });
    const second = createApprovalTestChannel('second-approval', { approvalRequests: secondRequests });
    const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (!params.approvalCapability || !params.signal) throw new Error('Missing Approval capability.');
      const result = await requestApprovalForTest(params.approvalCapability, {
        callId: 'sync-call', toolName: 'demo_tool', id: randomUUID(), executionId: `execution-${'sync-call'}`, operations: [{ action: 'tool_call' as const, input: {} }],
        sessionId: params.sessionId, turnId: params.turnId,
      }, params.signal);
      expect(result).toEqual({ code: 'approved', source: 'user' });
      return {
        text: 'done', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0,
      };
    });
    const app = await RuntimeApp.create({
      agentHome, loadedUnits: [first.unit, second.unit],
      applicationConfig: testApplicationConfig(),
      dependencies: createTestDependencies({
        createAgentRunner: () => ({ run }) as never,
        createMemoryManager: async () => null,
      }),
    });
    await runRootTurnForTest(app, { sessionId: 'main', message: 'sync approval', promptMode: 'full' });
    expect(firstRequests).toHaveLength(1);
    expect(secondRequests).toEqual([]);
    await app.close();
  });

  it('CH-06 shutdown closes a pending approval before waiting for Turn convergence', async () => {
    const approvalRequests: ApprovalRequest[] = [];
    const approvalClosures: Array<{
      request: ApprovalRequest;
      result: ApprovalClosedResult;
    }> = [];

    const agentRunner = {
      run: vi.fn(async (params: RunParams): Promise<RunResult> => {
        if (!params.approvalCapability || !params.signal) {
          throw new Error('Approval capability is missing.');
        }
        const approval = await requestApprovalForTest(params.approvalCapability, {
            callId: 'demo-call',
            toolName: 'demo_tool',
            id: randomUUID(), executionId: `execution-${'demo-call'}`, operations: [{ action: 'tool_call' as const, input: {} }],
            turnId: params.turnId,
            sessionId: params.sessionId,
          }, params.signal);
        if (approval.code !== 'aborted') {
          throw new Error('approval unexpectedly settled without shutdown');
        }
        return {
          text: '',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      }),
    };
    const testChannel = createApprovalTestChannel('approval-shutdown-test', {
      approvalRequests,
      approvalClosures,
      autoDecision: null,
    });
    const app = await RuntimeApp.create({
      agentHome: agentHome,
      loadedUnits: [testChannel.unit],
      applicationConfig: testApplicationConfig(),

      dependencies: createTestDependencies({
        createAgentRunner: () => agentRunner as never,
        createMemoryManager: async () => null,
      }),
    });
    const dispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'wait for approval',
      clientId: 'client-1',
    });
    await vi.waitFor(() => {
      expect(approvalRequests).toHaveLength(1);
    });

    await expect(app.close('approval shutdown test')).resolves.toEqual(
      expect.objectContaining({ failed: [] }),
    );
    await dispatch;
    expect(approvalClosures).toEqual([
      {
        request: expect.objectContaining({
          toolName: 'demo_tool',
          originClientId: 'client-1',
        }),
        result: { code: 'aborted', message: 'Runtime shutdown.' },
      },
    ]);
  });

  // ── Abort（core-abort-spec.md §8） ──────────────────

  describe('abort', () => {
    // Run one Turn with an abortable hook; callers can customize runnerRun.
    async function makeAppWithRunner(runnerRun: (params: unknown) => Promise<RunResult>): Promise<RuntimeHandle> {
      const deps = createTestDependencies({
        createAgentRunner: () => ({ run: runnerRun }) as never,
        createMemoryManager: async () => null,
      });
      return RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: deps,
      });
    }

    // With no active Turn or queue, abortTurn reports no work and emits nothing.
    it('abortTurn: no active turn or queue returns { false, 0 } without emitting', async () => {
      const events: RuntimeEvent[] = [];
      const app = await makeAppWithRunner(async () => ({
        text: 'ok',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      }));
      await app.close();
      // Recreate the app to install the event collector through onEvent.
      const app2 = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({ createMemoryManager: async () => null }),
        onEvent: (e) => events.push(e),
      });

      const result = app2.application.abortTurn('no-such-session');
      expect(result).toEqual({ aborted: false, dropped: 0 });
      expect(events.find((e) => e.type === 'messages_dropped')).toBeUndefined();
      await app2.close();
    });

    // An active Turn with an empty queue reports aborted without a drop event.
    it('abortTurn: active turn with empty queue aborts the turn without emitting', async () => {
      const events: RuntimeEvent[] = [];
      const releaseRun = createDeferred<void>();
      let capturedSignal: AbortSignal | undefined;

      const runnerRun = vi.fn(async (params: { signal?: AbortSignal }): Promise<RunResult> => {
        capturedSignal = params.signal;
        await releaseRun.promise;
        return {
          text: 'aborted',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });

      const app = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
        onEvent: (e) => events.push(e),
      });

      const turnPromise = runRootTurnForTest(app, { sessionId: 'main', message: 'go', promptMode: 'full' });

      // Wait until Runner receives the signal.
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());

      const abortResult = app.application.abortTurn('main');
      expect(abortResult).toEqual({ aborted: true, dropped: 0 });
      expect(capturedSignal!.aborted).toBe(true);
      expect(events.find((e) => e.type === 'messages_dropped')).toBeUndefined();

      // Release Runner and wait for Turn cleanup.
      releaseRun.resolve();
      await turnPromise;
      await app.close();
    });

    // With no active Turn, abortTurn clears the queue and emits messages_dropped.
    it('abortTurn: queued messages without an active turn clears the queue and emits messages_dropped', async () => {
      const events: RuntimeEvent[] = [];
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({ createMemoryManager: async () => null }),
        onEvent: (e) => events.push(e),
      });

      const scheduler = queueMessagesForTest(app, 'main', ['one', 'two', 'three']);

      const result = app.application.abortTurn('main');
      expect(result).toEqual({ aborted: false, dropped: 3 });

      // The queue is empty.
      expect(scheduler.pendingCount('main')).toBe(0);

      // A messages_dropped event was emitted.
      const dropEvent = events.find((e) => e.type === 'messages_dropped');
      expect(dropEvent).toBeDefined();
      expect(dropEvent).toMatchObject({
        type: 'messages_dropped',
        sessionId: 'main',
        reason: 'abort',
        dropped: 3,
      });

      await app.close();
    });

    it.each([
      { scenario: 'persists and presents a Root Abort from turn_start', abortOnStart: true, failsIndependently: false },
      { scenario: 'persists and presents a Root Abort during model resolution', abortOnStart: false, failsIndependently: false },
      { scenario: 'preserves an unrelated model resolution failure during Root Abort', abortOnStart: false, failsIndependently: true },
    ])('$scenario without entering the Runner', async ({ abortOnStart, failsIndependently }) => {
      const catalogStarted = createDeferred<void>();
      const releaseCatalog = createDeferred<void>();
      const runnerRun = vi.fn();
      const resolveModel = vi.fn(() => { throw new Error('Cancelled model must not resolve'); });
      const sessions = new SessionManager(agentHome);
      const runtimeEvents: RuntimeEvent[] = [];
      let abortResult: ReturnType<RuntimeApp['abortTurn']> | undefined;
      const { channel, unit, dispatch } = createTestChannel('pre-run-abort');
      const send = vi.spyOn(channel, 'send');
      const app = await RuntimeApp.create({
        agentHome,
        loadedUnits: [unit],
        applicationConfig: testApplicationConfig(),
        onEvent: event => {
          runtimeEvents.push(event);
          if (abortOnStart && event.type === 'turn_start') {
            abortResult = app.application.abortTurn(event.sessionId);
          }
        },
        dependencies: createTestDependencies({
          createSessionManager: () => sessions,
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createBuiltinProviderUnit: () => createTestProviderUnit([{
            id: 'test',
            protocol: 'test',
            async getModelCatalog() {
              catalogStarted.resolve();
              await releaseCatalog.promise;
              if (failsIndependently) throw new Error('model catalog unavailable');
              return { models: [{ modelId: 'test-model' }], resolveModel };
            },
            resolveConnection: () => ({ ok: true, connection: { endpointId: 'test' } }),
          }]),
        }),
      });
      const { sessionId } = await app.application.createSession();
      const request = dispatch({ sessionId, message: 'cancel before execution' });
      const settled = Promise.allSettled([request]);
      try {
        if (!abortOnStart) {
          await catalogStarted.promise;
          abortResult = app.application.abortTurn(sessionId);
        }
        releaseCatalog.resolve();
        const outcomes = await settled;
        expect(abortResult).toEqual({ aborted: true, dropped: 0 });
        const events = send.mock.calls.map(([event]) => event);
        expect(sessions.getMessages(sessionId)).toEqual([]);
        expect(runnerRun).not.toHaveBeenCalled();
        expect(resolveModel).not.toHaveBeenCalled();
        if (failsIndependently) {
          expect(outcomes).toEqual([{
            status: 'rejected', reason: expect.objectContaining({ message: 'model catalog unavailable' }),
          }]);
          expect(events.map(event => event.type)).toEqual(['user_message']);
          expect(sessions.getAsyncToolRecords(sessionId)).toEqual([]);
          expect(runtimeEvents.filter(event => event.type === 'turn_end')).toEqual([
            expect.objectContaining({ outcome: 'failed' }),
          ]);
          return;
        }

        expect(outcomes).toEqual([{ status: 'fulfilled', value: undefined }]);
        const message = events.find(event => event.type === 'user_message');
        const start = events.find(event => event.type === 'run_start');
        if (!message || !start) throw new Error('Missing Channel message or Turn identity.');
        expect(start).toMatchObject({ sessionId, originMessageId: message.messageId });
        expect(events.map(event => event.type)).toEqual(['user_message', 'run_start', 'run_end']);
        expect(events[2]).toMatchObject({
          sessionId, turnId: start.turnId, requestId: start.requestId,
          result: { stopReason: 'aborted', toolRounds: 0 },
        });
        expect(runtimeEvents.filter(event => event.type === 'turn_end')).toEqual([
          expect.objectContaining({ turnId: start.turnId, requestId: start.requestId, outcome: 'aborted' }),
        ]);
        expect(sessions.getAsyncToolRecords(sessionId)).toEqual([
          expect.objectContaining({ type: 'turn_aborted', turnId: start.turnId }),
        ]);
      } finally {
        releaseCatalog.resolve();
        await settled;
        await app.close();
      }
    });

    // Public Channel path aborts the active Turn and drops queued messages once.
    it('CH-09 aborts an active public Channel turn and drops its queued message exactly once', async () => {
      const events: RuntimeEvent[] = [];
      const releaseRun = createDeferred<void>();
      let capturedSignal: AbortSignal | undefined;

      const runnerRun = vi.fn(async (params: { signal?: AbortSignal }): Promise<RunResult> => {
        capturedSignal = params.signal;
        await releaseRun.promise;
        return {
          text: 'aborted',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });

      const testChannel = createTestChannel('public-abort-test');
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
        onEvent: (e) => events.push(e),
      });
      const firstDispatch = testChannel.dispatch({
        sessionId: 'main',
        message: 'active',
        clientId: 'client-1',
      });
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());

      await testChannel.dispatch({
        sessionId: 'main',
        message: 'queued',
        clientId: 'client-2',
      });
      expect(runnerRun).toHaveBeenCalledTimes(1);

      const result = app.application.abortTurn('main');
      expect(result).toEqual({ aborted: true, dropped: 1 });
      expect(capturedSignal!.aborted).toBe(true);
      expect(events.filter((e) => e.type === 'messages_dropped')).toEqual([
        expect.objectContaining({ sessionId: 'main', reason: 'abort', dropped: 1 }),
      ]);

      releaseRun.resolve();
      await firstDispatch;
      expect(runnerRun).toHaveBeenCalledTimes(1);
      expect(events.filter((e) => e.type === 'turn_start')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1);
      await app.close();
    });

    it('CH-09 drops unclaimed FIFO input on abort and emits correlated cancellation', async () => {
      const events: RuntimeEvent[] = [];
      const agentEvents: AgentEvent[] = [];
      const releaseRun = createDeferred<void>();
      let capturedSignal: AbortSignal | undefined;

      const runnerRun = vi.fn(async (params: {
        message: string;
        signal?: AbortSignal;
      }): Promise<RunResult> => {
        if (params.message === 'active') {
          capturedSignal = params.signal;
          await releaseRun.promise;
          return {
            text: 'aborted',
            content: [],
            stopReason: 'aborted',
            usage: { inputTokens: 0, outputTokens: 0 },
            toolRounds: 0,
          };
        }

        return {
          text: 'next',
          content: [{ type: 'text', text: 'next' }],
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 },
          toolRounds: 0,
        };
      });

      const testChannel = createTestChannel('steering-abort-test');
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(undefined, {
          steeringEnabled: true,
        }),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
        onEvent: (event) => events.push(event),
        onAgentEvent: (event) => agentEvents.push(event),
      });
      const firstDispatch = testChannel.dispatch({
        sessionId: 'main',
        message: 'active',
        clientId: 'client-1',
      });
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());

      await testChannel.dispatch({
        sessionId: 'main',
        message: 'unread steering',
        clientId: 'client-2',
      });
      expect(agentEvents).toContainEqual(
        expect.objectContaining({
          type: 'user_message',
          content: 'unread steering',
        }),
      );

      expect(app.application.abortTurn('main')).toEqual({ aborted: true, dropped: 1 });
      expect(events.filter((event) => event.type === 'messages_dropped')).toEqual([
        expect.objectContaining({ sessionId: 'main', reason: 'abort', dropped: 1 }),
      ]);
      expect(agentEvents).toContainEqual(expect.objectContaining({
        type: 'request_end',
        outcome: 'cancelled',
        reason: 'abort_queue_drop',
      }));

      releaseRun.resolve();
      await firstDispatch;
      await testChannel.dispatch({
        sessionId: 'main',
        message: 'next root',
        clientId: 'client-3',
      });

      expect(runnerRun).toHaveBeenCalledTimes(2);
      await app.close();
    });

    // Cross-Session isolation leaves another Session's queue untouched.
    it('abortTurn: cross-session isolation — sk1 abort does not touch sk2 queue', async () => {
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({ createMemoryManager: async () => null }),
      });

      const scheduler = queueMessagesForTest(app, 'sk1', ['one']);
      queueMessagesForTest(app, 'sk2', ['two', 'three']);

      const result = app.application.abortTurn('sk1');
      expect(result).toEqual({ aborted: false, dropped: 1 });
      expect(scheduler.pendingCount('sk1')).toBe(0);
      expect(scheduler.pendingCount('sk2')).toBe(2);

      await app.close();
    });

    // A new Turn defensively clears a manually seeded stale controller.
    it('stale controller defense: pre-existing entry is cleared on new turn', async () => {
      const runnerRun = vi.fn(async (): Promise<RunResult> => ({
        text: 'ok',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      }));

      const app = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
      });

      const activeAborts = (app.application as any).activeAborts as Map<string, AbortController>;
      const staleController = new AbortController();
      activeAborts.set('main', staleController);

      await runRootTurnForTest(app, { sessionId: 'main', message: 'hi', promptMode: 'full' });

      // Both the stale and newly registered controllers are gone after the Turn.
      expect(activeAborts.has('main')).toBe(false);

      await app.close();
    });

    // safeEmit prevents subscriber failures from escaping the API.
    it('safeEmit: throwing subscriber does not break abortTurn contract', async () => {
      // Allow startup events and throw only for messages_dropped to model a
      // runtime subscriber defect.
      let armed = false;
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({ createMemoryManager: async () => null }),
        onEvent: (e) => {
          if (armed && e.type === 'messages_dropped') {
            throw new Error('subscriber boom');
          }
        },
      });
      armed = true;

      const scheduler = queueMessagesForTest(app, 'main', ['one']);

      // The API does not throw and returns the actual state.
      const result = app.application.abortTurn('main');
      expect(result).toEqual({ aborted: false, dropped: 1 });
      expect(scheduler.pendingCount('main')).toBe(0);

      await app.close();
    });

    // CH-08 aborts the active Turn before convergence; queued work never starts.
    it('CH-08 shutdown aborts the active turn, waits for it, and does not start queued work', async () => {
      const releaseRun = createDeferred<void>();
      const deadlineDriver = new ManualDeadlineDriver();
      let capturedSignal: AbortSignal | undefined;

      const runnerRun = vi.fn(async (params: { signal?: AbortSignal }): Promise<RunResult> => {
        capturedSignal = params.signal;
        // Return after signal.aborted to model a responsive Turn.
        await new Promise<void>((resolve) => {
          const check = () => {
            if (params.signal?.aborted) resolve();
          };
          params.signal?.addEventListener('abort', check);
          check();
        });
        await releaseRun.promise;
        return {
          text: 'aborted',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });

      const testChannel = createTestChannel('shutdown-queue-test');
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        deadlineDriver,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
      });
      const firstDispatch = testChannel.dispatch({
        sessionId: 'main',
        message: 'active',
        clientId: 'client-1',
      });
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());
      await testChannel.dispatch({
        sessionId: 'main',
        message: 'queued',
        clientId: 'client-2',
      });
      expect(runnerRun).toHaveBeenCalledTimes(1);

      const closePromise = app.close();
      let closeSettled = false;
      void closePromise.then(() => {
        closeSettled = true;
      });

      // Graceful shutdown does not abort early; convergence starts after its deadline.
      await Promise.resolve();
      expect(capturedSignal!.aborted).toBe(false);
      deadlineDriver.advanceBy(30_000);
      await vi.waitFor(() => expect(capturedSignal!.aborted).toBe(true));
      await Promise.resolve();
      expect(closeSettled).toBe(false);

      releaseRun.resolve();
      await Promise.all([firstDispatch, closePromise]);
      expect(runnerRun).toHaveBeenCalledTimes(1);
    });

    // Shutdown timing uses the monotonic manual deadline without wall-clock sleeps.
    it('shutdown deadline: responsive signal path aborts after graceful drain and converges', async () => {
      let capturedSignal: AbortSignal | undefined;
      const deadlineDriver = new ManualDeadlineDriver();
      const runnerRun = vi.fn(async (params: { signal?: AbortSignal }): Promise<RunResult> => {
        capturedSignal = params.signal;
        await new Promise<void>((resolve) => {
          if (params.signal?.aborted) return resolve();
          params.signal?.addEventListener('abort', () => resolve());
        });
        return {
          text: 'aborted',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });

      const app = await RuntimeApp.create({
        agentHome: agentHome,
        deadlineDriver,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
      });

      const turnPromise = runRootTurnForTest(app, { sessionId: 'main', message: 'go', promptMode: 'full' });
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());

      const closePromise = app.close();
      await Promise.resolve();
      expect(capturedSignal!.aborted).toBe(false);
      deadlineDriver.advanceBy(30_000);
      await vi.waitFor(() => expect(capturedSignal!.aborted).toBe(true));
      const [, report] = await Promise.all([turnPromise, closePromise]);
      expect(report.outcome).toBe('completed');
    });

    it('queued abort seals one request_end without a turnId', async () => {
      const releaseRun = createDeferred<void>();
      const agentEvents: AgentEvent[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const testChannel = createTestChannel('queued-abort-terminal');
      testChannel.channel.send = (event) => { agentEvents.push(event); };
      const runnerRun = vi.fn(async (): Promise<RunResult> => {
        await releaseRun.promise;
        return {
          text: 'done',
          content: [],
          stopReason: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        onEvent: (event) => runtimeEvents.push(event),
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: () => ({ run: runnerRun }) as never,
          createMemoryManager: async () => null,
        }),
      });

      const active = testChannel.dispatch({ sessionId: 'main', message: 'active' });
      await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));
      await testChannel.dispatch({ sessionId: 'main', message: 'queued' });

      expect(app.application.abortTurn('main')).toEqual({ aborted: true, dropped: 1 });
      await vi.waitFor(() => expect(agentEvents.filter((event) => event.type === 'request_end')).toHaveLength(1));
      const agentTerminal = agentEvents.find((event) => event.type === 'request_end');
      expect(agentTerminal).toMatchObject({
        outcome: 'cancelled',
        reason: 'abort_queue_drop',
      });
      expect('turnId' in agentTerminal!).toBe(false);
      expect(runtimeEvents.filter((event) => event.type === 'request_end')).toHaveLength(1);

      releaseRun.resolve();
      await active;
      await app.close();
    });

    it.each(['settles', 'does not settle'] as const)(
      'reports shutdown when a yielded execution %s',
      async (outcome) => {
        const deadlineDriver = new ManualDeadlineDriver();
        const cancelled = createDeferred<void>();
        const work = createDeferred<ToolExecutionOutput>();
        const closed = vi.fn(async () => {});
        const shutdownProcesses = vi.fn(async () => {});
        let registry!: SessionExecutions;
        const app = await RuntimeApp.create({
          agentHome,
          deadlineDriver,
          applicationConfig: testApplicationConfig(),
          dependencies: createTestDependencies({
            managedProcessLifecycle: {
              cleanupSession: vi.fn(async () => undefined),
              shutdown: shutdownProcesses,
            },
            createSessionManager: () => ({
              sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
              getSubagentPresentationRoute: vi.fn(),
              initialize: vi.fn(async () => undefined),
              close: closed,
              getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
              prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
              appendToolExecutionAccepted: vi.fn(async () => {}),
              appendToolExecutionTerminal: vi.fn(async () => {}),
            }) as never,
            createAgentRunner: (config) => {
              if (!config.sessionExecutions) throw new Error('Missing execution registry.');
              registry = config.sessionExecutions;
              return {
                async run(params: RunParams): Promise<RunResult> {
                  if (!params.signal || !params.retainExecutionGeneration) {
                    throw new Error('Missing execution generation binding.');
                  }
                  const framework = new DefaultAsyncToolExecutionFramework({
                    sessionManager: config.sessionManager, sessionExecutions: registry,
                    reportDetachedFailure: vi.fn(),
                    createExecutionId: () => 'shutdown-yielded',
                  });
                  await framework.submit({
                    callId: 'call', toolName: 'demo', unitId: 'demo', input: {}, yieldAfterMs: 0,
                    execute: async (_input, context) => {
                      context.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
                      return work.promise;
                    },
                  }, {
                    sessionId: params.sessionId, turnId: params.turnId, subagentDepth: 0,
                    signal: params.signal, retainGeneration: params.retainExecutionGeneration,
                  });
                  await framework.waitForNextEvent(new AbortController().signal);
                  framework.releaseTurn();
                  return {
                    text: 'done', content: [], stopReason: 'end_turn',
                    usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 1,
                  };
                },
              } as never;
            },
          }),
        });

        try {
          await runRootTurnForTest(app, { sessionId: 'main', message: 'start', promptMode: 'full' });
          await expect(app.application.deleteSession('main')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
          const closing = app.close('test shutdown');
          await vi.waitFor(() => expect(deadlineDriver.pendingCount).toBeGreaterThan(0));
          deadlineDriver.advanceBy(30_000);
          await cancelled.promise;
          expect(closed).not.toHaveBeenCalled();

          if (outcome === 'settles') {
            work.resolve({ outcome: 'success', content: 'done' });
            await expect(closing).resolves.toMatchObject({ outcome: 'completed' });
            expect(registry.get('shutdown-yielded')).toBeUndefined();
            expect(registry.isCompletionSuppressed('main', 'shutdown-yielded')).toBe(true);
            expect(closed).toHaveBeenCalledOnce();
            expect(shutdownProcesses).toHaveBeenCalledOnce();
          } else {
            await vi.waitFor(() => expect(deadlineDriver.pendingCount).toBeGreaterThan(0));
            deadlineDriver.advanceBy(10_000);
            await expect(closing).resolves.toMatchObject({
              outcome: 'deadline-exhausted',
              residuals: expect.arrayContaining([
                expect.objectContaining({
                  phase: 'shutdown-abort-convergence',
                  message: expect.stringContaining('shutdown-yielded'),
                }),
                expect.objectContaining({ phase: 'session-cleanup' }),
                expect.objectContaining({ phase: 'managed-process-cleanup' }),
              ]),
              turns: expect.objectContaining({ protectedGenerations: [1] }),
            });
            expect(closed).not.toHaveBeenCalled();
            expect(shutdownProcesses).not.toHaveBeenCalled();
            work.resolve({ outcome: 'success', content: 'late' });
            await vi.waitFor(() => expect(registry.get('shutdown-yielded')).toBeUndefined());
            expect(registry.isCompletionSuppressed('main', 'shutdown-yielded')).toBe(true);
          }
        } finally {
          work.resolve({ outcome: 'success', content: 'cleanup' });
          registry?.retire('shutdown-yielded');
          deadlineDriver.advanceBy(60_000);
          await app.close();
        }
      },
    );

    it('nonresponsive Root seals once, preserves its pin, and ignores late success', async () => {
      const deadlineDriver = new ManualDeadlineDriver();
      const releaseRun = createDeferred<void>();
      const releaseTool = createDeferred<ToolExecutionOutput>();
      const runtimeEvents: RuntimeEvent[] = [];
      const agentEvents: AgentEvent[] = [];
      const testChannel = createTestChannel('nonconverged-root');
      const stop = vi.spyOn(testChannel.channel, 'stop');
      let registry!: SessionExecutions;
      let framework!: DefaultAsyncToolExecutionFramework;
      const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
        if (!params.signal || !params.retainExecutionGeneration) throw new Error('Missing Root context.');
        await framework.submit({
          callId: 'call', toolName: 'demo', unitId: 'demo', input: {}, yieldAfterMs: 0,
          execute: () => releaseTool.promise,
        }, {
          sessionId: params.sessionId, turnId: params.turnId, subagentDepth: 0,
          signal: params.signal, retainGeneration: params.retainExecutionGeneration,
        });
        await framework.waitForNextEvent(new AbortController().signal);
        framework.releaseTurn();
        await releaseRun.promise;
        return {
          text: 'late',
          content: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 0, outputTokens: 0 },
          toolRounds: 0,
        };
      });
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        deadlineDriver,
        onEvent: (event) => runtimeEvents.push(event),
        onAgentEvent: (event) => { agentEvents.push(event); },
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createSessionManager: () => ({
            sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
            getSubagentPresentationRoute: vi.fn(),
            initialize: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
            getPersistedSession: vi.fn((id: string) => sessionEntry(id)),
            prepareSessionWorkDirectory: vi.fn(async (id: string) => join(agentHome, 'work', id, 'files')),
            appendToolExecutionAccepted: vi.fn(async () => {}),
            appendToolExecutionTerminal: vi.fn(async () => {}),
          }) as never,
          createAgentRunner: config => {
            if (!config.sessionExecutions) throw new Error('Missing execution registry.');
            registry = config.sessionExecutions;
            framework = new DefaultAsyncToolExecutionFramework({
              sessionManager: config.sessionManager, sessionExecutions: registry,
              reportDetachedFailure: vi.fn(),
              createExecutionId: () => 'shutdown-background',
            });
            return { run: runnerRun } as never;
          },
          createMemoryManager: async () => null,
        }),
      });
      const caller = runRootTurnForTest(app, {
        requestId: 'request-nonconverged',
        turnId: 'turn-nonconverged',
        sessionId: 'main',
        message: 'hang',
        promptMode: 'full',
      });
      const callerSettlement = caller.then(
        () => 'resolved',
        (error: unknown) => error instanceof Error ? error.message : String(error),
      );
      await vi.waitFor(() => expect(registry.get('shutdown-background')?.yielded).toBe(true));

      const close = app.close('test shutdown');
      await vi.waitFor(() => expect(deadlineDriver.pendingCount).toBeGreaterThan(0));
      deadlineDriver.advanceBy(30_000);
      await vi.waitFor(() => expect(deadlineDriver.pendingCount).toBeGreaterThan(0));
      deadlineDriver.advanceBy(10_000);
      const report = await close;

      expect(await callerSettlement).toContain('did not converge during shutdown');
      expect(report.outcome).toBe('deadline-exhausted');
      expect(report.turns.nonconvergedRequestIds).toEqual(['request-nonconverged']);
      expect(report.turns.protectedGenerations).toEqual([1]);
      expect(report.instanceStops.skippedProtectedInstanceIds.length).toBeGreaterThan(0);
      expect(stop).not.toHaveBeenCalled();
      expect(messageSchedulerForTest(app).isRunning('main')).toBe(true);
      expect(Object.isFrozen(report)).toBe(true);
      expect(Object.isFrozen(report.residuals)).toBe(true);
      expect(agentEvents.filter(event => event.type === 'background_executions')).toEqual([
        expect.objectContaining({
          sessionId: 'main', turnId: 'turn-nonconverged', requestId: 'request-nonconverged', count: 1,
        }),
      ]);
      const sealedResidualCount = report.residuals.length;

      releaseTool.resolve({ outcome: 'success', content: 'late' });
      releaseRun.resolve();
      await vi.waitFor(() => {
        expect(app.application.getState().activeRunCount).toBe(0);
        expect(messageSchedulerForTest(app).isRunning('main')).toBe(false);
      });
      expect(runtimeEvents.filter((event) =>
        event.type === 'turn_end' && event.requestId === 'request-nonconverged')).toHaveLength(1);
      expect(agentEvents.filter(event => event.type === 'background_executions')).toHaveLength(1);
      expect(report.residuals).toHaveLength(sealedResidualCount);
      expect(stop).not.toHaveBeenCalled();
    });

    it('nonresponsive terminal Fanout exhausts the shared budget and returns a frozen report', async () => {
      const deadlineDriver = new ManualDeadlineDriver();
      const never = new Promise<void>(() => undefined);
      const testChannel = createTestChannel('nonresponsive-fanout');
      testChannel.channel.send = (event) => event.type === 'run_end' ? never : undefined;
      const runResult: RunResult = {
        text: 'done',
        content: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
        toolRounds: 0,
      };
      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        deadlineDriver,
        applicationConfig: testApplicationConfig(),

        dependencies: createTestDependencies({
          createAgentRunner: (config) => ({
            run: async (params: RunParams) => {
              config.onEvent?.({
                type: 'run_end',
                requestId: params.requestId ?? params.turnId,
                sessionId: params.sessionId,
                turnId: params.turnId,
                result: runResult,
              });
              return runResult;
            },
          }) as never,
          createMemoryManager: async () => null,
        }),
      });
      await runRootTurnForTest(app, {
        requestId: 'request-fanout',
        sessionId: 'main',
        message: 'done',
        promptMode: 'full',
      });

      const close = app.close();
      await vi.waitFor(() => expect(deadlineDriver.pendingCount).toBeGreaterThan(0));
      deadlineDriver.advanceBy(60_000);
      const report = await close;

      expect(report.outcome).toBe('deadline-exhausted');
      expect(report.residuals.some((entry) => entry.owner === 'fanout')).toBe(true);
      expect(Object.isFrozen(report)).toBe(true);
      expect(Object.isFrozen(report.instanceStops.pendingInstanceIds)).toBe(true);
    });

    it('queries actual Channel approval acceptance without creating a user request', async () => {
      const approvalRequests: ApprovalRequest[] = [];
      const testChannel = createApprovalTestChannel('not-interactive', { approvalRequests });
      const accepts = vi.fn(() => false);
      testChannel.channel.interaction.canAcceptApproval = accepts;
      const run = vi.fn(async (params: RunParams): Promise<RunResult> => {
        expect(params.canRequestToolApproval?.()).toBe(false);
        return { text: 'ok', content: [], stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 }, toolRounds: 0 };
      });
      const app = await RuntimeApp.create({
        agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(),
        dependencies: createTestDependencies({ createAgentRunner: () => ({ run }) as never }),
      });
      try {
        await runRootTurnForTest(app, { sessionId: 'main', message: 'synthetic', promptMode: 'none' });
        expect(accepts).toHaveBeenCalledTimes(1);
        expect(approvalRequests).toEqual([]);
      } finally {
        await app.close();
      }
    });

    it('accepts Manual and Smart without applied Sandbox and rejects Allow All', async () => {
      const testChannel = createTestChannel('permission-validation-test');
      const bind = vi.fn<NonNullable<Channel['bindRuntimeCapabilities']>>();
      testChannel.channel.bindRuntimeCapabilities = bind;
      const app = await RuntimeApp.create({
        agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: testApplicationConfig(),
        dependencies: createTestDependencies(),
      });
      try {
        const { validatePermissionMode } = bind.mock.calls[0]![0].chatSessions;
        validatePermissionMode('manual');
        validatePermissionMode('smart');
        const { sessionId } = await app.application.createSession();
        app.application.setSessionPermissionMode({ sessionId, mode: 'smart' });
        expect(app.application.getSessionPermissionMode(sessionId).mode).toBe('smart');
        expect(() => validatePermissionMode('allow_all'))
          .toThrow(expect.objectContaining({ code: 'SANDBOX_REQUIRED' }));
        expect(() => app.application.setSessionPermissionMode({ sessionId, mode: 'allow_all' }))
          .toThrow(expect.objectContaining({
            code: 'SANDBOX_REQUIRED',
            message: 'Sandbox is required.',
          }));
        expect(app.application.getSessionPermissionMode(sessionId).mode).toBe('smart');
        await expect(app.application.createSession({ permissionMode: 'allow_all' }))
          .rejects.toThrow('Sandbox is required.');
        const smartSession = await app.application.createSession({ permissionMode: 'smart' });
        expect(app.application.getSessionPermissionMode(smartSession.sessionId).mode).toBe('smart');
      } finally {
        await app.close();
      }
    });

    it('accepts Smart using applied Sandbox without changing configuration', async () => {
      const configuration = testApplicationConfig();
      const app = await RuntimeApp.create({
        agentHome,
        applicationConfig: {
          ...configuration,
          agents: {
            ...configuration.agents,
            sandbox: { mode: 'strict', network: 'none', read: [], write: [], deny: [] },
          },
        },
        dependencies: createTestDependencies(),
      });
      try {
        const { sessionId } = await app.application.createSession({ permissionMode: 'smart' });
        expect(app.application.getSessionPermissionMode(sessionId).mode).toBe('smart');
        expect(configuration.agents.sandbox).toBeUndefined();
      } finally {
        await app.close();
      }
    });

    // Channel activation receives unified Catalog, Abort, and Session capabilities.
    it('bindRuntimeCapabilities injects current Catalog, abort, and Session commands', async () => {
      let capturedCapabilities: ChannelRuntimeCapabilities | undefined;
      const testChannel = createTestChannel('runtime-capabilities-test');
      (testChannel.channel as Channel).bindRuntimeCapabilities = (capabilities) => {
        capturedCapabilities = capabilities;
      };

      const app = await RuntimeApp.create({
        agentHome: agentHome,
        loadedUnits: [testChannel.unit],
        applicationConfig: {
          ...testApplicationConfig(),
          agents: {
            ...testApplicationConfig().agents,
            sandbox: { mode: 'strict', network: 'none', read: [], write: [], deny: [] },
          },
        },
        dependencies: createTestDependencies({ createMemoryManager: async () => null }),
      });

      expect(capturedCapabilities).toBeDefined();
      expect((await capturedCapabilities!.modelCatalog.getSnapshot())).toMatchObject({
        generation: 1,
        defaultSelection: {
          state: 'available',
          reference: { providerId: 'test', modelId: 'test-model' },
        },
      });
      expect(Object.isFrozen(capturedCapabilities)).toBe(true);
      expect(Object.isFrozen(capturedCapabilities!.modelCatalog)).toBe(true);
      expect(Object.isFrozen(capturedCapabilities!.abort)).toBe(true);
      expect(Object.isFrozen(capturedCapabilities!.chatSessions)).toBe(true);
      expect(Object.isFrozen(capturedCapabilities!.sessionObservation)).toBe(true);
      expect(capturedCapabilities!.settings).toBe(app.application.settings);
      expect(await capturedCapabilities!.settings.execute({ requestId: 'load', action: 'load', input: {} }))
        .toMatchObject({ ok: false, error: { code: 'settings_unavailable' } });

      const created = await capturedCapabilities!.chatSessions.createSession();
      expect(created.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(created.permission).toMatchObject({
        sessionId: created.sessionId,
        mode: 'manual',
      });
      expect(capturedCapabilities!.chatSessions.getPermissionMode(created.sessionId))
        .toEqual(created.permission);

      const permissionChanges: unknown[] = [];
      const unsubscribe = capturedCapabilities!.chatSessions.onPermissionModeChanged((state) => {
        permissionChanges.push(state);
      });
      const elevated = capturedCapabilities!.chatSessions.setPermissionMode({
        sessionId: created.sessionId,
        mode: 'allow_all',
        originClientId: 'test-client',
      });
      expect(elevated).toMatchObject({
        sessionId: created.sessionId,
        mode: 'allow_all',
        changedByClientId: 'test-client',
      });
      expect(permissionChanges).toEqual([elevated]);
      unsubscribe();
      capturedCapabilities!.chatSessions.setPermissionMode({
        sessionId: created.sessionId,
        mode: 'manual',
      });
      expect(permissionChanges).toEqual([elevated]);

      const elevatedAtCreation = await capturedCapabilities!.chatSessions.createSession({
        permissionMode: 'allow_all',
        originClientId: 'test-client',
      });
      expect(elevatedAtCreation.permission).toMatchObject({
        sessionId: elevatedAtCreation.sessionId,
        mode: 'allow_all',
        changedByClientId: 'test-client',
      });
      const deletionChanges: unknown[] = [];
      const unsubscribeDeletion = capturedCapabilities!.chatSessions.onPermissionModeChanged((state) => {
        deletionChanges.push(state);
      });
      await capturedCapabilities!.chatSessions.deleteSession(elevatedAtCreation.sessionId);
      expect(deletionChanges).toEqual([
        expect.objectContaining({
          sessionId: elevatedAtCreation.sessionId,
          mode: 'manual',
        }),
      ]);
      unsubscribeDeletion();

      const scheduler = queueMessagesForTest(app, 'sk-with-queue', ['one', 'two']);

      // querySessionsNeedingAbort includes the queued Session.
      const sessions = capturedCapabilities!.abort.querySessionsNeedingAbort();
      expect(sessions).toContain('sk-with-queue');

      // Triggering abort through the hook clears the queue and returns the count.
      const result = capturedCapabilities!.abort.abortTurn('sk-with-queue');
      expect(result).toEqual({ aborted: false, dropped: 2 });
      expect(scheduler.pendingCount('sk-with-queue')).toBe(0);

      capturedCapabilities!.chatSessions.setPermissionMode({
        sessionId: created.sessionId,
        mode: 'allow_all',
      });
      await app.close();
      expect(capturedCapabilities!.chatSessions.getPermissionMode(created.sessionId)).toMatchObject({
        sessionId: created.sessionId,
        mode: 'manual',
      });
    });
  });
});

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestChannel(id: string): {
  channel: Channel;
  unit: LoadedRuntimeUnit;
  dispatch(req: ChannelRunRequest): Promise<void>;
} {
  let handler: ((req: ChannelRunRequest) => Promise<void>) | undefined;
  const completion = createDeferred<ChannelCompletion>();
  const channel: Channel = {
    id,
    completion: completion.promise,
    interaction: {
      sendInteractionRequest: () => ({ status: 'unavailable', reason: 'delivery_failed' }),
      sendInteractionClosed() {},
      onInteractionResponse() {},
    },
    send() {
      // no-op for tests
    },
    onMessage(nextHandler) {
      handler = nextHandler;
    },
    async start() {
      // no-op for tests
    },
    async stop() {
      completion.resolve({ outcome: 'closed', reason: 'stopped' });
    },
  };

  return {
    channel,
    unit: channelUnit(channel),
    async dispatch(req: ChannelRunRequest) {
      if (!handler) {
        throw new Error('message handler was not registered');
      }
      await handler(req);
    },
  };
}

function createApprovalTestChannel(
  id: string,
  options: {
    approvalRequests: ApprovalRequest[];
    approvalClosures?: Array<{
      request: ApprovalRequest;
      result: ApprovalClosedResult;
    }>;
    autoDecision?: ApprovalDecision | null;
  },
): {
  channel: Channel;
  unit: LoadedRuntimeUnit;
  dispatch(req: ChannelRunRequest): Promise<void>;
  respond(response: TurnInteractionResponse): void;
} {
  let handler: ((req: ChannelRunRequest) => Promise<void>) | undefined;
  let interactionResponseHandler: Parameters<NonNullable<Channel['interaction']>['onInteractionResponse']>[0] | undefined;
  const autoDecision = options.autoDecision === undefined ? 'allow' : options.autoDecision;
  const completion = createDeferred<ChannelCompletion>();
  const channel: Channel = {
    id,
    completion: completion.promise,
    send() {
      // no-op for tests
    },
    onMessage(nextHandler) {
      handler = nextHandler;
    },
    async start() {
      // no-op for tests
    },
    async stop() {
      completion.resolve({ outcome: 'closed', reason: 'stopped' });
    },
    interaction: {
      sendInteractionRequest(request) {
        if (request.kind !== 'approval') {
          return { status: 'unavailable', reason: 'delivery_failed' };
        }
        options.approvalRequests.push(request);
        if (autoDecision) {
          interactionResponseHandler?.({
            id: request.id,
            kind: 'approval',
            outcome: 'submitted',
            decision: autoDecision,
          });
        }
        return { status: 'accepted' };
      },
      sendInteractionClosed(request, result) {
        if (request.kind !== 'approval') return;
        options.approvalClosures?.push({ request, result });
      },
      onInteractionResponse(nextHandler) {
        interactionResponseHandler = nextHandler;
      },
    },
  };

  return {
    channel,
    unit: channelUnit(channel),
    respond(response) {
      if (!interactionResponseHandler) throw new Error('interaction handler was not registered');
      interactionResponseHandler(response);
    },
    async dispatch(req: ChannelRunRequest) {
      if (!handler) {
        throw new Error('message handler was not registered');
      }
      await handler(req);
    },
  };
}

function channelUnit(channel: Channel): LoadedRuntimeUnit {
  return createLoadedRuntimeUnit({
    registration: {
    id: `builtin-test-channel-${channel.id}`,
    source: 'builtin',
    register(api) {
      api.registerChannel({ id: channel.id, create: () => channel });
    },
    },
    required: false,
  });
}

function createTestDependencies(
  overrides: Partial<RuntimeDependencies> = {},
): Partial<RuntimeDependencies> {
  const builtinTool: Tool = {
    name: 'demo_tool',
    description: 'Demo tool',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { outcome: 'success', content: 'ok' };
    },
  };

  return {
    createBuiltinProviderUnit: () => createTestProviderUnit([{
      id: 'test',
      protocol: 'test',
      getModelCatalog: async () => ({ models: [
        {
          modelId: 'test-model',
          displayName: 'Test Model',
          capabilities: {
            reasoning: {
              thinking: ['off'],
              efforts: ['high', 'low'],
            },
          },
        },
        { modelId: 'parent-model' },
      ], resolveModel: (modelId, connection) => ({
        ok: true,
        descriptor: { invocationPort: unusedInvocationPort,
          identity: { providerId: 'test', modelId },
          protocol: 'test',
          connection,
          facts: {
            effectiveContextLimit: 200_000,
            maximumOutputTokens: 8192,
            toolUse: true,
            mediaKinds: ['image'],
            reasoning: {
              thinking: ['off'],
              efforts: ['high', 'low'],
            },
          },
        },
      }),  }),

      resolveConnection: () => ({ ok: true, connection: { endpointId: 'test' } }),

    }]),
    createSessionManager: (agentHome) => ({
      sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
      getSubagentPresentationRoute: vi.fn(),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      getPersistedSession: vi.fn((sessionId: string) => sessionEntry(sessionId)),
      registerPreparingSubagentSession: vi.fn(),
      prepareSessionWorkDirectory: vi.fn(async (sessionId: string) => join(agentHome, 'work', sessionId, 'files')),
      clearPreparingSubagentSession: vi.fn(),
      createTransientSubagentTranscript: vi.fn(async () => {}),
      retainTransientSubagentTranscript: vi.fn(async () => {}),
      beginSubagentPresentation: vi.fn(async () => {}),
      endSubagentPresentation: vi.fn(async () => {}),
      clearSubagentPresentation: vi.fn(),
    }) as never,
    createMemoryManager: async () => null,
    createSystemPromptBuilder: () => ({ build: () => 'SYSTEM_PROMPT' }) as never,
    createAgentRunner: () => ({
      run: async () => ({
        text: 'ok',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolRounds: 0,
      }),
    }) as never,
    getBuiltinContributionUnits: () => [builtinUnit(builtinTool)],
    createSandboxCommandRunner: async () => () => {
      throw new Error('RuntimeApp test fixture does not run sandboxed commands.');
    },
    ...overrides,
  };
}

function createTestProviderUnit(
  providers: readonly ProviderProjectionEntry[],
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

function builtinUnit(tool: Tool): RuntimeContributionUnit {
  return {
    id: `builtin-test-${tool.name}`,
    source: 'builtin',
    register(api) {
      api.registerTool(tool);
    },
  };
}

function sessionEntry(sessionId: string) {
  return { sessionId, createdAt: 1, updatedAt: 1 };
}