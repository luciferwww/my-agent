import type {
  FailedHistoryRequest,
  HistoryRecord,
  HistoryRequest,
  HistoryStatus,
  PresentationItem,
  SubagentScope,
} from './history';
import type { LlmCallBoundary } from './conversation';
import type { BackgroundToolRow } from './background-tools';
import type { InputBudgetSelection } from './input-budget';

export type PermissionMode = 'manual' | 'smart' | 'allow_all';

export interface SessionUiState {
  draft: string;
  modelSelection: Readonly<{ providerId: string; modelId: string }> | null;
  modelSelectionSource: 'none' | 'user' | 'default' | 'fallback';
  reasoningSelection: { thinking: string; effort: string };
  inputBudgetSelection: InputBudgetSelection;
  chatItems: PresentationItem[];
  turnMap: Record<string, PresentationItem>;
  activeTurnId: string | null;
  terminalTurnId: string | null;
  llmCall: LlmCallBoundary | null;
  historyRecords: HistoryRecord[];
  historyItems: PresentationItem[];
  historyScopes: SubagentScope[];
  subagentScopes: Record<string, SubagentScope>;
  historyStatus: HistoryStatus;
  historyError: string;
  historyNextCursor: string | null;
  historyHasMore: boolean;
  pendingHistoryRequest: HistoryRequest | null;
  failedHistoryRequest: FailedHistoryRequest | null;
  pendingLatestHistoryRefresh: boolean;
  pendingLatestHistoryTurnIds: string[];
  isSending: boolean;
  permissionMode: PermissionMode;
  permissionChangedAt: number;
  pendingPermissionRequestId: string | null;
  attachments: unknown[];
  attachError: string;
  backgroundTools: BackgroundToolRow[];
  backgroundToolError: string;
}

export type SessionUiStateMap = Record<string, SessionUiState>;

export function createSessionUiState(
  preferences?: Pick<SessionUiState, 'modelSelection' | 'modelSelectionSource' | 'reasoningSelection'>,
): SessionUiState {
  return {
    draft: '',
    modelSelection: preferences?.modelSelection ? Object.freeze({ ...preferences.modelSelection }) : null,
    modelSelectionSource: preferences?.modelSelectionSource ?? 'none',
    reasoningSelection: preferences ? { ...preferences.reasoningSelection } : { thinking: 'default', effort: 'default' },
    inputBudgetSelection: 'unset',
    chatItems: [],
    turnMap: {},
    activeTurnId: null,
    terminalTurnId: null,
    llmCall: null,
    historyRecords: [],
    historyItems: [],
    historyScopes: [],
    subagentScopes: {},
    historyStatus: 'notLoaded',
    historyError: '',
    historyNextCursor: null,
    historyHasMore: false,
    pendingHistoryRequest: null,
    failedHistoryRequest: null,
    pendingLatestHistoryRefresh: false,
    pendingLatestHistoryTurnIds: [],
    isSending: false,
    permissionMode: 'manual',
    permissionChangedAt: 0,
    pendingPermissionRequestId: null,
    attachments: [],
    attachError: '',
    backgroundTools: [],
    backgroundToolError: '',
  };
}

export function ensureSessionUiState(
  states: SessionUiStateMap,
  sessionId: string,
): SessionUiState {
  const key = sessionId || '';
  states[key] ??= createSessionUiState();
  return states[key];
}
