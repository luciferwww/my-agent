import type { ToolAuthorizationMetadata } from '../approval/index.js';
import type { TokenUsage } from '../model-invocation/index.js';

export interface ValidatedToolAuthorizationCall {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly unitId: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export type ToolAuthorizationAssessment = {
  readonly isCurrent: () => boolean;
} & (
  | { readonly kind: 'allow'; readonly authorization: ToolAuthorizationMetadata }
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
