const TOOL_RESULT_PREVIEW_HEAD_LINES = 6;
const TOOL_RESULT_PREVIEW_TAIL_LINES = 4;
const LIVE_TOOL_OUTPUT_BYTES = 32 * 1024;
const outputEncoder = new TextEncoder();
const outputDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

type ToolOutputOutcome = 'success' | 'failed' | 'aborted' | 'outcome_unknown';

export interface ToolOutputPreview {
  readonly seq: number;
  readonly text: string;
  readonly incomplete: boolean;
}

export interface ToolCallGroup {
  id: string | number;
  readonly round: number;
  expanded: boolean;
}

export interface LlmCallBoundary {
  readonly turnId: string;
  readonly messageId?: string;
  readonly group: ToolCallGroup;
}

export interface ConversationSegment {
  id: string | number;
  messageId?: string;
  type: string;
  text?: string;
  status?: string;
  expanded?: boolean;
  resultExpanded?: boolean;
  resultContent?: string;
  outputPreview?: ToolOutputPreview;
  outputTerminal?: { readonly outcome: ToolOutputOutcome; readonly reason?: string };
  input?: unknown;
  name?: string;
  callId?: string;
  thinkingId?: string;
  executionId?: string;
  authorization?: unknown;
  isError?: boolean;
  subagentSessionId?: string;
  subagentStatus?: 'running' | 'terminal';
  subagentOutcome?: string;
  subagentExpanded?: boolean;
  toolGroup?: ToolCallGroup;
  approvals?: Array<PendingApproval & {
    status: string;
    result?: AuthorizationResult;
    expanded?: boolean;
  }>;
}

export interface ConversationItem {
  id: string | number;
  kind: string;
  label: string;
  timestamp: number;
  entryId?: string;
  turnId?: string | null;
  text?: string;
  isSteer?: boolean;
  isContinuation?: boolean;
  interrupted?: boolean;
  messageId?: string;
  segments?: ConversationSegment[];
  attachments?: Array<{
    id: string | number;
    previewUrl: string;
    name: string;
    sizeBytes: number;
    willResize: boolean;
  }>;
  attachmentSummaries?: Array<{
    type: string;
    mime?: string;
    bytes?: number;
  }>;
  reasoning?: {
    thinking?: string;
    effort?: string;
  };
}

export interface ConversationState {
  chatItems: ConversationItem[];
  historyItems?: ConversationItem[];
  turnMap: Record<string, ConversationItem>;
  activeTurnId: string | null;
  terminalTurnId?: string | null;
  isSending: boolean;
  subagentScopes?: Record<string, SubagentScope>;
  historyScopes?: SubagentScope[];
  llmCall?: LlmCallBoundary | null;
}

export interface ConversationPresentationState extends ConversationState {
  historyItems: ConversationItem[];
}

export type PendingApproval = ApprovalRequestView;

export interface AgentEvent {
  readonly type?: string;
  readonly turnId?: string;
  readonly callerSessionId?: string;
  readonly sessionId?: string;
  readonly originMessageId?: string;
  readonly originClientId?: string;
  readonly messageId?: string;
  readonly binding?: string;
  readonly text?: string;
  readonly seq?: number;
  readonly truncated?: boolean;
  readonly content?: string;
  readonly thinkingId?: string;
  readonly status?: string;
  readonly callId?: string;
  readonly executionId?: string;
  readonly authorization?: unknown;
  readonly name?: string;
  readonly input?: unknown;
  readonly round?: number;
  readonly requestId?: string;
  readonly reason?: string;
  readonly error?: string;
  readonly category?: string;
  readonly trigger?: string;
  readonly estimatedTokens?: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly droppedMessages?: number;
  readonly count?: number;
  readonly toolUseId?: string;
  readonly parentTurnId?: string;
  readonly parentToolUseId?: string;
  readonly outcome?: string;
  readonly subagentType?: string;
  readonly rootTurnId?: string;
  readonly ancestorSessionIds?: readonly string[];
  readonly originalChars?: number;
  readonly prunedChars?: number;
  readonly attachmentSummaries?: ConversationItem['attachmentSummaries'];
  readonly reasoning?: ConversationItem['reasoning'];
  readonly result?: {
    readonly status?: string;
    readonly content?: unknown;
    readonly stopReason?: string;
  };
}

