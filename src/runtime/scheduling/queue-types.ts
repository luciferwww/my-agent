import type { ChannelRuntimeBinding } from '../../core/channel/index.js';
import type {
  ReasoningPreference,
  ResolvedReasoningPolicy,
} from '../../core/model-invocation/index.js';
import type { CanonicalModelIdentity } from '../../core/model-resolution/index.js';
import type { ContentBlock } from '../../core/session/types.js';
import type { HostTaskCompletion } from '../../core/tools/execution.js';

export type MessageRouteContext = {
  originChannel?: ChannelRuntimeBinding;
  originClientId?: string;
};

/**
 * Minimal accepted Channel message retained until claim or standalone launch.
 */
export type QueuedUserMessage = {
  requestId: string;
  sessionId: string;
  message: string | ContentBlock[];
  modelReference?: CanonicalModelIdentity;
  reasoningPreference?: ReasoningPreference;
  reasoningPolicy: ResolvedReasoningPolicy;
  inputTokenLimit?: number;
  routeContext?: MessageRouteContext;
  /**
   * UUID emitted with `user_message`; later binding events correlate the
   * accepted message with its actual Turn.
   */
  originMessageId: string;
};

export type QueuedHostMessage = {
  kind: 'host';
  sessionId: string;
  completion: HostTaskCompletion;
};

export type QueuedSessionMessage = QueuedUserMessage | QueuedHostMessage;
