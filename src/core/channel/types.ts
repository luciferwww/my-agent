import type { ApprovalResult } from '../approval/index.js';
import type {
  SessionPermissionMode,
  SessionPermissionState,
} from '../approval/index.js';
import type {
  ModelReference,
  ReasoningCapabilities,
} from '../model-resolution/index.js';
import type { AgentEvent } from '../runner/types.js';
import type { ReasoningPreference } from '../model-invocation/index.js';
import type { SessionErrorCode } from '../session/index.js';
import type { ResolvedSession, SessionHistoryPage, SessionHistoryQuery } from '../session/index.js';
import type { SettingsCapability } from '../settings/index.js';
import type { SupportedImageMime } from '../media/constants.js';
import type {
  AuthorizationResult,
  ToolAuthorizationOperation,
} from '../tools/operation-authorization.js';

export type { ApprovalResult } from '../approval/index.js';

export type ChannelOperationErrorCode =
  | 'ATTACHMENT_REJECTED'
  | 'ATTACHMENT_UNAVAILABLE'
  | 'REQUEST_INVALID'
  | SessionErrorCode;

export class ChannelOperationError extends Error {
  constructor(
    readonly code: ChannelOperationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChannelOperationError';
  }
}

export type InboundContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
        data: string;
      };
    };

export interface ChannelRunRequest {
  sessionId: string;
  message: string | InboundContentBlock[];
  modelReference?: ModelReference;
  reasoning?: ReasoningPreference;
  clientId?: string;
}

export type TurnInteractionKind = 'approval' | 'select';

export interface TurnInteractionOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface TurnInteractionRequestBase<K extends TurnInteractionKind> {
  id: string;
  kind: K;
  sessionId: string;
  turnId: string;
  originClientId?: string;
}

export interface ApprovalInteractionRequest extends ApprovalRequest {
  readonly kind: 'approval';
}

export interface SelectInteractionRequest
  extends TurnInteractionRequestBase<'select'> {
  title?: string;
  message?: string;
  options: TurnInteractionOption[];
  initialValue?: string;
}

export type TurnInteractionRequest = ApprovalInteractionRequest | SelectInteractionRequest;
export type TurnInteractionOutcome = 'submitted' | 'cancelled' | 'aborted';

interface TurnInteractionResponseBase<K extends TurnInteractionKind> {
  id: string;
  kind: K;
  outcome: TurnInteractionOutcome;
}

export type ApprovalInteractionResponse =
  | (TurnInteractionResponseBase<'approval'> & {
      outcome: 'submitted';
      decision: ApprovalDecision;
    })
  | (TurnInteractionResponseBase<'approval'> & {
      outcome: 'cancelled' | 'aborted';
    });

export type SelectInteractionResponse =
  | (TurnInteractionResponseBase<'select'> & {
      outcome: 'submitted';
      value: string;
    })
  | (TurnInteractionResponseBase<'select'> & {
      outcome: 'cancelled' | 'aborted';
    });

export type TurnInteractionResponse = ApprovalInteractionResponse | SelectInteractionResponse;

export interface ApprovalRequestView {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly executionId: string;
  readonly toolName: string;
  readonly operations: readonly ToolAuthorizationOperation[];
  readonly summary: string;
  readonly reason?: string;
}

export type ApprovalRequestedEvent =
  & { readonly type: 'approval_requested' }
  & ApprovalRequestView;

export interface ApprovalClosedEvent {
  readonly type: 'approval_closed';
  readonly id: string;
  readonly result: AuthorizationResult;
}

export interface ApprovalRequest extends ApprovalRequestView {
  readonly originChannelId?: string;
  readonly originClientId?: string;
}

export type ApprovalDecision = 'allow' | 'deny';

export interface ApprovalRequestOptions {
  request: Omit<ApprovalRequest, 'id'> & { readonly id?: string };
  signal: AbortSignal;
}

export type ApprovalClosedResult = ApprovalResult;

export type ApprovalDeliveryResult =
  | { status: 'accepted' }
  | { status: 'unavailable'; reason: 'origin_missing' | 'delivery_failed' };

export interface ModelCatalogEntry {
  readonly modelId: string;
  readonly displayName: string;
  readonly capabilities?: {
    readonly toolUse?: boolean;
    readonly mediaKinds?: readonly string[];
    readonly reasoning?: ReasoningCapabilities;
  };
}

export interface ProviderCatalogEntry {
  readonly providerId: string;
  readonly displayName: string;
  readonly models: readonly ModelCatalogEntry[];
}

export type DefaultModelSelection =
  | Readonly<{ state: 'unset' }>
  | Readonly<{ state: 'available'; reference: ModelReference }>
  | Readonly<{
      state: 'unavailable';
      reference: ModelReference;
      reason: 'provider_unregistered' | 'model_rejected';
    }>;

export interface ModelCatalogSnapshot {
  readonly generation: number;
  readonly defaultSelection: DefaultModelSelection;
  readonly providers: readonly ProviderCatalogEntry[];
}

export interface ModelCatalogQuery {
  getSnapshot(signal?: AbortSignal): Promise<ModelCatalogSnapshot>;
}

export interface TurnAbortCapability {
  querySessionsNeedingAbort(): string[];
  abortTurn(sessionId: string): { aborted: boolean; dropped: number };
}