export interface ConversationEffect {
  readonly type:
    | 'event'
    | 'protocol_error'
    | 'scroll'
    | 'sync_approvals'
    | 'refresh_history'
    | 'refresh_model_catalog';
  readonly title?: string;
  readonly detail?: string;
  readonly turnId?: string;
}

export interface ConversationContext {
  readonly clientId: string;
  readonly nextId: () => number;
  readonly now?: () => number;
}

export function resolveEventSessionId(
  event: AgentEvent,
  focusedSessionId: string,
): string {
  if (event.type === 'subagent_start' || event.type === 'subagent_end') {
    return event.callerSessionId || focusedSessionId;
  }
  return event.sessionId || event.callerSessionId || focusedSessionId;
}

export function appendConversationItem(
  state: ConversationState,
  fields: Partial<ConversationItem> & { kind: string; label: string },
  context: Pick<ConversationContext, 'nextId' | 'now'>,
): ConversationItem {
  if (fields.kind === 'user') clearTransientChatItems(state);
  const item: ConversationItem = {
    id: context.nextId(),
    timestamp: (context.now ?? Date.now)(),
    text: '',
    turnId: null,
    ...fields,
  };
  state.chatItems.push(item);
  return item;
}

export function applyAgentEvent(
  state: ConversationState,
  event: AgentEvent,
  context: ConversationContext,
): ConversationEffect[] {
  const effects: ConversationEffect[] = [];
  const pushEvent = (title: string, detail: string): void => {
    effects.push({ type: 'event', title, detail });
  };
  const protocolError = (detail: string): void => {
    effects.push({ type: 'protocol_error', detail });
  };
  const scroll = (): void => { effects.push({ type: 'scroll' }); };
  const now = context.now ?? Date.now;

  if (
    event.messageId !== undefined
    && (typeof event.messageId !== 'string' || !event.messageId.trim())
  ) {
    protocolError('Message identity must be a non-empty string');
    return effects;
  }

  switch (event.type) {
    case 'run_start':
      clearTransientChatItems(state);
      state.llmCall = null;
      state.terminalTurnId = null;
      state.isSending = false;
      state.activeTurnId = event.turnId ?? null;
      if (event.originMessageId) {
        const userItem = state.chatItems.find(
          item => item.kind === 'user' && item.messageId === event.originMessageId,
        );
        if (userItem) userItem.turnId = event.turnId;
      }

      pushEvent('run_start', `Turn ${event.turnId} started`);
      break;

    case 'text_delta':
      bindActiveTurn(state, event.turnId);
      collapseCompletedThinking(state, event.turnId);
      appendTextToTurn(state, event.turnId, event.text ?? '', context.nextId, now, event.messageId);
      scroll();
      break;

    case 'thinking_start': {
      bindActiveTurn(state, event.turnId);
      const turn = getOrCreateTurn(state, event.turnId, context.nextId, now);
      if (turn.segments!.some(segment => segment.thinkingId === event.thinkingId)) {
        protocolError(`Duplicate Thinking ${event.thinkingId}`);
        break;
      }
      turn.segments!.push({
        type: 'thinking',
        ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
        id: event.thinkingId ?? context.nextId(),
        thinkingId: event.thinkingId,
        text: '',
        status: 'running',
        expanded: true,
      });
      scroll();
      break;
    }

    case 'thinking_delta': {
      let segment = findThinking(state, event.turnId, event.thinkingId);
      if (!segment && event.messageId && event.thinkingId) {
        const turn = getOrCreateTurn(state, event.turnId, context.nextId, now);
        segment = {
          type: 'thinking', id: event.thinkingId, thinkingId: event.thinkingId,
          messageId: event.messageId, text: '', status: 'running', expanded: true,
        };
        turn.segments!.push(segment);
      }
      if (!segment) {
        protocolError(`Thinking delta has no start ${event.thinkingId}`);
        break;
      }
      segment.text = `${segment.text ?? ''}${event.text ?? ''}`;
      scroll();
      break;
    }

    case 'thinking_end': {
      const turn = getOrCreateTurn(state, event.turnId, context.nextId, now);
      let segment = findThinking(state, event.turnId, event.thinkingId);
      if (!segment && event.messageId && event.thinkingId) {
        segment = {
          type: 'thinking', id: event.thinkingId, thinkingId: event.thinkingId,
          messageId: event.messageId, text: '', expanded: true,
        };
        turn.segments!.push(segment);
      }
      if (!segment) {
        protocolError(`Thinking end has no start ${event.thinkingId}`);
        break;
      }
      if (!event.text) {
        turn.segments = turn.segments!.filter(candidate => candidate !== segment);
      } else {
        segment.text = event.text;
        segment.status = event.status;
        const followingSegments = turn.segments!.slice(turn.segments!.indexOf(segment) + 1);
        if (segment.status !== 'running' && followingSegments.some(
          candidate => candidate.type === 'text' || candidate.type === 'tool_call',
        )) {
          segment.expanded = false;
        }
      }
      scroll();
      break;
    }

    case 'tool_call_requested': {
      bindActiveTurn(state, event.turnId);
      collapseCompletedThinking(state, event.turnId);
      const turn = getOrCreateTurn(state, event.turnId, context.nextId, now);
      turn.segments!.push({
        type: 'tool_call',
        ...(state.llmCall && state.llmCall.turnId === event.turnId
          && state.llmCall.messageId === event.messageId
          ? { toolGroup: state.llmCall.group } : {}),
        ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
        id: context.nextId(),
        callId: event.callId,
        name: event.name,
        input: event.input,
        status: 'requested',
        resultContent: '',
        isError: false,
        expanded: false,
        resultExpanded: false,
      });
      effects.push({ type: 'sync_approvals' });
      pushEvent('tool_call_requested', event.name ?? '');
      scroll();
      break;
    }

    case 'tool_use': {
      bindActiveTurn(state, event.turnId);
      const toolCall = findToolCall(state, event.turnId, event.callId, context);
      if (!toolCall) {
        protocolError(
          `Accepted execution ${event.executionId} has no Tool Call ${event.callId}`,
        );
        break;
      }
      toolCall.executionId = event.executionId;
      if (event.input !== undefined) toolCall.input = event.input;
      if (event.authorization !== undefined) toolCall.authorization = event.authorization;
      toolCall.status = 'running';
      pushEvent('tool_use', event.name ?? '');
      scroll();
      break;
    }

    case 'tool_output_delta':
    case 'tool_output_terminal': {
      if (!event.sessionId || !event.executionId || !event.turnId || !event.callId) {
        protocolError('Tool output requires the original execution identity');
        break;
      }
      const toolCall = findLoadedExecution(state, event.turnId, event.callId, event.executionId);
      if (!toolCall || toolCall.outputTerminal) break;
      if (event.type === 'tool_output_delta') {
        if (toolCall.status !== 'running') break;
        if (typeof event.text !== 'string' || typeof event.seq !== 'number'
          || !Number.isSafeInteger(event.seq) || event.seq < 1) {
          protocolError('Tool output delta requires text and a positive sequence');
          break;
        }
        toolCall.outputPreview = accumulateOutputPreview(
          toolCall.outputPreview, event.seq, event.text, event.truncated === true,
        );
        break;
      }
      const { outcome, content, reason } = event;
      if (typeof content !== 'string' || (outcome !== 'success' && outcome !== 'failed'
        && outcome !== 'aborted' && outcome !== 'outcome_unknown')) {
        protocolError('Tool output terminal requires an outcome and text content');
        break;
      }
      const status = outcome === 'success' ? 'success' : outcome === 'failed' ? 'error' : 'aborted';
      applyToolResult(state, event.turnId, toolCall, status, content);
      toolCall.outputTerminal = { outcome, reason };
      break;
    }

    case 'tool_result': {
      clearTransientChatItems(state);
      bindActiveTurn(state, event.turnId);
      const toolCall = findToolCall(state, event.turnId, event.callId, context);
      if (!toolCall) {
        protocolError(`Tool Result has no Tool Call ${event.callId}`);
        break;
      }
      if (!toolCall.outputTerminal) {
        applyToolResult(state, event.turnId, toolCall, event.result?.status,
          normalizeToolResultContent(event.result?.content));
      }
      const subagentSessionId = parseTaskSubagentSessionId(
        toolCall.name,
        toolCall.resultContent ?? '',
      );
      if (subagentSessionId) {
        toolCall.subagentSessionId = subagentSessionId;
        if (toolCall.subagentStatus !== 'terminal') toolCall.subagentExpanded = false;
        toolCall.subagentStatus = 'terminal';
      }
      if (event.executionId) toolCall.executionId = event.executionId;
      scroll();
      break;
    }

    case 'subagent_start':
    case 'subagent_end': {
      const hasScopeIdentity = Boolean(event.sessionId && event.turnId && event.callerSessionId
        && event.parentTurnId && event.parentToolUseId);
      if (event.sessionId && event.turnId && event.callerSessionId
        && event.parentTurnId && event.parentToolUseId) {
        state.subagentScopes ??= {};
        state.subagentScopes[event.sessionId] = {
          sessionId: event.sessionId, turnId: event.turnId,
          callerSessionId: event.callerSessionId,
          parentTurnId: event.parentTurnId, parentToolUseId: event.parentToolUseId,
          subagentType: event.subagentType,
          status: event.type === 'subagent_start' ? 'running' : 'terminal',
          outcome: event.outcome,
        };
      }
      const toolCall = findToolCall(state, event.parentTurnId, event.parentToolUseId, context);
      if (!event.sessionId || (!toolCall && !hasScopeIdentity)) {
        protocolError(
          `${event.type} has no Parent Tool Call ${event.parentToolUseId ?? ''}`,
        );
        break;
      }
      if (toolCall) {
        toolCall.subagentSessionId = event.sessionId;
        if (event.type === 'subagent_end' && toolCall.subagentStatus !== 'terminal') {
          toolCall.subagentExpanded = false;
        }
        toolCall.subagentStatus = event.type === 'subagent_start' ? 'running' : 'terminal';
        if (event.type === 'subagent_end') toolCall.subagentOutcome = event.outcome;
      }
      pushEvent(
        event.type,
        `${event.subagentType ?? 'Subagent'} ${event.sessionId}`,
      );
      scroll();
      break;
    }

    case 'llm_call':
      if (!event.turnId || typeof event.round !== 'number'
        || !Number.isSafeInteger(event.round) || event.round < 0) {
        protocolError('LLM call requires a Turn and a non-negative safe integer round');
        break;
      }
      state.llmCall = {
        turnId: event.turnId, messageId: event.messageId,
        group: { id: context.nextId(), round: event.round, expanded: true },
      };
      bindActiveTurn(state, event.turnId);
      pushEvent('llm_call', `Round ${event.round} for turn ${event.turnId}`);
      break;

    case 'run_end': {
      if (state.llmCall?.turnId === event.turnId) state.llmCall = null;
      state.terminalTurnId = event.turnId ?? null;
      closeActiveThinking(state, event.turnId);
      if (state.activeTurnId === event.turnId) state.activeTurnId = null;
      effects.push({ type: 'refresh_history', turnId: event.turnId });
      if (event.result?.stopReason === 'aborted') {
        appendConversationItem(state, {
          kind: 'system',
          label: 'Aborted',
          turnId: event.turnId,
          text: '⚠ Turn aborted',
        }, context);
        pushEvent('run_end', `Turn ${event.turnId} aborted`);
      } else if (event.result?.stopReason === 'max_llm_calls') {
        appendConversationItem(state, {
          kind: 'system',
          label: 'Limit reached',
          turnId: event.turnId,
          text: 'Configured model call limit reached',
        }, context);
        pushEvent('run_end', `Turn ${event.turnId} reached the configured model call limit`);
      } else {
        pushEvent('run_end', `Turn ${event.turnId} finished with ${event.result?.stopReason}`);
      }
      break;
    }

    case 'background_executions':
      if (!Number.isSafeInteger(event.count) || event.count === undefined || event.count < 1) {
        protocolError('Background execution count must be a positive safe integer');
        break;
      }
      appendConversationItem(state, {
        kind: 'system',
        label: 'Background',
        turnId: event.turnId,
        text: `At Turn end: ${event.count} background execution${event.count === 1 ? '' : 's'} still running`,
      }, context);
      scroll();
      break;

    case 'request_end':
      state.isSending = false;
      appendConversationItem(state, {
        kind: 'system',
        label: 'Cancelled',
        text: event.reason === 'shutdown'
          ? 'Queued request cancelled during shutdown'
          : 'Queued request cancelled',
      }, context);
      pushEvent('request_end', `Request ${event.requestId} cancelled`);
      break;

    case 'error':
      if (state.llmCall?.turnId === event.turnId) state.llmCall = null;
      if (event.turnId) state.terminalTurnId = event.turnId;
      closeActiveThinking(state, event.turnId);
      if (state.activeTurnId === event.turnId) state.activeTurnId = null;
      if (!event.turnId || !state.activeTurnId) state.isSending = false;
      appendConversationItem(state, {
        kind: 'error',
        label: 'Runtime',
        turnId: event.turnId,
        text: event.error || 'Unknown runtime error',
      }, context);
      if (event.category === 'provider_unregistered' || event.category === 'model_rejected'
        || event.category === 'model_not_found') {
        effects.push({ type: 'refresh_model_catalog' });
      }
      pushEvent(
        'error',
        `Turn ${event.turnId} failed${event.category ? ` (${event.category})` : ''}`,
      );
      effects.push({ type: 'refresh_history', turnId: event.turnId });
      break;

    case 'history_images_omitted':
      if (event.count === undefined) {
        pushEvent('history_images_omitted', 'Attachment omission notice is missing its image count.');
        break;
      }
      appendConversationItem(state, {
        kind: 'system',
        label: 'Attachments',
        turnId: event.turnId,
        text: `${event.count} earlier ${event.count === 1 ? 'image was' : 'images were'} omitted from model input to stay within the request limits.`,
      }, context);
      break;

    case 'compaction_start':
      appendConversationItem(state, {
        kind: 'system',
        label: 'Compaction',
        turnId: event.turnId,
        text: `Compaction started (${event.trigger}), tokens before: ${event.estimatedTokens}`,
      }, context);
      break;

    case 'compaction_end':
      appendConversationItem(state, {
        kind: 'system',
        label: 'Compaction',
        turnId: event.turnId,
        text: `Compaction finished: ${event.tokensBefore} → ${event.tokensAfter}, dropped ${event.droppedMessages} messages`,
      }, context);
      break;

    case 'tool_result_pruned':
      pushEvent(
        'tool_result_pruned',
        `${event.toolUseId}: ${event.originalChars} → ${event.prunedChars}`,
      );
      break;

    case 'user_message': {
      if (event.originClientId === context.clientId) {
        state.isSending = false;
        const pendingLocal = state.chatItems.find(
          item => item.kind === 'user' && !item.messageId,
        );
        if (pendingLocal) {
          pendingLocal.messageId = event.messageId;
          pendingLocal.attachmentSummaries = undefined;
        }
        break;
      }
      const label = event.originClientId
        ? `user @${event.originClientId.slice(0, 6)}`
        : 'user (external)';
      appendConversationItem(state, {
        kind: 'user',
        label,
        text: event.content ?? '',
        isSteer: false,
        messageId: event.messageId,
        turnId: null,
        attachmentSummaries: event.attachmentSummaries,
        reasoning: event.reasoning,
      }, context);
      break;
    }

    case 'user_message_bound': {
      const userItem = state.chatItems.find(
        item => item.kind === 'user' && item.messageId === event.messageId,
      );
      if (userItem) {
        userItem.turnId = event.turnId;
        userItem.isSteer = event.binding === 'steering';
      }
      break;
    }

    default:
      pushEvent('event', `Unhandled event: ${event.type || 'unknown'}`);
  }
  return effects;
}

