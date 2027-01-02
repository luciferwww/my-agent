export { ChannelOperationError, isChannelOperationError } from './types.js';
import type { ApprovalRequestView } from './types.js';

export function projectApprovalRequest(request: ApprovalRequestView): ApprovalRequestView {
  return {
    id: request.id, sessionId: request.sessionId, turnId: request.turnId,
    callId: request.callId, executionId: request.executionId,
    toolName: request.toolName, operations: structuredClone(request.operations),
    summary: request.summary,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
  };
}

export type {
  SessionPermissionMode,
  SessionPermissionState,
} from '../approval/index.js';
export type { AgentEvent } from '../runner/types.js';
export type {
  SessionHistoryContentBlock,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionHistoryScope,
  SessionHistoryQuery,
} from '../session/index.js';
export type {
  ChannelOperationErrorCode,
  ChannelSandboxMode,
  ChannelRuntimeCapabilities,
  ChannelEventRouting,
  ApprovalClosedResult,
  ApprovalDecision,
  ApprovalDeliveryResult,
  ApprovalInteractionRequest,
  ApprovalInteractionResponse,
  ApprovalRequest,
  ApprovalRequestView,
  ApprovalRequestedEvent,
  ApprovalClosedEvent,
  ApprovalRequestOptions,
  ApprovalResult,
  Channel,
  ChannelCompletion,
  ChannelCompletionObserver,
  ChannelContribution,
  ChannelInstance,
  ChannelInteractionAdapter,
  ChannelInteractionTransport,
  ChannelProjection,
  ChannelRunRequest,
  ChannelRuntimeBinding,
  ChannelRuntimeHost,
  ChannelRuntimeInteraction,
  DefaultModelSelection,
  InboundContentBlock,
  ModelCatalogEntry,
  ModelCatalogQuery,
  ModelCatalogSnapshot,
  ProviderCatalogEntry,
  SelectInteractionRequest,
  SelectInteractionResponse,
  ChatSessionCapability,
  ChatSessionEntry,
  SandboxRuntimeCapability,
  SessionObservationCapability,
  TurnInteractionKind,
  TurnInteractionOption,
  TurnInteractionOutcome,
  TurnInteractionRequest,
  TurnInteractionResponse,
  TurnAbortCapability,
} from './types.js';
