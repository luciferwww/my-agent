export type {
  ExtensionLoadContext,
  ExtensionLogger,
  ExternalExtensionModule,
} from './contracts.js';
export { ChannelOperationError, isChannelOperationError } from '../../core/channel/index.js';
export { ATTACHMENT_RAW_MAX_BYTES } from '../../core/media/constants.js';
export { sniffImage } from '../../core/media/image-metadata.js';
export type {
  AgentEvent,
  ApprovalClosedResult,
  ApprovalDecision,
  ApprovalInteractionRequest,
  ApprovalRequest,
  ApprovalRequestView,
  ApprovalRequestedEvent,
  ApprovalClosedEvent,
  Channel,
  ChannelCompletion,
  ChannelInteractionAdapter,
  ChannelOperationErrorCode,
  ChannelSandboxMode,
  ChannelRunRequest,
  ChannelRuntimeCapabilities,
  ChannelEventRouting,
  InboundContentBlock,
  ModelCatalogSnapshot,
  SandboxRuntimeCapability,
  SessionPermissionMode,
  SessionPermissionState,
  TurnInteractionResponse,
} from '../../core/channel/index.js';
export type {
  SettingsActionRequest,
  SettingsActionResult,
  SettingsCapability,
} from '../../core/settings/index.js';
export type {
  ProviderConnection,
  ProviderModelFacts,
  ProviderProjectionEntry,
  ProviderModelSnapshot,
  ProviderCatalogBudgetFacts,
  ProviderCatalogModel,
  ProviderModelResult,
  ReasoningCapabilities,
} from '../../core/model-resolution/index.js';
export {
  ModelInvocationError,
  toModelInvocationError,
} from '../../core/model-invocation/index.js';
export type {
  ChatContentBlock,
  ChatMessage,
  AssistantInvocation,
  InvocationSource,
  InvocationUsage,
  ModelInvocationDiagnostics,
  ModelInvocationFailureCategory,
  ModelInvocationPort,
  ModelInvocationRequest,
  ModelInvocationResponse,
  ModelInvocationStructuralErrorV1,
  ModelStreamEvent,
  PresentationContentBlock,
  PresentationThinkingBlock,
  ProviderReplayState,
  ReasoningPreference,
  ReplayJsonValue,
  ResolvedReasoningPolicy,
  ExplicitThinkingEffort,
  ThinkingCompletion,
  ThinkingContentBlock,
  ThinkingEffort,
  ThinkingSwitch,
  TokenUsage,
} from '../../core/model-invocation/index.js';
export {
  ModelStreamCollector,
  projectContentForPresentation,
  projectThinkingText,
} from '../../core/model-invocation/index.js';
export {
  TOOL_AUTHORIZATION_REQUEST_SCHEMA,
  ToolAuthorizationError,
} from '../../core/tools/index.js';
export type {
  AuthorizationResult,
  AuthorizationSource,
  ExecAuthorizationOperation,
  FileWriteChange,
  ReadAuthorizationOperation,
  ReadTarget,
  Tool,
  ToolCapabilities,
  ToolAuthorizationErrorCode,
  ToolAuthorizationOperation,
  ToolAuthorizationRequest,
  ToolCall,
  ToolCallAuthorizationOperation,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionOutput,
  ToolSnapshotProvider,
  WebFetchAuthorizationOperation,
  WriteAuthorizationOperation,
} from '../../core/tools/index.js';
export type { ExtensionRegistrationApi } from '../../core/registry/index.js';
export { createLoadedRuntimeUnit } from '../../runtime/composition/runtime-unit.js';
export type {
  LoadedRuntimeUnit,
  RuntimeUnitInstance,
} from '../../runtime/composition/runtime-unit.js';
export { projectApprovalRequest } from '../../core/channel/index.js';