export interface ConversationSegmentBlock {
  readonly id: ConversationSegment['id'];
  readonly group?: ToolCallGroup;
  readonly segments: ConversationSegment[];
}

export function isToolGroupComplete(
  segments: readonly ConversationSegment[],
  group: ToolCallGroup,
): boolean {
  const tools = segments.filter(segment =>
    segment.type === 'tool_call' && segment.toolGroup?.id === group.id);
  return tools.length > 0
    && tools.every(segment => segment.status === 'success' || segment.status === 'error');
}

export function groupConversationSegments(
  segments: readonly ConversationSegment[],
): ConversationSegmentBlock[] {
  const blocks: ConversationSegmentBlock[] = [];
  for (const segment of segments) {
    const group = segment.type === 'tool_call' ? segment.toolGroup : undefined;
    const previous = blocks[blocks.length - 1];
    if (group && previous?.group?.id === group.id) {
      previous.segments.push(segment);
    } else {
      blocks.push({ id: segment.id, group, segments: [segment] });
    }
  }
  return blocks;
}

export function syncApprovalCards(
  sessionStates: Record<string, ConversationPresentationState>,
  pendingApprovals: ReadonlyMap<string, PendingApproval>,
): void {
  const scopes = Object.values(sessionStates).flatMap(state =>
    [...state.historyScopes ?? [], ...Object.values(state.subagentScopes ?? {})]);
  const isAudience = (sourceSessionId: string, audienceSessionId: string): boolean => {
    const visited = new Set<string>();
    let current = sourceSessionId;
    while (!visited.has(current)) {
      if (current === audienceSessionId) return true;
      visited.add(current);
      const scope = scopes.find(candidate => candidate.sessionId === current);
      if (!scope) return false;
      current = scope.callerSessionId;
    }
    return false;
  };
  for (const [sessionId, state] of Object.entries(sessionStates)) {
    for (const item of [...state.historyItems, ...state.chatItems]) {
      if (item.kind !== 'turn') continue;
      for (const segment of item.segments ?? []) {
        if (segment.type !== 'tool_call') continue;
        const requests = [...pendingApprovals.values()].filter(candidate =>
          isAudience(sessionId, candidate.sessionId)
          && candidate.turnId === item.turnId
          && candidate.callId === segment.callId
          && (segment.executionId === undefined || candidate.executionId === segment.executionId));
        if (!segment.approvals && requests.length) segment.approvals = [];
        for (const request of requests) {
          const existing = segment.approvals?.find(approval => approval.id === request.id);
          if (existing) Object.assign(existing, request, { status: 'pending' });
          else segment.approvals?.push({ ...request, status: 'pending' });
        }
        for (const approval of segment.approvals ?? []) {
          if (approval.status === 'pending' && !pendingApprovals.has(approval.id)) {
            approval.status = 'unrecorded';
          }
        }
      }
    }
  }
}

