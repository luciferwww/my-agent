<script>
import { defineComponent } from 'vue';

import {
  detectAttachmentAnimation,
  readFileAsBase64,
  validateAttachmentSelection,
} from './attachments';
import {
  appendConversationItem,
  applyAgentEvent,
  clearToolOutputPreviews,
  markApprovalClosed as applyApprovalClosed,
  resolveEventSessionId,
  syncApprovalCards as syncConversationApprovalCards,
} from './client/conversation';
import {
  beginHistoryRequest,
  failHistoryRequest,
  historyRetryOptions,
  interruptHistoryRequest,
} from './client/history';
import { applyExecutionHistoryPage, buildExecutionPresentation } from './client/execution';
import { applyBackgroundToolDelta, replaceBackgroundTools } from './client/background-tools';
import {
  formatInputBudgetTokens as formatBudgetTokenCount,
  inputBudgetOptions,
  inputTokenLimitForRequest,
  modelInputTokenBudget,
  reconcileInputBudgetSelection,
} from './client/input-budget';
import { composerModelName } from './client/model-presentation';
import { parseServerMessage } from './client/protocol';
import { configuredWebSocketUrl, SocketClient } from './client/socket';
import { SettingsRequests } from './client/settings';
import {
  createSessionUiState,
  ensureSessionUiState,
} from './client/session-state';
import {
  currentAppearancePreference,
  selectAppearance as persistAppearance,
} from './client/theme';
import ComposerPanel from './components/ComposerPanel.vue';
import BackgroundToolsPanel from './components/BackgroundToolsPanel.vue';
import ModelReasoningPicker from './components/ModelReasoningPicker.vue';
import ApprovalPanel from './components/ApprovalPanel.vue';
import ConversationPanel from './components/ConversationPanel.vue';
import SidebarPanel from './components/SidebarPanel.vue';
import SettingsPanel from './components/SettingsPanel.vue';

