import type { TokenUsage } from '../model-invocation/index.js';
import type { AuthorizationSource, ToolAuthorizationRequest } from './operation-authorization.js';

export interface ValidatedToolAuthorizationCall {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly unitId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly executionId: string;
  readonly operations: ToolAuthorizationRequest['operations'];
}

export type ToolAuthorizationAssessment = {
  readonly isCurrent: () => boolean;
} & (
  | { readonly kind: 'allow'; readonly authorization: { readonly source: AuthorizationSource; readonly reason?: string } }
  | { readonly kind: 'requires_approval'; readonly reason?: string }
  | { readonly kind: 'not_allowed'; readonly reason: string }
  | { readonly kind: 'review_failed'; readonly message: string }
  | { readonly kind: 'blocked'; readonly outcome: 'denied' | 'failed'; readonly reason: string }
);

export interface ReviewerUsage {
  readonly calls: number;
  readonly unknownUsageCalls: number;
  readonly usage: TokenUsage;
}

export interface ToolAuthorizationEvaluationPort {
  evaluate(
    call: ValidatedToolAuthorizationCall,
    signal: AbortSignal,
  ): Promise<ToolAuthorizationAssessment>;
  getReviewerUsage(): ReviewerUsage;
}

export interface ToolAuthorizationPort extends ToolAuthorizationEvaluationPort {
  authorize(
    call: Omit<ValidatedToolAuthorizationCall, 'operations'>,
    request: ToolAuthorizationRequest,
    signal: AbortSignal,
  ): Promise<void>;
}