export function markApprovalClosed(
  state: ConversationPresentationState,
  approvalId: string,
  result: AuthorizationResult,
): void {
  for (const item of [...state.historyItems, ...state.chatItems]) {
    if (item.kind !== 'turn') continue;
    for (const segment of item.segments ?? []) {
      const approval = segment.approvals?.find(candidate => candidate.id === approvalId);
      if (!approval) continue;
      approval.status = result.code;
      approval.result = result;
    }
  }
}

function clearTransientChatItems(state: ConversationState): void {
  state.chatItems = state.chatItems.filter(
    item => item.kind !== 'system' && item.kind !== 'error',
  );
}

function bindActiveTurn(state: ConversationState, turnId: string | undefined): void {
  if (!turnId) return;
  for (const item of state.chatItems) {
    if (item.kind === 'user' && item.isSteer && item.messageId && !item.turnId) {
      item.turnId = turnId;
    }
  }
}

function getOrCreateTurn(
  state: ConversationState,
  turnId: string | undefined,
  nextId: () => number,
  now: () => number,
): ConversationItem {
  const resolvedTurnId = turnId ?? '';
  clearTransientChatItems(state);
  bindActiveTurn(state, resolvedTurnId);
  const existing = state.turnMap[resolvedTurnId];
  if (existing) {
    const lastItem = state.chatItems[state.chatItems.length - 1];
    if (lastItem === existing) return existing;
    existing.interrupted = true;
    const continuation: ConversationItem = {
      kind: 'turn',
      id: nextId(),
      turnId: resolvedTurnId,
      label: 'Assistant',
      timestamp: now(),
      segments: [],
      isContinuation: true,
    };
    state.chatItems.push(continuation);
    state.turnMap[resolvedTurnId] = continuation;
    return continuation;
  }
  const turn: ConversationItem = {
    kind: 'turn',
    id: nextId(),
    turnId: resolvedTurnId,
    label: 'Assistant',
    timestamp: now(),
    segments: [],
  };
  state.chatItems.push(turn);
  state.turnMap[resolvedTurnId] = turn;
  return turn;
}