const CLIENT_SOCKET_URL = configuredWebSocketUrl();
const MAX_EVENT_FEED_ITEMS = 40;
const DRAFT_PERMISSION_REQUEST_PREFIX = 'draft-permission-';
const THINKING_OPTION_ORDER = Object.freeze(['on', 'off']);
const EFFORT_OPTION_ORDER = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function createClientId() {
  return `browser-${Math.random().toString(36).slice(2, 8)}`;
}

      export default defineComponent({
        components: {
          ComposerPanel,
          BackgroundToolsPanel,
          ModelReasoningPicker,
          ApprovalPanel,
          ConversationPanel,
          SidebarPanel,
          SettingsPanel,
        },
        data() {
          return {
            form: {
              clientId: createClientId(),
              sessionId: '',
            },
            transport: null,
            settingsRequests: null,
            settingsOpen: false,
            connectionStatus: 'disconnected',
            helloAcknowledged: false,
            appliedSandboxMode: null,
            modelCatalog: null,
            pendingCatalogRequestId: null,
            catalogAttemptAt: Number.NEGATIVE_INFINITY,
            nextCatalogRequestId: 1,
            pendingSessionRequestId: null,
            nextSessionRequestId: 1,
            pendingFirstTurn: null,
            focusedSessionSubscribed: false,
            pendingSessionSubscription: null,
            nextSessionSubscriptionRequestId: 1,
            nextPermissionRequestId: 1,
            sessions: [],
            pendingSessionsRequestId: null,
            nextSessionsRequestId: 1,
            pendingApprovals: new Map(),
            pendingApprovalsRequestId: null,
            nextApprovalsRequestId: 1,
            refreshTimer: null,
            sessionsRequestTimer: null,
            approvalsRequestTimer: null,
            pendingSessionOperation: null,
            nextSessionOperationRequestId: 1,
            nextHistoryRequestId: 1,
            sessionsError: '',
            appearance: currentAppearancePreference(),
            sessionStates: { '': createSessionUiState() },
            nextId: 1,
            eventFeed: [],
            nextEventId: 1,
            lastStatusMessage: 'Not connected.',
          };
        },
        mounted() {
          this.settingsRequests = new SettingsRequests(payload => this.sendJson(payload));
          this.transport = new SocketClient(CLIENT_SOCKET_URL, {
            onStatusChange: status => { this.connectionStatus = status; },
            onConnecting: (url, isRetry) => {
              this.clearTransientState();
              this.lastStatusMessage = isRetry
                ? 'Reconnecting to agent…'
                : 'Connecting to agent…';
              this.pushEvent('socket', `Connecting to ${url}`);
            },
            onOpen: () => {
              this.lastStatusMessage = 'Socket opened. Sending hello…';
              this.sendJson({ type: 'hello', clientId: this.form.clientId });
            },
            onMessage: data => { this.handleServerMessage(data); },
            onClose: detail => {
              this.clearTransientState();
              this.lastStatusMessage = detail;
              this.pushEvent('close', detail);
            },
            onError: detail => {
              this.lastStatusMessage = detail === 'WebSocket transport error'
                ? 'WebSocket error.'
                : detail;
              this.pushEvent('error', detail);
            },
            onReconnectScheduled: delay => {
              this.lastStatusMessage = `Connection lost. Retrying in ${Math.ceil(delay / 1000)}s…`;
            },
          });
          this.transport.start();
        },
        beforeUnmount() {
          this.stopConnection();
        },
        computed: {
          activeSessionState() {
            return this.ensureSessionState(this.form.sessionId);
          },
          modelSelection: {
            get() { return this.activeSessionState.modelSelection; },
            set(value) { this.activeSessionState.modelSelection = value; },
          },
          modelSelectionSource: {
            get() { return this.activeSessionState.modelSelectionSource; },
            set(value) { this.activeSessionState.modelSelectionSource = value; },
          },
          reasoningSelection: {
            get() { return this.activeSessionState.reasoningSelection; },
            set(value) { this.activeSessionState.reasoningSelection = value; },
          },
          inputBudgetSelection: {
            get() { return this.activeSessionState.inputBudgetSelection; },
            set(value) { this.activeSessionState.inputBudgetSelection = value; },
          },
          draft: {
            get() { return this.activeSessionState.draft; },
            set(value) { this.activeSessionState.draft = value; },
          },
          chatItems: {
            get() { return this.activeSessionState.chatItems; },
            set(value) { this.activeSessionState.chatItems = value; },
          },
          executionPresentation() {
            return buildExecutionPresentation(
              this.sessionStates, this.form.sessionId,
            );
          },
          displayedChatItems() { return this.executionPresentation.items; },
          historyStatus() { return this.activeSessionState.historyStatus; },
          historyError() { return this.activeSessionState.historyError; },
          historyHasMore() { return this.activeSessionState.historyHasMore; },
          turnMap: {
            get() { return this.activeSessionState.turnMap; },
            set(value) { this.activeSessionState.turnMap = value; },
          },
          isWaitingForReply() { return this.activeSessionState.activeTurnId !== null; },
          permissionMode: {
            get() { return this.activeSessionState.permissionMode; },
            set(value) { this.activeSessionState.permissionMode = value; },
          },
          permissionChangedAt: {
            get() { return this.activeSessionState.permissionChangedAt; },
            set(value) { this.activeSessionState.permissionChangedAt = value; },
          },
          pendingPermissionRequestId: {
            get() { return this.activeSessionState.pendingPermissionRequestId; },
            set(value) { this.activeSessionState.pendingPermissionRequestId = value; },
          },
          attachments: {
            get() { return this.activeSessionState.attachments; },
            set(value) { this.activeSessionState.attachments = value; },
          },
          attachError: {
            get() { return this.activeSessionState.attachError; },
            set(value) { this.activeSessionState.attachError = value; },
          },
          isConnected() { return this.connectionStatus === 'connected'; },
          sandboxEnabled() {
            return this.appliedSandboxMode === 'strict' || this.appliedSandboxMode === 'permissive';
          },
          isConnecting() {
            return this.connectionStatus === 'connecting' || this.connectionStatus === 'reconnecting';
          },
          canSend() {
            if (!this.isConnected || !this.helloAcknowledged) return false;
            if (this.form.sessionId && !this.focusedSessionSubscribed) return false;
            if (!this.modelSelectionValid) return false;
            if (!this.reasoningSelectionValid) return false;
            if (this.pendingSessionRequestId !== null) return false;
            if (!this.form.sessionId && this.pendingPermissionRequestId !== null) return false;
            if (this.pendingSessionSubscription !== null) return false;
            if (this.activeSessionState.isSending) return false;
            if (this.pendingApprovalCount > 0) return false;
            if (this.attachError) return false;
            if (this.isWaitingForReply && this.attachments.length > 0) return false;
            if (!this.selectedModelSupportsImages && this.attachments.length > 0) return false;
            const hasText = this.draft.trim().length > 0;
            const hasAttachments = this.attachments.length > 0;
            return hasText || hasAttachments;
          },
          statusClass() {
            if (this.connectionStatus === 'connected') return 'connected';
            if (this.connectionStatus === 'connecting' || this.connectionStatus === 'reconnecting') {
              return 'connecting';
            }
            return 'disconnected';
          },
          connectionStatusLabel() {
            if (this.connectionStatus === 'connected') return 'Online';
            if (this.connectionStatus === 'reconnecting') return 'Retrying';
            if (this.connectionStatus === 'connecting') return 'Connecting';
            return 'Offline';
          },
          currentSession() {
            return this.sessions.find(session => session.sessionId === this.form.sessionId) ?? null;
          },
          currentSessionLabel() {
            if (!this.form.sessionId) return 'New Session';
            return this.currentSession?.title || `Session ${this.shortSessionId(this.form.sessionId)}`;
          },
          availableModelProviders() {
            return (this.modelCatalog?.providers ?? []).filter(
              provider => provider
                && Array.isArray(provider.models)
                && provider.models.length > 0,
            );
          },
          availableModels() {
            return this.availableModelProviders.flatMap(provider => provider.models.map(model => ({
              provider,
              model,
              reference: {
                providerId: provider.providerId,
                modelId: model.modelId,
              },
            })));
          },
          selectedModelReference() {
            if (!this.modelSelection) return null;
            return this.availableModels.some(({ reference }) => this.sameModelReference(
              reference,
              this.modelSelection,
            )) ? this.modelSelection : null;
          },
          selectedModelDetails() {
            if (!this.selectedModelReference) return null;
            return this.availableModels.find(({ reference }) => this.sameModelReference(
              reference,
              this.selectedModelReference,
            )) ?? null;
          },
          selectedModelSupportsImages() {
            const mediaKinds = this.selectedModelDetails?.model?.capabilities?.mediaKinds;
            return !Array.isArray(mediaKinds) || mediaKinds.includes('image');
          },
          thinkingOptions() {
            const declared = this.selectedModelDetails?.model?.capabilities?.reasoning?.thinking;
            if (!Array.isArray(declared)) return [];
            return THINKING_OPTION_ORDER.filter(value => declared.includes(value));
          },
          effortOptions() {
            const declared = this.selectedModelDetails?.model?.capabilities?.reasoning?.efforts;
            if (!Array.isArray(declared)) return [];
            return EFFORT_OPTION_ORDER.filter(value => declared.includes(value));
          },
          showThinkingControl() {
            return this.thinkingOptions.length > 0;
          },
          showEffortControl() {
            return this.effortOptions.length > 0;
          },
          selectedModelInputTokenBudget() {
            return modelInputTokenBudget(this.selectedModelDetails?.model);
          },
          showContextControl() {
            return this.selectedModelDetails !== null;
          },
          inputBudgetOptions() {
            return inputBudgetOptions(this.selectedModelInputTokenBudget);
          },
          inputBudgetTriggerLabel() {
            const selection = reconcileInputBudgetSelection(
              this.activeSessionState.inputBudgetSelection,
              this.selectedModelInputTokenBudget,
            );
            if (typeof selection === 'number') return formatBudgetTokenCount(selection);
            const budget = this.selectedModelInputTokenBudget;
            return budget === null ? 'Model default' : formatBudgetTokenCount(budget);
          },
          currentInputTokenLimit() {
            const selection = reconcileInputBudgetSelection(
              this.activeSessionState.inputBudgetSelection,
              this.selectedModelInputTokenBudget,
            );
            return inputTokenLimitForRequest(selection);
          },
          reasoningSelectionValid() {
            const thinking = this.reasoningSelection.thinking;
            const effort = this.reasoningSelection.effort;
            if (thinking !== 'default' && !this.thinkingOptions.includes(thinking)) return false;
            if (effort !== 'default' && !this.effortOptions.includes(effort)) return false;
            if (thinking === 'on' && effort === 'none') return false;
            return thinking !== 'off'
              || effort === 'default'
              || effort === 'none';
          },
          reasoningConstraintNotice() {
            if (this.reasoningSelection.effort === 'none') {
              return 'Thinking On is unavailable while Effort is None.';
            }
            if (this.reasoningSelection.thinking === 'off') {
              return 'Choose Default or None effort while Thinking is Off.';
            }
            return '';
          },
          attachmentCapabilityExplanation() {
            if (!this.selectedModelSupportsImages) {
              return 'The selected model explicitly does not support image attachments.';
            }
            const mediaKinds = this.selectedModelDetails?.model?.capabilities?.mediaKinds;
            return Array.isArray(mediaKinds)
              ? 'Add images'
              : 'Add images (model capability is unknown; the server will validate the request)';
          },
          requestModelReference() {
            if (this.modelSelectionSource === 'default') return null;
            return this.selectedModelReference;
          },
          modelSelectionValid() {
            return this.selectedModelReference !== null;
          },
          modelPickerLabel() {
            if (!this.modelCatalog) return 'Loading models…';
            const details = this.selectedModelDetails;
            if (!details) return 'No models available';
            return composerModelName(details.reference.providerId, details.model);
          },
          pendingApprovalCount() {
            return this.focusedApprovals.length;
          },
          focusedApprovals() {
            return [...this.pendingApprovals.values()]
              .filter(request => request.sessionId === this.form.sessionId);
          },
          approvalSources() {
            return Object.fromEntries(this.focusedApprovals.map(request => {
              const scope = this.executionPresentation.scopes
                .find(candidate => candidate.turnId === request.turnId);
              const source = scope
                ? `${scope.subagentType} · ${this.shortSessionId(scope.sessionId)}`
                : `Turn ${request.turnId.slice(0, 8)}`;
              return [request.id, source];
            }));
          },
        },

        methods: {
          ensureSessionState(sessionId) {
            return ensureSessionUiState(this.sessionStates, sessionId);
          },
          // ── Connection ────────────────────────────────────────
          clearTransientState() {
            this.settingsRequests?.interrupt();
            this.stopSessionRefresh();
            this.helloAcknowledged = false;
            this.appliedSandboxMode = null;
            this.modelCatalog = null;
            this.pendingCatalogRequestId = null;
            this.catalogAttemptAt = Number.NEGATIVE_INFINITY;
            this.pendingSessionRequestId = null;
            this.pendingFirstTurn = null;
            this.focusedSessionSubscribed = false;
            this.pendingSessionSubscription = null;
            this.pendingSessionsRequestId = null;
            this.pendingSessionOperation = null;
            this.closeSidebarTransientUi();
            for (const state of Object.values(this.sessionStates)) {
              state.permissionMode = 'manual';
              state.permissionChangedAt = 0;
              state.pendingPermissionRequestId = null;
              state.isSending = false;
              state.activeTurnId = null;
              state.llmCall = null;
              clearToolOutputPreviews(state);
              state.backgroundTools = [];
              state.backgroundToolError = '';
              interruptHistoryRequest(state);
            }
          },
          stopConnection() {
            this.settingsRequests?.interrupt();
            this.stopSessionRefresh();
            this.transport?.stop();
          },

          // ── Sending ───────────────────────────────────────────
          sendJson(payload) {
            if (!this.transport) throw new Error('Socket Client is not initialized.');
            this.transport.sendJson(payload);
          },
          openSettings() {
            this.$refs.sidebarPanel?.closeMobileSidebar();
            this.settingsOpen = true;
          },
          executeSettings(action, input) {
            if (!this.isConnected || !this.helloAcknowledged || !this.settingsRequests) {
              return Promise.reject(new Error('Settings requires a connected, acknowledged socket.'));
            }
            return this.settingsRequests.execute(action, input);
          },
          requestModelCatalog() {
            if (!this.isConnected || this.pendingCatalogRequestId !== null) return;
            const requestId = `catalog-${this.nextCatalogRequestId++}`;
            this.pendingCatalogRequestId = requestId;
            this.sendJson({ type: 'get_model_catalog', requestId });
          },
          checkModelCatalogAge() {
            if (this.isConnected && Date.now() - this.catalogAttemptAt >= 60_000) this.requestModelCatalog();
          },
          requestSessionList() {
            if (!this.isConnected || this.pendingSessionsRequestId !== null) return;
            const requestId = `sessions-${this.nextSessionsRequestId++}`;
            this.pendingSessionsRequestId = requestId;
            this.sessionsRequestTimer = window.setTimeout(() => {
              if (this.pendingSessionsRequestId !== requestId) return;
              this.finishSessionListRequest();
              this.sessionsError = 'Session list refresh timed out.';
              this.pushEvent('error', this.sessionsError);
            }, 8000);
            try {
              this.sendJson({ type: 'list_sessions', requestId });
            } catch (error) {
              this.finishSessionListRequest();
              this.sessionsError = String(error.message ?? error);
              this.pushEvent('error', this.sessionsError);
            }
          },
          finishSessionListRequest() {
            window.clearTimeout(this.sessionsRequestTimer);
            this.sessionsRequestTimer = null;
            this.pendingSessionsRequestId = null;
          },
          finishApprovalsRequest() {
            window.clearTimeout(this.approvalsRequestTimer);
            this.approvalsRequestTimer = null;
            this.pendingApprovalsRequestId = null;
          },
          requestSessionSubscription(
            type,
            sessionId,
            targetSessionId = sessionId,
          ) {
            if (!this.isConnected || !sessionId || this.pendingSessionSubscription !== null) {
              return false;
            }
            const requestId = `subscription-${this.nextSessionSubscriptionRequestId++}`;
            this.pendingSessionSubscription = {
              type,
              requestId,
              sessionId,
              targetSessionId,
            };
            try {
              this.sendJson({ type, requestId, sessionId });
              return true;
            } catch (error) {
              this.pendingSessionSubscription = null;
              this.pushEvent('subscription_error', String(error.message ?? error));
              return false;
            }
          },
          activateFocusedSession(sessionId) {
            const previous = this.sessionStates[this.form.sessionId];
            if (previous) {
              previous.backgroundTools = [];
              previous.backgroundToolError = '';
            }
            this.form.sessionId = sessionId;
            this.focusedSessionSubscribed = false;
            this.ensureSessionState(sessionId);
            if (this.modelCatalog) this.reconcileModelSelection(this.modelCatalog);
            if (!sessionId) {
              this.$refs.sidebarPanel?.closeMobileSidebar();
              return;
            }
            this.pushEvent('session_selected', `Selected Session ${sessionId}`);
            if (!this.isConnected) {
              this.$refs.sidebarPanel?.closeMobileSidebar();
              return;
            }
            if (!this.requestSessionSubscription('subscribe_session', sessionId)) {
              this.$refs.sidebarPanel?.closeMobileSidebar();
            }
          },
          switchFocusedSession(sessionId) {
            if (this.pendingSessionSubscription) return;
            const previousSessionId = this.form.sessionId;
            if (previousSessionId === sessionId) {
              this.$refs.sidebarPanel?.closeMobileSidebar();
              return;
            }
            if (
              previousSessionId
              && this.isConnected
              && this.requestSessionSubscription(
                'unsubscribe_session',
                previousSessionId,
                sessionId,
              )
            ) {
              return;
            }
            this.activateFocusedSession(sessionId);
          },
          requestPendingApprovals() {
            if (!this.isConnected || this.pendingApprovalsRequestId !== null) return;
            const requestId = `approvals-${this.nextApprovalsRequestId++}`;
            this.pendingApprovalsRequestId = requestId;
            this.approvalsRequestTimer = window.setTimeout(() => {
              if (this.pendingApprovalsRequestId !== requestId) return;
              this.finishApprovalsRequest();
              this.pushEvent('error', 'Pending Approval refresh timed out.');
            }, 8000);
            try {
              this.sendJson({ type: 'get_session_approvals', requestId });
            } catch (error) {
              this.finishApprovalsRequest();
              this.pushEvent('error', String(error.message ?? error));
            }
          },
          startSessionRefresh() {
            this.stopSessionRefresh();
            const refresh = () => {
              this.requestSessionList();
              this.requestPendingApprovals();
            };
            refresh();
            this.refreshTimer = window.setInterval(refresh, 10000);
          },
          stopSessionRefresh() {
            window.clearInterval(this.refreshTimer);
            this.refreshTimer = null;
            this.finishSessionListRequest();
            this.finishApprovalsRequest();
          },
          hasSessionApprovals(sessionId) {
            return [...this.pendingApprovals.values()].some(request => request.sessionId === sessionId);
          },
          validApproval(request) {
            return ['id', 'sessionId', 'turnId', 'callId', 'executionId', 'toolName']
              .every(key => typeof request?.[key] === 'string' && request[key].length > 0)
              && typeof request.summary === 'string'
              && Array.isArray(request.operations) && request.operations.length > 0
              && request.operations.every(operation => operation !== null && typeof operation === 'object'
                && ['exec', 'read', 'write', 'webfetch', 'tool_call'].includes(operation.action))
              && (request.reason === undefined
                || (typeof request.reason === 'string' && request.reason.trim().length > 0));
          },
          syncApprovalCards() {
            syncConversationApprovalCards(this.sessionStates, this.pendingApprovals);
          },
          requestSessionHistory(sessionId, options = {}) {
            if (!this.isConnected || !sessionId) return;
            const state = this.ensureSessionState(sessionId);
            const requestId = state.pendingHistoryRequest
              ? ''
              : `history-${this.nextHistoryRequestId++}`;
            const request = beginHistoryRequest(state, requestId, options);
            if (!request) return;
            this.sendJson({
              type: 'get_session_history',
              requestId: request.requestId,
              sessionId,
              ...(request.beforeEntryId ? { beforeEntryId: request.beforeEntryId } : {}),
              limit: 50,
            });
          },
          loadEarlierHistory() {
            const state = this.activeSessionState;
            if (!state.historyHasMore || !state.historyNextCursor) return;
            this.requestSessionHistory(this.form.sessionId, {
              beforeEntryId: state.historyNextCursor,
            });
          },
          retryHistory() {
            const options = historyRetryOptions(this.activeSessionState);
            if (options) this.requestSessionHistory(this.form.sessionId, options);
          },
          openMobileSidebar() {
            this.$refs.sidebarPanel?.openMobileSidebar();
          },
          closeSidebarTransientUi() {
            this.$refs.sidebarPanel?.closeTransientUi();
            this.$refs.modelPicker?.closeTransientUi();
          },
          beginSessionOperation(type, sessionId, payload = {}) {
            if (!this.isConnected || this.pendingSessionOperation !== null) return;
            const requestId = `session-${type}-${this.nextSessionOperationRequestId++}`;
            this.pendingSessionOperation = { type, requestId, sessionId };
            this.sessionsError = '';
            try {
              this.sendJson({
                type: `${type}_session`,
                requestId,
                sessionId,
                ...payload,
              });
            } catch (error) {
              this.pendingSessionOperation = null;
              this.sessionsError = error instanceof Error ? error.message : String(error);
              this.pushEvent('error', `Failed to ${type} Session ${sessionId}`);
            }
          },
          renameSessionFromMenu(session) {
            if (!session?.sessionId) return;
            const title = window.prompt(
              'Rename Session\n\nLeave blank to clear the custom name.',
              session.title || '',
            );
            if (title === null) return;
            const normalizedTitle = title.trim();
            this.beginSessionOperation(
              'rename',
              session.sessionId,
              { title: normalizedTitle || null },
            );
          },
          deleteSessionFromMenu(session) {
            if (!session?.sessionId) return;
            const label = session.title || this.shortSessionId(session.sessionId);
            if (!window.confirm(
              `Delete Session "${label}"?\n\n`
                + 'Its conversation history will be permanently removed. This cannot be undone.',
            )) {
              return;
            }
            this.beginSessionOperation('delete', session.sessionId);
          },
          upsertSession(session) {
            if (!session?.sessionId) return;
            const existingIndex = this.sessions.findIndex(
              entry => entry.sessionId === session.sessionId,
            );
            const next = [...this.sessions];
            if (existingIndex >= 0) next.splice(existingIndex, 1, session);
            else next.push(session);
            next.sort((left, right) =>
              (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0)
                || String(left.sessionId).localeCompare(String(right.sessionId)));
            this.sessions = next;
          },
          requestPermissionMode() {
            if (!this.isConnected || !this.form.sessionId || this.pendingPermissionRequestId !== null) return;
            const requestId = `permission-${this.nextPermissionRequestId++}`;
            this.pendingPermissionRequestId = requestId;
            this.sendJson({
              type: 'get_session_permission_mode',
              sessionId: this.form.sessionId,
            });
          },
          changePermissionMode(mode) {
            if (mode !== 'manual' && mode !== 'smart' && mode !== 'allow_all') return;
            if (!this.isConnected || !this.helloAcknowledged
              || this.pendingPermissionRequestId !== null || this.pendingSessionRequestId !== null) return;
            if (mode === this.permissionMode) return;
            if (mode === 'allow_all' && !this.sandboxEnabled) return;
            if (mode === 'allow_all' && !window.confirm(
              'Allow all tools for this Session?\n\n'
                + 'Eligible tool requests can run without asking in Sandbox-enabled Turns. Shell commands '
                + 'can run and files can change within the applicable policy. Executable and dependency '
                + 'integrity is not verified. This choice survives disconnect. New Turns use Manual while '
                + 'Sandbox is off and return to Allow All when it is re-enabled, unless you change the mode. '
                + 'Archiving or deleting the Session or restarting the Runtime clears the choice.',
            )) {
              return;
            }
            const sessionId = this.form.sessionId;
            const prefix = sessionId ? 'permission-' : DRAFT_PERMISSION_REQUEST_PREFIX;
            const requestId = `${prefix}${this.nextPermissionRequestId++}`;
            this.pendingPermissionRequestId = requestId;
            try {
              this.sendJson(sessionId
                ? { type: 'set_session_permission_mode', sessionId, mode }
                : { type: 'validate_session_permission_mode', requestId, mode });
            } catch (error) {
              this.pendingPermissionRequestId = null;
              this.pushEvent('channel_error', error.message);
              this.appendChatItem({ kind: 'error', label: 'Channel', text: error.message }, sessionId);
            }
          },
          selectPermissionMode(mode) {
            this.changePermissionMode(mode);
          },
          selectAppearance(appearance) {
            persistAppearance(appearance);
            this.appearance = appearance;
          },
          reasoningPickerOptions(kind) {
            return [
              'default',
              ...(kind === 'thinking' ? this.thinkingOptions : this.effortOptions),
            ];
          },
          isReasoningPickerOptionDisabled(kind, value) {
            if (value === 'default') return false;
            return kind === 'thinking'
              ? this.isThinkingOptionDisabled(value)
              : this.isEffortOptionDisabled(value);
          },
          selectReasoningOption(kind, value) {
            if (this.isReasoningPickerOptionDisabled(kind, value)) return;
            this.reasoningSelection[kind] = value;
          },
          selectModel(providerId, modelId) {
            const reference = Object.freeze({ providerId, modelId });
            if (!this.sameModelReference(this.modelSelection, reference)) {
              this.activeSessionState.inputBudgetSelection = 'unset';
            }
            this.modelSelection = reference;
            this.modelSelectionSource = 'user';
            this.reconcileReasoningSelection();
            this.reconcileInputBudgetSelection();
          },
          clearModelSelection() {
            this.modelSelection = null;
            this.modelSelectionSource = 'none';
            this.reasoningSelection.thinking = 'default';
            this.reasoningSelection.effort = 'default';
            this.activeSessionState.inputBudgetSelection = 'unset';
            this.closeSidebarTransientUi();
          },
          selectInputBudget(value) {
            const state = this.activeSessionState;
            state.inputBudgetSelection = value === 'model-default' || (
              typeof value === 'number' && Number.isSafeInteger(value) && value > 0
            ) ? value : reconcileInputBudgetSelection('unset', this.selectedModelInputTokenBudget);
          },
          reconcileInputBudgetSelection() {
            this.activeSessionState.inputBudgetSelection = reconcileInputBudgetSelection(
              this.activeSessionState.inputBudgetSelection,
              this.selectedModelInputTokenBudget,
            );
          },
          sameModelReference(left, right) {
            return left !== null
              && left !== undefined
              && right !== null
              && right !== undefined
              && left.providerId === right.providerId
              && left.modelId === right.modelId;
          },
          modelOptionToken(providerId, modelId) {
            return JSON.stringify([providerId, modelId]);
          },
          isSelectedModel(providerId, modelId) {
            return this.sameModelReference(
              { providerId, modelId },
              this.selectedModelReference,
            );
          },
          isRuntimeDefaultModel(providerId, modelId) {
            return this.sameModelReference(
              { providerId, modelId },
              this.availableRuntimeDefault(this.modelCatalog),
            );
          },
          catalogHasModel(catalog, reference) {
            if (!reference || !Array.isArray(catalog?.providers)) return false;
            return catalog.providers.some(provider =>
              provider?.providerId === reference.providerId
              && Array.isArray(provider.models)
              && provider.models.some(model => model?.modelId === reference.modelId));
          },
          availableRuntimeDefault(catalog) {
            const selection = catalog?.defaultSelection;
            if (selection?.state !== 'available' || !selection.reference) return null;
            return this.catalogHasModel(catalog, selection.reference)
              ? {
                  providerId: selection.reference.providerId,
                  modelId: selection.reference.modelId,
                }
              : null;
          },
          firstAvailableModel(catalog) {
            if (!Array.isArray(catalog?.providers)) return null;
            for (const provider of catalog.providers) {
              if (!provider || !Array.isArray(provider.models) || provider.models.length === 0) {
                continue;
              }
              const model = provider.models[0];
              if (model) {
                return { providerId: provider.providerId, modelId: model.modelId };
              }
            }
            return null;
          },
          applyModelCatalog(catalog) {
            if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.providers)) {
              this.pushEvent('model_catalog', 'Ignored malformed Model Catalog response');
              return;
            }
            this.modelCatalog = catalog;
            this.reconcileModelSelection(catalog);
            this.pushEvent(
              'model_catalog',
              `Loaded generation ${catalog.generation} with ${catalog.providers.length} provider(s)`,
            );
          },
          reconcileModelSelection(catalog) {
            const previousSelection = this.modelSelection
              ? { ...this.modelSelection }
              : null;
            const preserveUserSelection = this.modelSelectionSource === 'user'
              && this.catalogHasModel(catalog, previousSelection);
            if (preserveUserSelection) {
              this.modelSelection = Object.freeze(previousSelection);
              this.modelSelectionSource = 'user';
            } else {
              const runtimeDefault = this.availableRuntimeDefault(catalog);
              const fallback = this.firstAvailableModel(catalog);
              if (runtimeDefault) {
                this.modelSelection = Object.freeze(runtimeDefault);
                this.modelSelectionSource = 'default';
              } else if (fallback) {
                this.modelSelection = Object.freeze(fallback);
                this.modelSelectionSource = 'fallback';
              } else {
                this.clearModelSelection();
              }
            }
            this.reconcileReasoningSelection();
            this.reconcileInputBudgetSelection();
            this.closeSidebarTransientUi();
          },
          sendMessage() {
            if (!this.canSend) return;
            const text = this.draft.trim();
            const isSteer = this.isWaitingForReply;
            const hasAttachments = this.attachments.length > 0;

            let wireMessage;
            if (!hasAttachments) {
              wireMessage = text;
            } else {
              const blocks = [];
              if (text) blocks.push({ type: 'text', text });
              for (const a of this.attachments) {
                blocks.push({
                  type: 'image',
                  source: { type: 'base64', mediaType: a.mediaType, data: a.base64 },
                });
              }
              wireMessage = blocks;
            }

            this.appendChatItem({
              kind: 'user',
              label: 'You',
              text,
              isSteer,
              reasoning: this.currentReasoningPreference(),
              attachmentSummaries: this.attachments.map(a => ({
                type: 'image', mime: a.mediaType, bytes: a.sizeBytes,
              })),
            }, this.form.sessionId, { forceScroll: true });

            const pendingTurn = {
              message: wireMessage,
              modelReference: this.requestModelReference,
              reasoning: this.currentReasoningPreference(),
              inputTokenLimit: this.currentInputTokenLimit,
              isSteer,
              attachmentCount: this.attachments.length,
            };
            if (this.form.sessionId) {
              this.dispatchRunTurn(pendingTurn);
            } else {
              // A new Session is local empty-ID state until the first message requests an ID.
              const requestId = `session-${this.nextSessionRequestId++}`;
              this.pendingSessionRequestId = requestId;
              this.pendingFirstTurn = pendingTurn;
              this.sendJson({
                type: 'create_session',
                requestId,
                permissionMode: this.permissionMode,
              });
              this.pushEvent('create_session', 'Requested a Session for the first message');
            }
            this.draft = '';
            this.clearAttachments();
          },

          dispatchRunTurn(turn) {
            const state = this.activeSessionState;
            state.isSending = true;
            try {
              this.sendJson({
                type: 'run_turn',
                sessionId: this.form.sessionId,
                message: turn.message,
                options: {
                  ...(turn.modelReference ? { modelReference: turn.modelReference } : {}),
                  reasoning: turn.reasoning,
                  ...(turn.inputTokenLimit === undefined ? {} : { inputTokenLimit: turn.inputTokenLimit }),
                },
              });
            } catch (error) {
              state.isSending = false;
              this.pushEvent('send_error', error.message);
              this.appendChatItem({ kind: 'error', label: 'Channel', text: error.message });
              throw error;
            }
            this.pushEvent(
              turn.isSteer ? 'steer' : 'run_turn',
              `Sent ${turn.isSteer ? 'steer ' : ''}message to session ${this.form.sessionId}`
                + (turn.attachmentCount ? ` (${turn.attachmentCount} attachment${turn.attachmentCount !== 1 ? 's' : ''})` : ''),
            );
          },

          // ── Attachments ───────────────────────────────────────
          async ingestFiles(fileList) {
            const incoming = Array.from(fileList ?? []);
            if (incoming.length === 0) return;
            const state = this.activeSessionState;
            if (!this.selectedModelSupportsImages) {
              state.attachError = this.attachmentCapabilityExplanation;
              return;
            }
            const errors = validateAttachmentSelection(state.attachments, incoming);
            if (errors.length > 0) {
              state.attachError = `${errors.join('; ')}. No files from this selection were added.`;
              return;
            }

            try {
              const encoded = await Promise.all(incoming.map(async file => ({
                file,
                base64: await readFileAsBase64(file),
                animation: await detectAttachmentAnimation(file).catch(() => 'unknown'),
              })));
              if (!this.selectedModelSupportsImages) {
                state.attachError = this.attachmentCapabilityExplanation;
                return;
              }
              const commitErrors = validateAttachmentSelection(state.attachments, incoming);
              if (commitErrors.length > 0) {
                state.attachError = `${commitErrors.join('; ')}. No files from this selection were added.`;
                return;
              }
              const prepared = encoded.map(({ file, base64, animation }) => ({
                  id: this.nextId++,
                  file,
                  name: file.name,
                  mediaType: file.type,
                  sizeBytes: file.size,
                  base64,
                  animation,
                  previewUrl: URL.createObjectURL(file),
                }));
              state.attachments.push(...prepared);
              state.attachError = '';
            } catch (err) {
              state.attachError = `Failed to read the selected files (${err?.message || err}). No files were added.`;
            }
          },
          removeAttachment(id) {
            const idx = this.attachments.findIndex(a => a.id === id);
            if (idx >= 0) {
              URL.revokeObjectURL(this.attachments[idx].previewUrl);
              this.attachments.splice(idx, 1);
            }
          },
          clearAttachments() {
            for (const a of this.attachments) URL.revokeObjectURL(a.previewUrl);
            this.attachments = [];
          },
          resetComposer() {
            this.draft = '';
            this.clearAttachments();
            this.attachError = '';
          },

          // Send inbound `abort_turn`; server-side stops the current turn
          // and drops queued/followup messages for this session
          // (core-abort-spec.md §8.3 / §13). No inline ack — completion
          // is observed via run_end{stopReason:'aborted'} (special-cased
          // below in handleServerMessage's run_end branch).
          abortTurn() {
            if (!this.isConnected || !this.form.sessionId) return;
            try {
              this.sendJson({ type: 'abort_turn', sessionId: this.form.sessionId });
              this.pushEvent('abort_turn', `Sent abort_turn for session ${this.form.sessionId}`);
            } catch (err) {
              this.pushEvent('error', `Failed to send abort_turn: ${err?.message ?? err}`);
            }
          },
          abortTool(executionId) {
            const state = this.activeSessionState;
            if (!this.isConnected || !this.focusedSessionSubscribed
              || !state.backgroundTools.some(row => row.executionId === executionId && row.status === 'running')) return;
            state.backgroundToolError = '';
            try {
              this.sendJson({ type: 'abort_tool', executionId });
            } catch (error) {
              state.backgroundToolError = `Could not request Stop: ${error.message ?? error}`;
              this.pushEvent('abort_tool_error', state.backgroundToolError);
            }
          },
          resolveApproval(id, decision) {
            const request = this.pendingApprovals.get(id);
            if (!this.isConnected || !request || request.sessionId !== this.form.sessionId) return;
            this.sendJson({ type: 'approval_resolve', id, decision });
            this.pushEvent('approval', `${decision === 'allow' ? 'Allowed' : 'Denied'} ${request.toolName}`);
          },

          // ── Message handling ──────────────────────────────────
          handleServerMessage(raw) {
            const parsed = parseServerMessage(raw);
            if (!parsed.ok && parsed.reason === 'invalid_json') {
              this.pushEvent('parse', `Received non-JSON payload: ${String(raw).slice(0, 120)}`);
              return;
            }
            if (!parsed.ok) {
              this.pushEvent('parse', 'Ignored non-object server payload');
              return;
            }
            const message = parsed.message;
            switch (message.type) {
              case 'settings_action_result':
                try {
                  if (!this.settingsRequests?.receive(message)) this.pushEvent('settings', 'Ignored an unmatched Settings result.');
                } catch {
                  this.settingsRequests?.interrupt('invalid_response');
                  this.pushEvent('error', 'Malformed Settings result; reload saved settings before saving again.');
                }
                return;
              case 'hello_ack':
                this.transport?.markConnected();
                this.helloAcknowledged = true;
                this.lastStatusMessage = `Hello acknowledged as ${message.clientId}`;
                this.pushEvent('hello', `Server acknowledged client ${message.clientId}`);
                this.requestModelCatalog();
                this.startSessionRefresh();
                if (this.form.sessionId) {
                  this.requestSessionSubscription('subscribe_session', this.form.sessionId);
                }
                return;
              case 'sandbox_mode_changed':
                if (message.mode !== 'off' && message.mode !== 'strict' && message.mode !== 'permissive') {
                  this.pushEvent('sandbox', 'Ignored invalid Sandbox mode update');
                  return;
                }
                this.appliedSandboxMode = message.mode;
                this.pushEvent('sandbox', `Applied Sandbox mode is ${message.mode}`);
                return;
              case 'model_catalog':
                if (message.requestId !== this.pendingCatalogRequestId) {
                  this.pushEvent('model_catalog', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingCatalogRequestId = null;
                this.catalogAttemptAt = Date.now();
                this.applyModelCatalog(message.catalog);
                return;
              case 'session_created': {
                if (message.requestId !== this.pendingSessionRequestId || !this.pendingFirstTurn) {
                  this.pushEvent('session_created', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                const pendingTurn = this.pendingFirstTurn;
                this.pendingSessionRequestId = null;
                this.pendingFirstTurn = null;
                this.sessionStates[message.sessionId] = this.ensureSessionState('');
                delete this.sessionStates[''];
                this.form.sessionId = message.sessionId;
                this.focusedSessionSubscribed = true;
                if (message.permission?.sessionId === message.sessionId) {
                  this.permissionMode = message.permission.mode;
                  this.permissionChangedAt = message.permission.changedAt;
                }
                this.pushEvent('session_created', `Created session ${message.sessionId}`);
                this.dispatchRunTurn(pendingTurn);
                return;
              }
              case 'session_subscribed': {
                const pending = this.pendingSessionSubscription;
                if (
                  pending?.type !== 'subscribe_session'
                  || message.requestId !== pending.requestId
                  || message.sessionId !== pending.sessionId
                ) {
                  this.pushEvent('session_subscribed', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingSessionSubscription = null;
                this.focusedSessionSubscribed = true;
                this.requestPermissionMode();
                this.requestSessionHistory(message.sessionId, { latest: true });
                this.$refs.sidebarPanel?.closeMobileSidebar();
                this.pushEvent('session_subscribed', `Subscribed to Session ${message.sessionId}`);
                return;
              }
              case 'session_unsubscribed': {
                const pending = this.pendingSessionSubscription;
                if (
                  pending?.type !== 'unsubscribe_session'
                  || message.requestId !== pending.requestId
                  || message.sessionId !== pending.sessionId
                ) {
                  this.pushEvent('session_unsubscribed', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingSessionSubscription = null;
                this.activateFocusedSession(pending.targetSessionId);
                return;
              }
              case 'background_tools': {
                if (!this.focusedSessionSubscribed || message.sessionId !== this.form.sessionId) return;
                const state = this.activeSessionState;
                const rows = replaceBackgroundTools(state.backgroundTools, message.tools);
                if (!rows) {
                  this.pushEvent('client_protocol_error', 'Invalid background Tool snapshot');
                  return;
                }
                state.backgroundTools = rows;
                if (rows.length === 0) state.backgroundToolError = '';
                return;
              }
              case 'session_subscription_error': {
                const pending = this.pendingSessionSubscription;
                if (
                  pending?.type !== 'subscribe_session'
                  || message.requestId !== pending.requestId
                  || message.sessionId !== pending.sessionId
                ) {
                  this.pushEvent('session_subscription_error', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingSessionSubscription = null;
                this.sessionsError = `${message.code}: Session subscription failed.`;
                this.pushEvent('session_subscription_error', this.sessionsError);
                this.$refs.sidebarPanel?.closeMobileSidebar();
                return;
              }
              case 'session_permission_mode_validated': {
                const state = this.sessionStates[''];
                if (!state || typeof message.requestId !== 'string'
                  || state.pendingPermissionRequestId !== message.requestId
                  || !['manual', 'smart', 'allow_all'].includes(message.mode)) {
                  this.pushEvent('permission', 'Ignored invalid or unrelated permission validation.');
                  return;
                }
                state.pendingPermissionRequestId = null;
                state.permissionMode = message.mode;
                return;
              }
              case 'session_permission_mode_changed': {
                if (typeof message.sessionId !== 'string' || message.sessionId.length === 0) {
                  this.pushEvent('permission', 'Ignored permission update without a Session ID');
                  return;
                }
                const state = this.ensureSessionState(message.sessionId);
                if ((message.mode !== 'manual' && message.mode !== 'smart' && message.mode !== 'allow_all')
                  || !Number.isFinite(message.changedAt)
                  || message.changedAt < state.permissionChangedAt) {
                  this.pushEvent('permission', 'Ignored invalid or unrelated permission update');
                  return;
                }
                state.pendingPermissionRequestId = null;
                state.permissionMode = message.mode;
                state.permissionChangedAt = message.changedAt;
                this.pushEvent('permission', `Session permission mode is ${message.mode}`);
                return;
              }
              case 'sessions_listed':
                if (message.requestId !== this.pendingSessionsRequestId) {
                  this.pushEvent('sessions_listed', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.finishSessionListRequest();
                if (!Array.isArray(message.sessions)) {
                  this.sessionsError = 'Invalid Session list response.';
                  this.pushEvent('sessions_listed', this.sessionsError);
                  return;
                }
                this.sessions = message.sessions;
                this.sessionsError = '';
                this.pushEvent('sessions_listed', `Loaded ${message.sessions.length} Session(s)`);
                return;
              case 'session_history': {
                const state = this.ensureSessionState(message.sessionId);
                if (message.requestId !== state.pendingHistoryRequest?.requestId) {
                  this.pushEvent('session_history', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                const pending = state.pendingHistoryRequest;
                const pendingWasEarlier = Boolean(pending.beforeEntryId);
                const scrollAnchor = pendingWasEarlier
                  ? this.captureHistoryScrollAnchor(message.sessionId)
                  : null;
                const settlement = applyExecutionHistoryPage(this.sessionStates, message.sessionId, message);
                this.syncApprovalCards();
                if (settlement.refreshLatest) {
                  this.requestSessionHistory(message.sessionId, {
                    latest: true,
                    terminalTurnIds: settlement.deferredTerminalTurnIds,
                  });
                }
                if (
                  message.sessionId === this.form.sessionId
                ) {
                  if (settlement.pendingWasEarlier) {
                    this.restoreHistoryScrollAnchor(message.sessionId, scrollAnchor);
                  } else {
                    this.scrollChatToBottom(message.sessionId);
                  }
                }
                this.pushEvent('session_history', `Loaded ${message.items?.length ?? 0} message record(s)`);
                return;
              }
              case 'session_history_error': {
                const state = this.ensureSessionState(message.sessionId);
                if (message.requestId !== state.pendingHistoryRequest?.requestId) {
                  this.pushEvent('session_history', `Ignored unexpected error ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                const error = `${message.code}: ${message.message}`;
                const settlement = failHistoryRequest(state, error);
                if (settlement.refreshLatest) {
                  this.requestSessionHistory(message.sessionId, {
                    latest: true,
                    terminalTurnIds: settlement.deferredTerminalTurnIds,
                  });
                }
                this.pushEvent('session_history', error);
                return;
              }
              case 'session_renamed': {
                const pending = this.pendingSessionOperation;
                if (
                  pending?.type !== 'rename'
                  || message.requestId !== pending.requestId
                  || message.session?.sessionId !== pending.sessionId
                ) {
                  this.pushEvent('session_renamed', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingSessionOperation = null;
                this.upsertSession(message.session);
                this.sessionsError = '';
                this.pushEvent('session_renamed', `Renamed Session ${pending.sessionId}`);
                return;
              }
              case 'session_deleted': {
                const pending = this.pendingSessionOperation;
                if (
                  pending?.type !== 'delete'
                  || message.requestId !== pending.requestId
                  || message.sessionId !== pending.sessionId
                ) {
                  this.pushEvent('session_deleted', `Ignored unexpected response ${message.requestId ?? '(missing id)'}`);
                  return;
                }
                this.pendingSessionOperation = null;
                this.sessions = this.sessions.filter(
                  session => session.sessionId !== pending.sessionId,
                );
                delete this.sessionStates[pending.sessionId];
                if (this.form.sessionId === pending.sessionId) {
                  const replacement = this.sessions[0];
                  this.switchFocusedSession(replacement?.sessionId ?? '');
                }
                this.sessionsError = '';
                this.pushEvent('session_deleted', `Deleted Session ${pending.sessionId}`);
                return;
              }
              case 'approval_requested': {
                if (!this.validApproval(message)) {
                  this.pushEvent('error', 'Invalid Approval request.');
                  return;
                }
                this.pendingApprovals.set(message.id, message);
                this.syncApprovalCards();
                this.scrollChatToBottom(message.sessionId);
                this.pushEvent(
                  'approval',
                  `Approval requested for ${message.toolName} in ${this.shortSessionId(message.sessionId)}`,
                );
                return;
              }
              case 'session_approvals':
                if (message.requestId !== this.pendingApprovalsRequestId) return;
                this.finishApprovalsRequest();
                if (message.sessionId !== undefined || !Array.isArray(message.approvals)
                  || !message.approvals.every(request => this.validApproval(request))) {
                  this.pushEvent('error', 'Invalid pending Approval response.');
                  return;
                }
                this.pendingApprovals = new Map(message.approvals.map(request => [request.id, request]));
                this.syncApprovalCards();
                return;
              case 'session_approvals_error':
                if (message.requestId !== this.pendingApprovalsRequestId) return;
                this.finishApprovalsRequest();
                this.pushEvent('error', `${message.code}: ${message.message}`);
                return;
              case 'approval_closed': {
                const result = message.result;
                if (typeof message.id !== 'string' || !result
                  || (result.code === 'approved'
                    ? !['user', 'session_allow_all', 'smart_rule', 'smart_reviewer'].includes(result.source)
                    : !['policy_denied', 'user_denied', 'approval_unavailable', 'invalid_request',
                      'execution_timeout', 'aborted', 'failed'].includes(result.code)
                      || typeof result.message !== 'string')) {
                  this.pushEvent('error', 'Invalid Approval closure.');
                  return;
                }
                this.pendingApprovals.delete(message.id);
                this.markApprovalClosed(message.id, result);
                this.syncApprovalCards();
                this.pushEvent('approval', `Approval ${result.code}: ${message.id}`);
                return;
              }
              case 'channel_error':
                if (typeof message.executionId === 'string') {
                  const detail = `${message.code}: ${message.message}`;
                  if (this.activeSessionState.backgroundTools.some(row => row.executionId === message.executionId)) {
                    this.activeSessionState.backgroundToolError = detail;
                  }
                  this.pushEvent('abort_tool_error', detail);
                  return;
                }
                if (typeof message.requestId === 'string'
                  && message.requestId.startsWith(DRAFT_PERMISSION_REQUEST_PREFIX)) {
                  const state = this.sessionStates[''];
                  this.pushEvent('channel_error', `${message.code}: ${message.message}`);
                  if (state?.pendingPermissionRequestId === message.requestId) {
                    state.pendingPermissionRequestId = null;
                    this.appendChatItem({ kind: 'error', label: 'Channel', text: `${message.code}: ${message.message}` }, '');
                  }
                  return;
                }
                if (message.requestId && message.requestId === this.pendingCatalogRequestId) {
                  this.pendingCatalogRequestId = null;
                  this.catalogAttemptAt = Date.now();
                  this.modelCatalog = null;
                  this.pushEvent('channel_error', `${message.code}: ${message.message}`);
                  this.appendChatItem({ kind: 'error', label: 'Channel', text: `${message.code}: ${message.message}` });
                  return;
                }
                this.activeSessionState.isSending = false;
                this.pendingSessionRequestId = null;
                this.pendingFirstTurn = null;
                if (this.form.sessionId) {
                  this.pendingPermissionRequestId = null;
                }
                if (this.pendingSessionOperation !== null) {
                  this.pendingSessionOperation = null;
                  this.closeSidebarTransientUi();
                  this.sessionsError = `${message.code}: ${message.message}`;
                }
                if (this.pendingSessionsRequestId !== null) {
                  this.finishSessionListRequest();
                  this.sessionsError = `${message.code}: ${message.message}`;
                }
                this.pushEvent('channel_error', `${message.code}: ${message.message}`);
                this.appendChatItem({ kind: 'error', label: 'Channel', text: `${message.code}: ${message.message}` });
                return;
            }
            this.handleAgentEvent(message);
          },

          handleAgentEvent(event) {
            const toolOutput = event.type === 'tool_output_delta' || event.type === 'tool_output_terminal';
            const sessionId = toolOutput ? event.sessionId : resolveEventSessionId(event, this.form.sessionId);
            if (toolOutput && (typeof sessionId !== 'string' || !sessionId)) {
              this.pushEvent('client_protocol_error', 'Tool output requires a source Session');
              return;
            }
            const state = toolOutput ? this.sessionStates[sessionId] : this.ensureSessionState(sessionId);
            if (!state) return;
            if (event.type === 'tool_output_delta' && this.focusedSessionSubscribed
              && sessionId === this.form.sessionId
              && !applyBackgroundToolDelta(state.backgroundTools, event)) {
              this.pushEvent('client_protocol_error', 'Background Tool output requires text and a positive sequence');
            }
            const effects = applyAgentEvent(state, event, {
              clientId: this.form.clientId,
              nextId: () => this.nextId++,
            });
            for (const effect of effects) {
              switch (effect.type) {
                case 'event':
                  this.pushEvent(effect.title, effect.detail);
                  break;
                case 'protocol_error':
                  this.pushEvent('client_protocol_error', effect.detail);
                  break;
                case 'scroll':
                  this.scrollChatToBottom(
                    event.ancestorSessionIds?.includes(this.form.sessionId)
                      ? this.form.sessionId : sessionId,
                  );
                  break;
                case 'sync_approvals':
                  this.syncApprovalCards();
                  break;
                case 'refresh_history':
                  if (sessionId === this.form.sessionId
                    || event.ancestorSessionIds?.includes(this.form.sessionId)) {
                    this.requestSessionHistory(this.form.sessionId, {
                      latest: true,
                      ...(sessionId === this.form.sessionId
                        ? { terminalTurnId: effect.turnId } : {}),
                    });
                  }
                  break;
                case 'refresh_model_catalog':
                  if (sessionId !== this.form.sessionId) break;
                  this.clearModelSelection();
                  this.pushEvent(
                    'model_catalog',
                    'Selected model is unavailable; refreshing the Catalog for reselection',
                  );
                  this.requestModelCatalog();
                  break;
              }
              if ((event.type === 'subagent_start' || event.type === 'subagent_end')
                && event.ancestorSessionIds?.includes(this.form.sessionId)) {
                this.requestSessionHistory(this.form.sessionId, {
                  latest: true,
                  ...(this.activeSessionState.terminalTurnId === event.rootTurnId
                    ? { terminalTurnId: event.rootTurnId } : {}),
                });
              }
            }
          },

          appendChatItem(fields, sessionId = this.form.sessionId, options = {}) {
            const state = this.ensureSessionState(sessionId);
            const item = appendConversationItem(state, fields, {
              nextId: () => this.nextId++,
            });
            this.scrollChatToBottom(sessionId, { force: options.forceScroll === true });
            return item;
          },

          markApprovalClosed(approvalId, result) {
            for (const state of Object.values(this.sessionStates)) {
              applyApprovalClosed(state, approvalId, result);
            }
          },

          startNewSession() {
            this.sessionStates[''] = createSessionUiState(this.activeSessionState);
            this.switchFocusedSession('');
          },
          selectSession(session) {
            if (
              !session?.sessionId
              || this.pendingSessionRequestId !== null
              || this.pendingSessionSubscription?.owner === 'parent'
            ) {
              return;
            }
            this.switchFocusedSession(session.sessionId);
          },
          shortSessionId(sessionId) {
            return typeof sessionId === 'string' ? sessionId.slice(0, 8) : '';
          },
          formatSessionTime(timestamp) {
            if (!Number.isFinite(timestamp)) return '';
            return new Date(timestamp).toLocaleDateString([], {
              month: 'short',
              day: 'numeric',
            });
          },

          reconcileReasoningSelection() {
            this.closeSidebarTransientUi();
            if (
              this.reasoningSelection.thinking !== 'default'
              && !this.thinkingOptions.includes(this.reasoningSelection.thinking)
            ) {
              this.reasoningSelection.thinking = 'default';
            }
            if (
              this.reasoningSelection.effort !== 'default'
              && !this.effortOptions.includes(this.reasoningSelection.effort)
            ) {
              this.reasoningSelection.effort = 'default';
            }
          },
          isThinkingOptionDisabled(value) {
            return value === 'on' && this.reasoningSelection.effort === 'none';
          },
          isEffortOptionDisabled(value) {
            return this.reasoningSelection.thinking === 'off'
              && value !== 'none';
          },
          currentReasoningPreference() {
            return Object.freeze({
              ...(this.reasoningSelection.thinking !== 'default'
                ? { thinking: this.reasoningSelection.thinking }
                : {}),
              effort: this.reasoningSelection.effort,
            });
          },
          formatReasoningOption(value) {
            return value === 'xhigh'
              ? 'Extra high'
              : value.charAt(0).toUpperCase() + value.slice(1);
          },
          // ── Misc helpers ──────────────────────────────────────
          pushEvent(title, detail) {
            this.eventFeed.unshift({ id: this.nextEventId++, title, detail });
            if (this.eventFeed.length > MAX_EVENT_FEED_ITEMS) {
              this.eventFeed.length = MAX_EVENT_FEED_ITEMS;
            }
          },
          scrollChatToBottom(sessionId = this.form.sessionId, options = {}) {
            this.$refs.conversationPanel?.scrollToBottom(
              sessionId,
              options.force === true,
            );
          },
          captureHistoryScrollAnchor(sessionId) {
            return this.$refs.conversationPanel?.captureHistoryScrollAnchor(sessionId) ?? null;
          },
          restoreHistoryScrollAnchor(sessionId, anchor) {
            this.$refs.conversationPanel?.restoreHistoryScrollAnchor(sessionId, anchor);
          },
        },
      });
</script>

<template>
<SidebarPanel
  ref="sidebarPanel"
  :status-class="statusClass"
  :last-status-message="lastStatusMessage"
  :connection-status-label="connectionStatusLabel"
  :pending-session-request-id="pendingSessionRequestId"
  :pending-session-operation="pendingSessionOperation"
  :selected-session-id="form.sessionId"
  :chat-item-count="chatItems.length"
  :pending-sessions-request-id="pendingSessionsRequestId"
  :sessions="sessions"
  :sessions-error="sessionsError"
  :is-connected="isConnected"
  :permission-mode="permissionMode"
  :sandbox-enabled="sandboxEnabled"
  :pending-permission-request-id="pendingPermissionRequestId"
  :has-session-approvals="hasSessionApprovals"
  :format-session-time="formatSessionTime"
  :short-session-id="shortSessionId"
  @sidebar-visibility-changed="$refs.conversationPanel?.setSidebarOpen($event); $event && $refs.modelPicker?.closeTransientUi()"
  @transient-ui-opening="$refs.modelPicker?.closeTransientUi()"
  @mobile-sidebar-closed="$refs.conversationPanel?.getMobileSidebarTrigger()?.focus()"
  @start-new-session="startNewSession"
  @select-session="selectSession"
  @rename-session="renameSessionFromMenu"
  @delete-session="deleteSessionFromMenu"
  @select-permission-mode="selectPermissionMode"
  @open-settings="openSettings"
/>

<SettingsPanel
  :open="settingsOpen"
  :appearance="appearance"
  :connected="isConnected && helloAcknowledged"
  :execute="executeSettings"
  @close="settingsOpen = false"
  @catalog="applyModelCatalog"
  @select-appearance="selectAppearance"
/>

<main class="panel chat-shell">
  <div class="conversation-column">
    <ConversationPanel
      ref="conversationPanel"
      :current-session-label="currentSessionLabel"
      :pending-approval-count="pendingApprovalCount"
      :is-connected="isConnected"
      :connection-status="connectionStatus"
      :history-status="historyStatus"
      :displayed-chat-items="displayedChatItems"
      :session-id="form.sessionId"
      :items-by-session="executionPresentation.itemsBySession"
      :scopes="executionPresentation.scopes"
      :history-has-more="historyHasMore"
      :history-error="historyError"
      :can-retry-history="Boolean(activeSessionState.failedHistoryRequest)"
      @open-sidebar="openMobileSidebar"
      @load-earlier-history="loadEarlierHistory"
      @retry-history="retryHistory"
    />

    <BackgroundToolsPanel
      v-if="activeSessionState.backgroundTools.length"
      :key="form.sessionId"
      :tools="activeSessionState.backgroundTools"
      :error="activeSessionState.backgroundToolError"
      @stop="abortTool"
    />

    <ComposerPanel
      v-model="draft"
      :attachments="attachments"
      :attach-error="attachError"
      :selected-model-supports-images="selectedModelSupportsImages"
      :attachment-capability-explanation="attachmentCapabilityExplanation"
      :is-waiting-for-reply="isWaitingForReply"
      :is-connected="isConnected"
      :can-send="canSend"
      :pending-approval-count="pendingApprovalCount"
      @files="ingestFiles"
      @remove-attachment="removeAttachment"
      @reset="resetComposer"
      @abort="abortTurn"
      @send="sendMessage"
    >
      <template #controls>
        <ModelReasoningPicker
          ref="modelPicker"
          :model-catalog="modelCatalog"
          :available-models="availableModels"
          :available-model-providers="availableModelProviders"
          :model-picker-label="modelPickerLabel"
          :selected-model-details="selectedModelDetails"
          :model-controls-disabled="pendingApprovalCount > 0"
          :show-thinking-control="showThinkingControl"
          :show-effort-control="showEffortControl"
          :show-context-control="showContextControl"
          :reasoning-selection="reasoningSelection"
          :input-budget-selection="inputBudgetSelection"
          :input-budget-trigger-label="inputBudgetTriggerLabel"
          :input-budget-options="inputBudgetOptions"
          :reasoning-constraint-notice="reasoningConstraintNotice"
          :is-connected="isConnected"
          :format-reasoning-option="formatReasoningOption"
          :reasoning-picker-options="reasoningPickerOptions"
          :is-reasoning-picker-option-disabled="isReasoningPickerOptionDisabled"
          :model-option-token="modelOptionToken"
          :is-selected-model="isSelectedModel"
          :is-runtime-default-model="isRuntimeDefaultModel"
          @select-model="selectModel"
          @model-picker-opening="checkModelCatalogAge"
          @picker-opening="$refs.sidebarPanel?.closeTransientUi()"
          @select-reasoning-option="selectReasoningOption"
          @select-input-budget="selectInputBudget"
        />
      </template>
      <ApprovalPanel
        :session-id="form.sessionId"
        :approvals="focusedApprovals"
        :sources="approvalSources"
        :is-connected="isConnected"
        @resolve-approval="resolveApproval"
        @abort="abortTurn"
      />
    </ComposerPanel>
  </div>

</main>
</template>
