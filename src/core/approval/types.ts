import type {
  AuthorizationResult,
  ToolAuthorizationOperation,
} from '../tools/operation-authorization.js';

export type ApprovalResult = AuthorizationResult;

export interface CurrentCallApprovalCapability {
  request(
    request: {
      readonly id: string;
      readonly callId: string;
      readonly executionId: string;
      readonly toolName: string;
      readonly operations: readonly ToolAuthorizationOperation[];
      readonly sessionId: string;
      readonly turnId: string;
      readonly reason?: string;
    },
    signal: AbortSignal,
  ): Promise<ApprovalResult>;
  complete(
    requestId: string,
    result: ApprovalResult,
    beforeComplete?: (result: ApprovalResult) => void,
  ): boolean;
}

export type SessionPermissionMode = 'manual' | 'smart' | 'allow_all';

export interface ToolAuthorizationMetadata {
  readonly source: 'tool_policy' | 'user' | 'session_allow_all'
    | 'smart_rule' | 'smart_reviewer';
  readonly reason?: string;
}

export interface SessionPermissionState {
  readonly sessionId: string;
  readonly mode: SessionPermissionMode;
  readonly changedAt: number;
  readonly changedByClientId?: string;
}
