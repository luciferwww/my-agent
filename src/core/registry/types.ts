import type { ModelReference, ProviderProjectionEntry } from '../model-resolution/index.js';
import type { ChannelContribution, ChannelProjection } from '../channel/index.js';
import type {
  ApplicationToolPolicy,
  Tool,
  ToolCapabilities,
  ToolDefinition,
} from '../tools/types.js';
import type { CompiledToolInputValidator } from '../tools/portable-schema.js';
import type {
  HookHandlerMap,
  HookName,
} from '../runner/hooks/types.js';

export type ContributionSource = 'builtin' | 'external';

export interface HookContribution<K extends HookName = HookName> {
  readonly id: string;
  readonly hookName: K;
  readonly priority?: number;
  readonly handler: HookHandlerMap[K];
}

export interface ExtensionRegistrationApi {
  registerProvider(provider: ProviderProjectionEntry): void;
  registerTool(tool: Tool): void;
  registerHook<K extends HookName>(contribution: HookContribution<K>): void;
  registerChannel(contribution: ChannelContribution): void;
}

export interface RuntimeContributionUnit {
  readonly id: string;
  readonly source: ContributionSource;
  /** Deterministic external acquisition key. Builtins use their stable id. */
  readonly orderKey?: string;
  register(api: ExtensionRegistrationApi): void;
}

export interface ResolvedTool {
  readonly unitId: string;
  readonly definition: ToolDefinition;
  readonly validator: CompiledToolInputValidator;
  readonly capabilities?: ToolCapabilities;
  readonly execute: Tool['execute'];
}

export interface ToolProjection {
  readonly definitions: readonly ToolDefinition[];
  resolve(name: string): ResolvedTool | undefined;
  visibleDefinitions(policy: ApplicationToolPolicy): readonly ToolDefinition[];
}

export interface HookBinding<K extends HookName = HookName> {
  readonly unitId: string;
  readonly contributionId: string;
  readonly hookName: K;
  readonly priority: number;
  readonly handler: HookHandlerMap[K];
}

export interface HookProjection {
  readonly beforeToolCall: readonly HookBinding<'before_tool_call'>[];
  readonly afterToolCall: readonly HookBinding<'after_tool_call'>[];
  readonly beforeCompaction: readonly HookBinding<'before_compaction'>[];
  readonly afterCompaction: readonly HookBinding<'after_compaction'>[];
}

export interface RegistryStartupDiagnostic {
  readonly unitId: string;
  readonly source: ContributionSource;
  readonly code:
    | 'UNIT_INVALID'
    | 'UNIT_CONFLICT'
    | 'CHANNEL_CREATE_FAILED'
    | 'CHANNEL_START_FAILED'
    | 'CHANNEL_ROLLBACK_FAILED';
  readonly contributionId?: string;
  readonly phase?: 'create' | 'start' | 'rollback';
  readonly message: string;
}

export interface RegistryUnitProvenance {
  readonly unitId: string;
  readonly instanceId: string;
  readonly source: ContributionSource;
  readonly orderKey: string;
  readonly dependencies: readonly string[];
}

export interface RegistrySnapshot {
  readonly generation: number;
  readonly defaultModel?: ModelReference;
  readonly units: readonly RegistryUnitProvenance[];
  readonly providers: readonly ProviderProjectionEntry[];
  readonly tools: ToolProjection;
  readonly hooks: HookProjection;
  readonly channels: ChannelProjection;
  readonly diagnostics: readonly RegistryStartupDiagnostic[];
}