function appendTextToTurn(
  state: ConversationState,
  turnId: string | undefined,
  delta: string,
  nextId: () => number,
  now: () => number,
  messageId?: string,
): void {
  const turn = getOrCreateTurn(state, turnId, nextId, now);
  const last = turn.segments![turn.segments!.length - 1];
  if (last?.type === 'text' && last.messageId === messageId) {
    last.text = `${last.text ?? ''}${delta}`;
  } else {
    turn.segments!.push({
      type: 'text', id: nextId(), text: delta,
      ...(messageId === undefined ? {} : { messageId }),
    });
  }
}

function findThinking(
  state: ConversationState,
  turnId: string | undefined,
  thinkingId: string | undefined,
): ConversationSegment | null {
  for (let index = state.chatItems.length - 1; index >= 0; index -= 1) {
    const item = state.chatItems[index];
    if (item.kind !== 'turn' || item.turnId !== turnId) continue;
    const segment = item.segments?.find(
      candidate => candidate.type === 'thinking' && candidate.thinkingId === thinkingId,
    );
    if (segment) return segment;
  }
  return null;
}

function collapseCompletedThinking(
  state: ConversationState,
  turnId: string | undefined,
): void {
  for (const item of state.chatItems) {
    if (item.kind !== 'turn' || item.turnId !== turnId) continue;
    for (const segment of item.segments ?? []) {
      if (segment.type === 'thinking' && segment.status !== 'running') {
        segment.expanded = false;
      }
    }
  }
}

