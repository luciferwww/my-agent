import { join } from 'node:path';
import {
  createDefaultAgentConfig,
  resolveAgentConfig,
  resolveMemoryConfig,
} from '../../platform/config/index.js';
import { DEFAULT_RUNNER_CONFIG } from '../../core/runner/config.js';
import {
  SessionExecutions,
  ToolExecutionRuntimeState,
} from '../../core/runner/index.js';
import type { AppConfig } from '../../platform/config/types.js';
import {
  ConsoleAdapter,
  DEFAULT_LOGGER_CONFIG,
  FileAdapter,
  Logger,
} from '../../platform/logger/index.js';
import type { LogAdapter } from '../../platform/logger/index.js';
import type { MemoryManager } from '../../core/memory/index.js';
import type { SessionManager } from '../../core/session/index.js';
import { UserPromptBuilder } from '../../core/prompt/index.js';
import { ensureAgentContext, loadAgentDefinitions, loadContextFiles } from '../../core/agent-context/index.js';
import { classifyRuntimeError } from '../errors.js';
import type { RuntimeAppOptions, RuntimeBootstrapResult, RuntimeDependencies, RuntimeEvent } from '../types.js';
import type { RuntimeDeadlineDriver } from '../runtime-deadline.js';
import { DEFAULT_MAX_SUBAGENT_DEPTH } from '../../core/subagent/index.js';

const log = Logger.get('RuntimeBootstrap');

