export { SessionManager } from './SessionManager.js';
export type {
  MaterializeSessionInput,
  SessionManagerOptions,
  SessionMessageInput,
  ToolExecutionAcceptedInput,
  ToolExecutionTerminalInput,
  HostTaskCompletionInput,
} from './SessionManager.js';
export { SessionError, SessionWorkDirectoryError } from './errors.js';
export type { SessionErrorCode } from './errors.js';
export { deriveInitialSessionTitle } from './title.js';

export type {
  ResolvedSession,
  SessionEntry,
  SubagentSessionEntry,
  UpdateSessionInput,
  SessionStore,
  TranscriptEntryBase,
  SessionRecord,
  MessageRecord,
  PresentationRecord,
  PresentationBody,
  SubagentPresentationIdentity,
  SubagentPresentationEnd,
  CompactionRecord,
  ToolExecutionAcceptedRecord,
  ToolExecutionTerminalRecord,
  HostTaskCompletionRecord,
  TurnAbortedRecord,
  AsyncToolTranscriptRecord,
  TranscriptEntry,
  TranscriptState,
  ContentBlock,
  ImageFileReference,
  SessionImageUpload,
  SessionHistoryContentBlock,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionHistoryScope,
  SessionHistoryQuery,
} from './types.js';