function closeActiveThinking(
  state: ConversationState,
  turnId: string | undefined,
): void {
  for (const item of state.chatItems) {
    if (item.kind !== 'turn' || item.turnId !== turnId) continue;
    for (const segment of item.segments ?? []) {
      if (segment.type === 'thinking' && segment.status === 'running') {
        segment.status = 'partial';
      }
    }
  }
}

function findToolCall(
  state: ConversationState,
  turnId: string | undefined,
  callId: string | undefined,
  context: ConversationContext,
): ConversationSegment | null {
  for (let index = state.chatItems.length - 1; index >= 0; index -= 1) {
    const item = state.chatItems[index];
    if (item.kind !== 'turn' || item.turnId !== turnId) continue;
    const matches = (item.segments ?? []).filter(
      segment => segment.type === 'tool_call' && segment.callId === callId,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return null;
  }
  const historyMatches = (state.historyItems ?? [])
    .filter(item => item.kind === 'turn' && item.turnId === turnId)
    .flatMap(item => item.segments ?? [])
    .filter(segment => segment.type === 'tool_call' && segment.callId === callId);
  if (historyMatches.length === 1) {
    const segment = { ...historyMatches[0] };
    const turn = getOrCreateTurn(state, turnId, context.nextId, context.now ?? Date.now);
    turn.segments!.push(segment);
    return segment;
  }
  return null;
}

function findLoadedExecution(
  state: ConversationState,
  turnId: string,
  callId: string,
  executionId: string,
): ConversationSegment | undefined {
  for (const items of [state.chatItems, state.historyItems ?? []]) {
    for (const item of items) {
      if (item.kind !== 'turn' || item.turnId !== turnId) continue;
      const segment = item.segments?.find(candidate => candidate.type === 'tool_call'
        && candidate.callId === callId && candidate.executionId === executionId);
      if (segment) return segment;
    }
  }
  return undefined;
}

export function accumulateOutputPreview(
  previous: ToolOutputPreview | undefined,
  seq: number,
  text: string,
  truncated: boolean,
  maxLines?: number,
): ToolOutputPreview | undefined {
  const lastSeq = previous?.seq ?? 0;
  if (seq <= lastSeq) return previous;
  const gap = seq !== lastSeq + 1 || truncated;
  const bytes = outputEncoder.encode((gap ? '' : previous?.text ?? '') + text);
  let start = Math.max(0, bytes.length - LIVE_TOOL_OUTPUT_BYTES);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  const suffix = outputDecoder.decode(bytes.subarray(start));
  // A final delimiter belongs to the last line; keep it for the next batch.
  const retainedLines = maxLines === undefined ? undefined : maxLines + Number(suffix.endsWith('\n'));
  return {
    seq,
    text: retainedLines === undefined ? suffix : suffix.split('\n').slice(-retainedLines).join('\n'),
    incomplete: gap || start > 0 || previous?.incomplete === true,
  };
}

function applyToolResult(
  state: ConversationState,
  turnId: string | undefined,
  toolCall: ConversationSegment,
  status: string | undefined,
  content: string,
): void {
  const group = toolCall.toolGroup;
  const segments = group ? [...new Map(
    [...(state.historyItems ?? []), ...state.chatItems]
      .filter(item => item.turnId === turnId)
      .flatMap(item => item.segments ?? [])
      .filter(segment => segment.type === 'tool_call')
      .map(segment => [segment.callId, segment] as const),
  ).values()] : [];
  const wasComplete = group && isToolGroupComplete(segments, group);
  if ((status === 'success' || status === 'error') && toolCall.status !== status) {
    toolCall.expanded = false;
  }
  toolCall.status = status;
  if (group && !wasComplete && isToolGroupComplete(segments, group)) group.expanded = false;
  toolCall.resultContent = content;
  toolCall.isError = status === 'error';
  delete toolCall.outputPreview;
}

export function clearToolOutputPreviews(state: ConversationState): void {
  for (const item of [...state.chatItems, ...(state.historyItems ?? [])]) {
    for (const segment of item.segments ?? []) delete segment.outputPreview;
  }
}

function normalizeToolResultContent(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return prettyJson(value);
  return String(value);
}

export function parseTaskSubagentSessionId(
  toolName: string | undefined,
  content: string,
): string | null {
  if (toolName !== 'task') return null;
  const match = /^Subagent completed\.\r?\nsessionId: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\r?\nResult:\r?\n/i
    .exec(content);
  return match?.[1]?.toLowerCase() ?? null;
}

export function itemRoleClass(item: ConversationItem): string {
  if (item.kind === 'user') return 'user';
  if (item.kind === 'error') return 'error';
  if (item.kind === 'system') return 'system';
  return 'assistant';
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function prettyJson(value: unknown): string {
  return stringifySafely(value, 2);
}

export function stringifySafely(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space);
  } catch {
    return String(value);
  }
}