/** Channel capability for allocating a server Session ID without persisting it. */
export interface ChatSessionEntry {
  readonly sessionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly title?: string;
  readonly archivedAt?: number;
  readonly forkedFromSessionId?: string;
}

export interface ChatSessionCapability {
  createSession(input?: {
    permissionMode?: SessionPermissionMode;
    originClientId?: string;
  }): Promise<{ sessionId: string; permission: SessionPermissionState }>;
  listSessions(input?: { archived?: boolean }): Promise<ChatSessionEntry[]>;
  renameSession(sessionId: string, title: string | null): Promise<ChatSessionEntry>;
  archiveSession(sessionId: string): Promise<ChatSessionEntry>;
  unarchiveSession(sessionId: string): Promise<ChatSessionEntry>;
  deleteSession(sessionId: string): Promise<void>;
  forkSession(sessionId: string, entryId?: string): Promise<ChatSessionEntry>;
  getPermissionMode(sessionId: string): SessionPermissionState;
  setPermissionMode(input: {
    sessionId: string;
    mode: SessionPermissionMode;
    originClientId?: string;
  }): SessionPermissionState;
  onPermissionModeChanged(
    handler: (state: SessionPermissionState) => void,
  ): () => void;
}

export interface SessionAttachmentReadQuery {
  readonly sessionId: string;
  readonly entryId: string;
  readonly attachmentId: string;
}

export interface SessionAttachmentReadResult {
  readonly mediaType: SupportedImageMime;
  readonly bytes: Uint8Array;
}

export interface SessionArtifactRead {
  readonly mediaType: SupportedImageMime;
  readonly byteLength: number;
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly signal: AbortSignal;
}

export interface SessionObservationCapability {
  resolveSession(sessionId: string): Promise<ResolvedSession>;
  getHistory(query: SessionHistoryQuery): Promise<SessionHistoryPage>;
  readAttachment?(query: SessionAttachmentReadQuery): Promise<SessionAttachmentReadResult>;
  withArtifactRead?(
    query: SessionAttachmentReadQuery,
    signal: AbortSignal,
    consume: (read: SessionArtifactRead) => Promise<void>,
  ): Promise<void>;
}

export interface ChannelRuntimeCapabilities {
  readonly settings: SettingsCapability;
  readonly modelCatalog: ModelCatalogQuery;
  readonly abort: TurnAbortCapability;
  readonly chatSessions: ChatSessionCapability;
  readonly sessionObservation: SessionObservationCapability;
  readonly approvals: {
    getPending(sessionId?: string): readonly ApprovalRequestView[];
  };
}

export interface ChannelInteractionTransport {
  canAcceptApproval?(request: Pick<ApprovalRequest, 'originChannelId'>): boolean;
  sendInteractionRequest(request: TurnInteractionRequest): ApprovalDeliveryResult;
  sendInteractionClosed(request: TurnInteractionRequest, result: ApprovalClosedResult): void;
  onInteractionResponse(handler: (response: TurnInteractionResponse) => void): void;
}

export type ChannelCompletion =
  | {
      readonly outcome: 'closed';
      readonly reason: 'input_closed' | 'transport_closed' | 'stopped';
    }
  | {
      readonly outcome: 'failed';
      readonly phase: 'startup' | 'runtime' | 'shutdown';
      readonly error: Error;
    };

export interface ChannelEventRouting {
  readonly rootTurnId: string;
  readonly ancestorSessionIds: readonly string[];
}

export interface ChannelInstance {
  readonly id: string;
  readonly completion: Promise<ChannelCompletion>;
  send(event: AgentEvent, routing?: ChannelEventRouting): void | Promise<void>;
  onMessage(handler: (request: ChannelRunRequest) => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly interaction: ChannelInteractionTransport;
  bindRuntimeCapabilities?(capabilities: ChannelRuntimeCapabilities): void;
}

/** Existing adapter-facing name; this is the same core-owned contract. */
export type Channel = ChannelInstance;
export type ChannelInteractionAdapter = ChannelInteractionTransport;

export interface ChannelContribution {
  readonly id: string;
  create(): ChannelInstance;
}

export interface ChannelRuntimeInteraction {
  canAcceptApproval?(request: Pick<ApprovalRequest, 'originChannelId'>): boolean;
  sendInteractionRequest(request: TurnInteractionRequest): ApprovalDeliveryResult;
  sendInteractionClosed(request: TurnInteractionRequest, result: ApprovalClosedResult): void;
}

export interface ChannelRuntimeBinding {
  readonly id: string;
  send(event: AgentEvent, routing?: ChannelEventRouting): void | Promise<void>;
  readonly interaction: ChannelRuntimeInteraction;
}

export interface ChannelProjection {
  readonly bindings: readonly ChannelRuntimeBinding[];
  resolve(id: string): ChannelRuntimeBinding | undefined;
}

export interface ChannelCompletionObserver {
  waitForChannelCompletion(id: string): Promise<ChannelCompletion>;
}

export interface ChannelRuntimeHost {
  onMessage(binding: ChannelRuntimeBinding, request: ChannelRunRequest): Promise<void>;
  onInteractionResponse(binding: ChannelRuntimeBinding, response: TurnInteractionResponse): void;
  readonly capabilities: Omit<ChannelRuntimeCapabilities, 'approvals'> & {
    readonly approvals: {
      getPending(sessionId?: string): readonly ApprovalRequest[];
    };
  };
}