export async function bootstrapRuntime(
  options: RuntimeAppOptions,
  deps: RuntimeDependencies,
  cleanupDeadline: {
    readonly driver: RuntimeDeadlineDriver;
    readonly timeoutMs: number;
    readonly onCleanupCompleted?: (converged: boolean) => void;
  },
): Promise<RuntimeBootstrapResult> {
  const startedAt = Date.now();
  let loggerConfigured = false;
  let memoryManager: MemoryManager | null = null;
  let sessionManager: SessionManager | undefined;
  log.info('bootstrap start', {
    agentHome: options.agentHome,
    agentId: options.agentId,
  });
  emit(options.onEvent, {
    type: 'app_start',
    agentHome: options.agentHome,
  });

  try {
    const applicationConfig = deepFreeze(structuredClone(
      options.startupContext?.configuration.application
      ?? options.applicationConfig
      ?? {
        llm: {},
        agents: {
          ...DEFAULT_RUNNER_CONFIG,
          maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH,
          memory: resolveMemoryConfig(),
          defaults: createDefaultAgentConfig(),
          list: [],
        },
        logger: DEFAULT_LOGGER_CONFIG,
      },
    ));
    const appConfig: AppConfig = {
      agentHome: options.agentHome,
      llm: applicationConfig.llm,
      agents: applicationConfig.agents,
      logger: applicationConfig.logger,
    };

    const adapters: LogAdapter[] = [new FileAdapter({
      dir: join(options.agentHome, 'logs'),
      ...(appConfig.logger.file?.minLevel !== undefined
        ? { minLevel: appConfig.logger.file.minLevel } : {}),
    })];
    if (options.consoleLogging !== false) {
      const consoleMin = appConfig.logger.console?.minLevel;
      adapters.push(new ConsoleAdapter(consoleMin ? { minLevel: consoleMin } : {}));
    }
    await Logger.configure({
      adapters,
      minLevel: appConfig.logger.minLevel ?? DEFAULT_LOGGER_CONFIG.minLevel,
    });
    loggerConfigured = true;
    log.debug('logger configured', {
      minLevel: appConfig.logger.minLevel ?? DEFAULT_LOGGER_CONFIG.minLevel,
      adapters: adapters.map((a) => a.constructor.name),
    });

    const resolvedConfig = resolveAgentConfig(appConfig, {
      agentId: options.agentId,
      envOverrides: options.envOverrides,
      cliOverrides: options.cliOverrides,
    });

    const acquisition = options.startupContext === undefined
      ? undefined
      : await deps.acquireExtensions({
          extensionsDir: join(options.startupContext.installDir, 'extensions'),
          extensionsConfig: options.startupContext.configuration.extensions,
          environment: options.startupContext.environment,
        });

    await ensureAgentContext(options.agentHome);

    const agentDefinitions = await loadAgentDefinitions(options.agentHome, {
      maxFileChars: resolvedConfig.context.maxFileChars,
      maxTotalChars: resolvedConfig.context.maxTotalChars,
    });
    for (const diagnostic of agentDefinitions.diagnostics) {
      log.warn('Agent definition diagnostic', { ...diagnostic });
    }

    const contextFiles = await loadContextFiles(options.agentHome, {
      mode: 'full',
      maxFileChars: resolvedConfig.context.maxFileChars,
      maxTotalChars: resolvedConfig.context.maxTotalChars,
    });
    log.debug('context files loaded', {
      fileCount: contextFiles.length,
    });

    sessionManager = deps.createSessionManager(options.agentHome, {
      toolResultHeadChars: resolvedConfig.compaction.toolResultHeadChars,
      toolResultTailChars: resolvedConfig.compaction.toolResultTailChars,
    });
    await sessionManager.initialize();
    const systemPromptBuilder = deps.createSystemPromptBuilder();
    const userPromptBuilder = new UserPromptBuilder();

    try {
      memoryManager = await deps.createMemoryManager({
        agentHome: options.agentHome,
        enabled: appConfig.agents.memory.enabled,
        embedding: appConfig.agents.memory.embedding,
        chunking: appConfig.agents.memory.chunking,
        search: appConfig.agents.memory.search,
      });
      if (memoryManager) {
        log.info('memory manager ready', { agentHome: options.agentHome });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('memory init failed, continuing without memory', { error: message });
      emit(options.onEvent, {
        type: 'warning',
        info: {
          ...classifyRuntimeError('startup', error),
          code: 'MEMORY_INIT_FAILED',
          severity: 'recoverable',
        },
      });
    }

    const sessionExecutions = new SessionExecutions();
    // Keep slots, quarantine, and disabled units scoped to this Runtime instance
    // instead of the process-global fallback shared by standalone AgentRunners.
    const toolExecutionRuntimeState = new ToolExecutionRuntimeState();
    const agentRunner = deps.createAgentRunner({
      sessionManager,
      sessionExecutions,
      toolExecutionRuntimeState,
      onEvent: options.onAgentEvent,
    });

    const state = {
      phase: 'ready' as const,
      startedAt,
      readyAt: Date.now(),
      activeRunCount: 0,
      contextVersion: 1,
    };

    log.info('bootstrap complete', {
      durationMs: Date.now() - startedAt,
      memoryEnabled: memoryManager !== null,
      contextFiles: contextFiles.length,
    });

    return {
      resources: {
        appConfig,
        runnerConfig: {
          steeringEnabled: appConfig.agents.steeringEnabled,
          ...(appConfig.agents.maxLlmCallsPerTurn === undefined
            ? {}
            : { maxLlmCallsPerTurn: appConfig.agents.maxLlmCallsPerTurn }),
        },
        resolvedConfig,
        agentHome: options.agentHome,
        sessionManager,
        sessionExecutions,
        memoryManager,
        systemPromptBuilder,
        userPromptBuilder,
        contextFiles,
        agentDefinitions,
        agentRunner,
        managedProcessLifecycle: deps.managedProcessLifecycle,
      },
      state,
      dependencies: deps,
      acquiredUnits: acquisition?.loadedUnits ?? Object.freeze([]),
      ...(acquisition === undefined ? {} : {
        extensionMetadata: Object.freeze({
          discovery: acquisition.discovery,
          diagnostics: acquisition.diagnostics,
        }),
      }),
    };
  } catch (error) {
    const info = classifyRuntimeError('startup', error);
    log.error('bootstrap failed', {
      code: info.code,
      message: info.message,
    });
    emit(options.onEvent, { type: 'error', info });
    let converged = true;
    const deadline = cleanupDeadline.driver.now() + cleanupDeadline.timeoutMs;
    const initializedSessionManager = sessionManager;
    const initializedMemoryManager = memoryManager;
    const cleanups: readonly [string, (() => void | Promise<void>) | undefined][] = [
      ['sessionManager', initializedSessionManager ? () => initializedSessionManager.close() : undefined],
      ['memoryManager', initializedMemoryManager ? () => initializedMemoryManager.close() : undefined],
      ['logger', loggerConfigured ? () => Logger.close() : undefined],
    ];
    for (const [resource, cleanup] of cleanups) {
      if (!cleanup) continue;
      const result = cleanupDeadline.driver.now() >= deadline
        ? { outcome: 'deadline-exhausted' as const }
        : await cleanupDeadline.driver.race(Promise.resolve().then(cleanup), deadline);
      if (result.outcome !== 'completed') {
        converged = false;
        log.warn('Resource cleanup after bootstrap failure did not complete', {
          resource,
          outcome: result.outcome,
          ...(result.outcome === 'failed' ? { error: result.message } : {}),
        });
      }
    }
    cleanupDeadline.onCleanupCompleted?.(converged);
    throw error;
  }
}

function emit(onEvent: RuntimeAppOptions['onEvent'], event: RuntimeEvent): void {
  onEvent?.(event);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}