export function toolInputSummary(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const entries = Object.entries(input).slice(0, 3);
  const summary = entries
    .map(([key, value]) => `${key}=${singleLineValue(value)}`)
    .join(', ');
  return Object.keys(input).length > entries.length ? `${summary}, …` : summary;
}

export function segmentResultPreview(segment: ConversationSegment): {
  readonly text: string;
  readonly omittedCount: number;
} {
  const lines = toolResultText(segment).split('\n');
  const lineNumberWidth = String(lines.length).length;
  const previewLineCount = TOOL_RESULT_PREVIEW_HEAD_LINES + TOOL_RESULT_PREVIEW_TAIL_LINES;
  if (lines.length <= previewLineCount) {
    return {
      text: lines.map((line, index) =>
        formatLine(index + 1, line, lineNumberWidth)).join('\n'),
      omittedCount: 0,
    };
  }
  const head = lines.slice(0, TOOL_RESULT_PREVIEW_HEAD_LINES)
    .map((line, index) => formatLine(index + 1, line, lineNumberWidth));
  const tailStart = lines.length - TOOL_RESULT_PREVIEW_TAIL_LINES + 1;
  const tail = lines.slice(-TOOL_RESULT_PREVIEW_TAIL_LINES)
    .map((line, index) => formatLine(tailStart + index, line, lineNumberWidth));
  const omittedCount = lines.length - previewLineCount;
  return {
    text: [...head, `...  ${omittedCount} more lines`, ...tail].join('\n'),
    omittedCount,
  };
}

export function toolResultText(segment: ConversationSegment): string {
  return (segment.status === 'running' ? segment.outputPreview?.text : undefined)
    ?? segment.resultContent ?? '';
}

export function toolStatusLabel(status: string | undefined): string {
  switch (status) {
    case 'requested': return 'Requested';
    case 'approval': return 'Approval required';
    case 'approval_unavailable': return 'Approval unavailable';
    case 'running': return 'Running';
    case 'success': return 'Succeeded';
    case 'error': return 'Failed';
    case 'denied': return 'Denied';
    case 'aborted': return 'Aborted';
    case 'outcome_unknown': return 'Outcome unknown';
    default: return String(status || 'Unknown');
  }
}

export function formatReasoningSummary(
  preference: ConversationItem['reasoning'],
): string {
  const thinking = preference?.thinking ?? 'default';
  const effort = preference?.effort ?? 'default';
  return `Thinking ${formatReasoningOption(thinking)} · Effort ${formatReasoningOption(effort)}`;
}

function formatLine(lineNumber: number, line: string, width: number): string {
  return `${String(lineNumber).padStart(width, ' ')} ${line}`;
}

function singleLineValue(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : stringifySafely(value);
  const singleLine = String(text ?? '').replace(/\r?\n/g, '\\n').replace(/\t/g, '\\t');
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

function formatReasoningOption(value: string): string {
  return value === 'xhigh'
    ? 'Extra high'
    : value.charAt(0).toUpperCase() + value.slice(1);
}
import type { SubagentScope } from './history';
import type { ApprovalRequestView, AuthorizationResult } from 'my-agent/extension-api';
