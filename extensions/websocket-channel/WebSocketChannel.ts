import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createServer, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isAbsolute, resolve, win32 } from 'node:path';

import {
  isChannelOperationError,
  ATTACHMENT_RAW_MAX_BYTES,
  projectApprovalRequest,
  sniffImage,
  type AgentEvent,
  type ApprovalClosedResult,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalRequestedEvent,
  type ApprovalClosedEvent,
  type Channel,
  type ChannelCompletion,
  type ChannelInteractionAdapter,
  type ChannelOperationErrorCode,
  type ChannelSandboxMode,
  type ChannelRunRequest,
  type ChannelRuntimeCapabilities,
  type ChannelEventRouting,
  type ExtensionLogger,
  type InboundContentBlock,
  type ModelCatalogSnapshot,
  type ReasoningPreference,
  SessionPermissionMode,
  SessionPermissionState,
  type TurnInteractionResponse,
} from 'my-agent/extension-api';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import {
  type ClientHttpResource,
  loadBuiltClientResources,
} from './client-assets.js';
import type { WebSocketExtensionConfig } from './config.js';
import {
  LOCAL_IMAGE_PREVIEW_PATH,
  WS_MAX_PAYLOAD_BYTES,
} from './websocket-constants.js';

const CLOSE_CODE_SUPERSEDED = 1000;
const CLOSE_CODE_MAX_CLIENTS = 1008;
const CLIENT_PATH_TOKEN = '__MY_AGENT_WEBSOCKET_PATH__';
const IMAGE_PREVIEW_TRANSFER_MS = 30_000;
const IMAGE_PREVIEW_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-disposition': 'inline',
};

type ChannelErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_MESSAGE'
  | 'UNSUPPORTED_MESSAGE'
  | 'SERVER_NOT_READY'
  | 'TOOL_EXECUTION_UNAVAILABLE'
  | 'TOOL_ABORT_FAILED'
  | ChannelOperationErrorCode;

type ClientMessage =
  | {
      type: 'hello';
      clientId: string;
    }
  | {
      type: 'run_turn';
      sessionId: string;
      message: string | InboundContentBlock[];
      options?: {
        modelReference?: ChannelRunRequest['modelReference'];
        reasoning?: ReasoningPreference;
        inputTokenLimit?: ChannelRunRequest['inputTokenLimit'];
      };
    }
  | {
      type: 'approval_resolve';
      id: string;
      decision: ApprovalDecision;
    }
  | {
      // core-abort-spec.md §13: single-direction inbound abort. No ack;
      // clients observe completion via `run_end{stopReason:'aborted'}`
      // (§13.1).
      type: 'abort_turn';
      sessionId: string;
    }
  | { type: 'abort_tool'; executionId: string }
  | {
      type: 'settings_action';
      requestId: string;
      action: string;
      input: unknown;
    }
  | {
      type: 'get_model_catalog';
      requestId: string;
    }
  | {
      type: 'create_session';
      requestId: string;
      permissionMode?: SessionPermissionMode;
    }
  | {
      type: 'subscribe_session' | 'unsubscribe_session';
      requestId: string;
      sessionId: string;
    }
  | {
      type: 'get_session_permission_mode';
      sessionId: string;
    }
  | {
      type: 'set_session_permission_mode';
      sessionId: string;
      mode: SessionPermissionMode;
    }
  | {
      type: 'validate_session_permission_mode';
      requestId: string;
      mode: SessionPermissionMode;
    }
  | {
      type: 'list_sessions';
      requestId: string;
      archived?: boolean;
    }
  | {
      type: 'get_session_approvals';
      requestId: string;
      sessionId?: string;
    }
  | {
      type: 'get_session';
      requestId: string;
      sessionId: string;
    }
  | {
      type: 'get_session_history';
      requestId: string;
      sessionId: string;
      beforeEntryId?: string;
      limit?: number;
    }
  | {
      type: 'rename_session';
      requestId: string;
      sessionId: string;
      title: string | null;
    }
  | {
      type: 'archive_session' | 'unarchive_session' | 'delete_session';
      requestId: string;
      sessionId: string;
    }
  | {
      type: 'fork_session';
      requestId: string;
      sessionId: string;
      entryId?: string;
    };

type OutboundMessage =
  | { type: 'hello_ack'; clientId: string }
  | { type: 'sandbox_mode_changed'; mode: ChannelSandboxMode }
  | ApprovalRequestedEvent
  | ApprovalClosedEvent
  | { type: 'channel_error'; code: ChannelErrorCode; message: string; requestId?: string; executionId?: string }
  | Record<string, unknown>;

const MAX_PREVIEW_BACKLOG_BYTES = 256 * 1024;

export type BrowserLauncher = (url: string) => Promise<void>;

interface WebSocketChannelSharedOptions {
  readonly config: WebSocketExtensionConfig;
  readonly logger: ExtensionLogger;
  readonly browserLauncher?: BrowserLauncher;
}

export type WebSocketChannelOptions = WebSocketChannelSharedOptions & (
  | {
      readonly clientFilePath: string;
      readonly clientVariants?: Readonly<Record<string, string>>;
      readonly clientAssetDirectoryPath?: never;
    }
  | {
      readonly clientAssetDirectoryPath: string;
      readonly clientFilePath?: never;
      readonly clientVariants?: never;
    }
);

class ProtocolError extends Error {
  constructor(readonly code: ChannelErrorCode, message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export class WebSocketChannel implements Channel {
  readonly id = 'websocket';
  readonly completion: Promise<ChannelCompletion>;
  readonly interaction: ChannelInteractionAdapter;

  private readonly host: string;
  private readonly path: string;
  private readonly clientPath: string;
  private readonly maxClients?: number;
  private readonly logger: ExtensionLogger;
  private readonly clientFilePath?: string;
  private readonly clientVariants: Readonly<Record<string, string>>;
  private readonly clientAssetDirectoryPath?: string;
  private readonly openBrowser: boolean;
  private readonly browserLauncher: BrowserLauncher;

  private server?: WebSocketServer;
  private httpServer?: HttpServer;
  private messageHandler?: (req: ChannelRunRequest) => Promise<void>;
  private interactionResponseHandler?: (response: TurnInteractionResponse) => void;

  private readonly clients = new Map<string, WebSocket>();
  private readonly imagePreviewReads = new Map<AbortController, Promise<void>>();
  private readonly sessions = new Map<string, Set<string>>();
  private readonly clientSessions = new Map<string, Set<string>>();
  private readonly socketClientIds = new WeakMap<WebSocket, string>();
  private readonly previewSendFailures = new WeakSet<WebSocket>();

  /**
   * Runtime capabilities are bound synchronously before Channel start.
   * Standalone use can leave them unavailable; dependent requests then fail
   * with SERVER_NOT_READY.
   */
  private runtimeCapabilities?: ChannelRuntimeCapabilities;
  private unsubscribePermissionModeChanged?: () => void;
  private unsubscribeSandboxModeChanged?: () => void;
  private unsubscribeBackgroundToolsChanged?: () => void;

  private started = false;
  private stopRequested = false;
  private settleCompletion!: (result: ChannelCompletion) => void;
  private completionSettled = false;
  private readonly sessionByOriginMessageId = new Map<string, string>();

  constructor(private readonly options: WebSocketChannelOptions) {
    this.host = options.config.host;
    this.path = options.config.webSocketPath;
    this.clientPath = options.config.clientPath;
    this.maxClients = options.config.maxClients;
    this.logger = options.logger;
    this.clientFilePath = options.clientFilePath;
    this.clientVariants = options.clientVariants ?? {};
    this.clientAssetDirectoryPath = options.clientAssetDirectoryPath;
    this.openBrowser = options.config.openBrowser;
    this.browserLauncher = options.browserLauncher ?? launchBrowser;
    this.completion = new Promise<ChannelCompletion>((resolve) => {
      this.settleCompletion = (result) => {
        if (this.completionSettled) return;
        this.completionSettled = true;
        resolve(Object.freeze(result));
      };
    });

    this.interaction = this.makeInteractionAdapter();
  }

  send(event: AgentEvent, routing?: ChannelEventRouting): void {
    if (event.type === 'user_message') {
      this.sessionByOriginMessageId.set(event.messageId, event.sessionId);
    } else if (event.type === 'run_start' && event.originMessageId) {
      this.sessionByOriginMessageId.delete(event.originMessageId);
    }
    const requestAudience = event.type === 'request_end' && event.originMessageId
      ? this.sessionByOriginMessageId.get(event.originMessageId)
      : undefined;
    if (event.type === 'request_end' && event.originMessageId) {
      this.sessionByOriginMessageId.delete(event.originMessageId);
    }
    const eventSessionId = 'sessionId' in event ? event.sessionId : requestAudience;
    if (!eventSessionId) return;
    const ancestorSessionIds = routing?.ancestorSessionIds
      ?? (event.type === 'subagent_start' || event.type === 'subagent_end'
        ? [event.callerSessionId] : []);
    const audienceKeys = [eventSessionId, ...ancestorSessionIds];
    const sessionAudience = new Set<string>();
    for (const key of audienceKeys) {
      for (const clientId of this.sessions.get(key) ?? []) sessionAudience.add(clientId);
    }
    if (sessionAudience.size === 0) return;

    if (event.type !== 'text_delta' && event.type !== 'thinking_delta'
      && event.type !== 'tool_output_delta') {
      this.logger.debug('broadcasting event to session audience', {
        channelId: this.id,
        eventType: event.type,
        sessionId: eventSessionId,
        audienceKeys,
        audienceSize: sessionAudience.size,
      });
    }

    const payload = {
      ...this.serializeEvent(event, eventSessionId),
      ...(routing === undefined ? {} : {
        rootTurnId: routing.rootTurnId, ancestorSessionIds: routing.ancestorSessionIds,
      }),
    };
    if (event.type === 'tool_output_delta' || event.type === 'tool_output_terminal') {
      const preview = event.type === 'tool_output_delta';
      const frame = JSON.stringify(payload);
      const bytes = preview ? Buffer.byteLength(frame, 'utf8') : 0;
      for (const clientId of sessionAudience) {
        const socket = this.clients.get(clientId);
        if (!socket || socket.readyState !== WebSocket.OPEN
          || (preview && socket.bufferedAmount + bytes > MAX_PREVIEW_BACKLOG_BYTES)) continue;
        try {
          socket.send(frame);
        } catch (error) {
          if (preview) {
            if (this.previewSendFailures.has(socket)) continue;
            this.previewSendFailures.add(socket);
          }
          this.logger.warn('Tool output socket send failed', {
            channelId: this.id, clientId, eventType: event.type,
            ...(preview ? {} : { error: error instanceof Error ? error.message : String(error) }),
          });
        }
      }
      return;
    }
    for (const clientId of sessionAudience) {
      const socket = this.clients.get(clientId);
      if (!socket || socket.readyState !== WebSocket.OPEN) continue;
      this.sendJson(socket, payload);
    }
  }

  onMessage(handler: (req: ChannelRunRequest) => Promise<void>): void {
    this.messageHandler = handler;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (!this.messageHandler) {
      const error = new Error('WebSocketChannel.start: no message handler registered');
      this.settleCompletion({ outcome: 'failed', phase: 'startup', error });
      throw error;
    }

    this.stopRequested = false;
    let clientsByPath: ReadonlyMap<string, ClientHttpResource>;
    try {
      clientsByPath = await this.loadClientResources();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.settleCompletion({ outcome: 'failed', phase: 'startup', error: failure });
      throw failure;
    }
    if (this.stopRequested) {
      throw new Error('WebSocketChannel.start: server closed before readiness');
    }

    const httpServer = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const requestPath = url.pathname;
      if (requestPath === LOCAL_IMAGE_PREVIEW_PATH) {
        const paths = url.searchParams.getAll('path');
        this.handleImagePreviewGet(
          request.method,
          paths.length === 1 ? paths[0] : undefined,
          response,
        );
        return;
      }
      const resource = clientsByPath.get(requestPath);
      if (resource === undefined || (request.method !== 'GET' && request.method !== 'HEAD')) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
      }
      response.writeHead(200, {
        'cache-control': resource.cacheControl,
        'content-type': resource.contentType,
      });
      response.end(request.method === 'HEAD' ? undefined : resource.body);
    });
    this.httpServer = httpServer;

    const server = new WebSocketServer({
      server: httpServer,
      path: this.path,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
    });
    this.server = server;

    server.on('connection', (socket, request) => {
      if (this.maxClients !== undefined && this.server && this.server.clients.size > this.maxClients) {
        socket.close(CLOSE_CODE_MAX_CLIENTS, 'max clients reached');
        return;
      }

      this.logger.info('client connected', {
        channelId: this.id,
        path: new URL(request.url ?? '/', 'http://localhost').pathname,
        remoteAddress: request.socket.remoteAddress,
      });

      socket.on('message', (raw) => {
        void this.handleRawMessage(socket, raw);
      });
      socket.on('close', () => {
        this.handleSocketClose(socket);
      });
      socket.on('error', (error) => {
        this.logger.warn('socket error', {
          channelId: this.id,
          error: error.message,
        });
      });
    });
    server.on('error', (error) => {
      if (this.started) {
        this.settleCompletion({ outcome: 'failed', phase: 'runtime', error });
      }
    });
    httpServer.once('close', () => {
      this.settleCompletion({
        outcome: 'closed',
        reason: this.stopRequested ? 'stopped' : 'transport_closed',
      });
    });
    httpServer.on('error', (error) => {
      if (this.started) {
        this.settleCompletion({ outcome: 'failed', phase: 'runtime', error });
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once('listening', resolve);
        httpServer.once('error', reject);
        httpServer.once('close', () => {
          reject(new Error('WebSocketChannel.start: server closed before readiness'));
        });
        httpServer.listen(this.options.config.port, this.host);
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (this.server === server) {
        this.server = undefined;
        this.httpServer = undefined;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        if (httpServer.listening) {
          await new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
          });
        }
      }
      this.settleCompletion({ outcome: 'failed', phase: 'startup', error: failure });
      throw failure;
    }

    this.started = true;
    this.unsubscribePermissionModeChanged =
      this.runtimeCapabilities?.chatSessions.onPermissionModeChanged((permission) => {
        this.broadcastPermissionMode(permission);
      });
    this.unsubscribeSandboxModeChanged =
      this.runtimeCapabilities?.sandbox.onModeChanged((mode) => {
        this.broadcastSandboxMode(mode);
      });
    this.unsubscribeBackgroundToolsChanged =
      this.runtimeCapabilities?.backgroundTools.onChanged(sessionId => {
        const audience = this.sessions.get(sessionId);
        if (!audience?.size) return;
        this.sendBackgroundTools(sessionId, [...audience].map(clientId => this.clients.get(clientId)));
      });
    this.logger.info('websocket channel started', {
      channelId: this.id,
      host: this.host,
      path: this.path,
      port: this.listeningPort(),
    });
    if (this.openBrowser) {
      try {
        await this.browserLauncher(this.clientUrl());
      } catch {
        this.logger.warn('browser launch failed', { channelId: this.id });
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopRequested) return;
    this.stopRequested = true;
    const imagePreviewReads = [...this.imagePreviewReads];
    for (const [abort] of imagePreviewReads) abort.abort();
    this.unsubscribePermissionModeChanged?.();
    this.unsubscribePermissionModeChanged = undefined;
    this.unsubscribeSandboxModeChanged?.();
    this.unsubscribeSandboxModeChanged = undefined;
    this.unsubscribeBackgroundToolsChanged?.();
    this.unsubscribeBackgroundToolsChanged = undefined;
    if (!this.server || !this.httpServer) {
      this.settleCompletion({ outcome: 'closed', reason: 'stopped' });
      return;
    }

    const server = this.server;
    const httpServer = this.httpServer;
    this.server = undefined;
    this.httpServer = undefined;
    this.started = false;

    for (const socket of server.clients) {
      socket.close(1001, 'server stopping');
    }

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      if (httpServer.listening) {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
      await Promise.all(imagePreviewReads.map(([, done]) => done));
      this.settleCompletion({ outcome: 'closed', reason: 'stopped' });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.settleCompletion({ outcome: 'failed', phase: 'shutdown', error: failure });
      throw failure;
    }

    this.clients.clear();
    this.sessions.clear();
    this.clientSessions.clear();
    this.logger.info('websocket channel stopped', { channelId: this.id });
  }

  private async loadClientResources(): Promise<ReadonlyMap<string, ClientHttpResource>> {
    if (this.clientAssetDirectoryPath !== undefined) {
      return loadBuiltClientResources({
        directoryPath: this.clientAssetDirectoryPath,
        clientPath: this.clientPath,
        webSocketPath: this.path,
      });
    }
    return this.loadLegacyClientResources();
  }

  private async loadLegacyClientResources(): Promise<ReadonlyMap<string, ClientHttpResource>> {
    if (this.clientFilePath === undefined) {
      throw new Error('WebSocketChannel.start: client source is not configured');
    }
    const clientFilesByPath = new Map<string, string>([[this.clientPath, this.clientFilePath]]);
    for (const [clientPath, clientFilePath] of Object.entries(this.clientVariants)) {
      if (clientFilesByPath.has(clientPath)) {
        throw new Error(`WebSocketChannel.start: duplicate client path "${clientPath}"`);
      }
      clientFilesByPath.set(clientPath, clientFilePath);
    }

    const clientsByPath = new Map<string, ClientHttpResource>();
    await Promise.all(
      Array.from(clientFilesByPath, async ([clientPath, clientFilePath]) => {
        clientsByPath.set(clientPath, Object.freeze({
          body: Buffer.from(await this.loadClientHtml(clientFilePath)),
          cacheControl: 'no-store',
          contentType: 'text/html; charset=utf-8',
        }));
      }),
    );
    return clientsByPath;
  }

  private async loadClientHtml(clientFilePath: string): Promise<string> {
    const source = await readFile(clientFilePath, 'utf8');
    if (!source.includes(CLIENT_PATH_TOKEN)) {
      throw new Error('WebSocketChannel.start: client asset is missing its path token');
    }
    const scriptSafePath = JSON.stringify(this.path).replaceAll('<', '\\u003c');
    return source.replaceAll(CLIENT_PATH_TOKEN, scriptSafePath);
  }

  private listeningPort(): number {
    const address = this.httpServer?.address();
    if (address === null || typeof address === 'string' || address === undefined) {
      throw new Error('WebSocketChannel: HTTP listener address is unavailable');
    }
    return (address as AddressInfo).port;
  }

  private clientUrl(): string {
    return `${this.clientOrigin()}${this.clientPath}`;
  }

  private clientOrigin(): string {
    const host = this.host === '0.0.0.0' || this.host === '::'
      ? '127.0.0.1'
      : this.host;
    const urlHost = host.includes(':') ? `[${host}]` : host;
    return new URL(`http://${urlHost}:${this.listeningPort()}`).origin;
  }

  private async handleRawMessage(socket: WebSocket, raw: RawData): Promise<void> {
    let validationRequestId: string | undefined;
    try {
      const message = this.parseMessage(raw);
      switch (message.type) {
        case 'hello':
          this.handleHello(socket, message);
          return;
        case 'run_turn':
          await this.handleRunTurn(socket, message);
          return;
        case 'approval_resolve':
          this.handleApprovalResolve(socket, message);
          return;
        case 'abort_turn':
          this.handleAbortTurn(socket, message);
          return;
        case 'abort_tool':
          await this.handleAbortTool(socket, message.executionId);
          return;
        case 'get_model_catalog':
          await this.handleGetModelCatalog(socket, message);
          return;
        case 'settings_action':
          await this.handleSettingsAction(socket, message);
          return;
        case 'create_session':
          await this.handleCreateSession(socket, message);
          return;
        case 'subscribe_session':
        case 'unsubscribe_session':
          await this.handleSessionSubscriptionRequest(socket, message);
          return;
        case 'validate_session_permission_mode':
          validationRequestId = message.requestId;
          await this.handlePermissionModeRequest(socket, message);
          return;
        case 'get_session_permission_mode':
        case 'set_session_permission_mode':
          await this.handlePermissionModeRequest(socket, message);
          return;
        case 'get_session_history':
          await this.handleSessionHistoryRequest(socket, message);
          return;
        case 'get_session_approvals':
          await this.handleSessionApprovalsRequest(socket, message);
          return;
        case 'list_sessions':
        case 'get_session':
        case 'rename_session':
        case 'archive_session':
        case 'unarchive_session':
        case 'delete_session':
        case 'fork_session':
          await this.handleSessionRequest(socket, message);
          return;
      }
    } catch (error) {
      if (error instanceof ProtocolError || isChannelOperationError(error)) {
        this.sendChannelError(socket, error.code, error.message, validationRequestId);
        return;
      }

      this.logger.warn('message handling failed', {
        channelId: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private parseMessage(raw: RawData): ClientMessage {
    const text = this.decodeRawMessage(raw);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProtocolError('INVALID_JSON', 'Message is not valid JSON.');
    }

    if (!isRecord(parsed)) {
      throw new ProtocolError('INVALID_MESSAGE', 'Message must be a JSON object.');
    }

    const type = readNonEmptyString(parsed.type, 'type');
    switch (type) {
      case 'hello':
        return {
          type,
          clientId: readNonEmptyString(parsed.clientId, 'clientId'),
        };
      case 'run_turn': {
        if ('model_reference' in parsed) {
          throw new ProtocolError(
            'INVALID_MESSAGE',
            'snake_case fields are not supported; use options.modelReference.',
          );
        }
        if ('model' in parsed || 'maxTokens' in parsed || 'requestOverride' in parsed
          || 'request_override' in parsed) {
          throw new ProtocolError(
            'INVALID_MESSAGE',
            'Legacy model/output-token override fields are not supported; use options.modelReference.',
          );
        }
        if ('maxLlmCalls' in parsed) {
          throw new ProtocolError(
            'INVALID_MESSAGE',
            'maxLlmCalls is execution policy and is not accepted on run_turn.',
          );
        }
        if ('modelReference' in parsed || 'reasoning' in parsed) {
          throw new ProtocolError(
            'INVALID_MESSAGE',
            'run_turn.modelReference and run_turn.reasoning are retired top-level fields; use run_turn.options.',
          );
        }
        assertOnlyKeys(parsed, ['type', 'sessionId', 'message', 'options'], 'run_turn');
        return {
          type,
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
          message: readRunTurnMessage(parsed.message),
          ...(parsed.options === undefined ? {} : { options: readRunTurnOptions(parsed.options) }),
        };
      }
      case 'approval_resolve': {
        const decision = parsed.decision;
        if (decision !== 'allow' && decision !== 'deny') {
          throw new ProtocolError('INVALID_MESSAGE', 'decision must be allow or deny.');
        }
        return {
          type,
          id: readNonEmptyString(parsed.id, 'id'),
          decision,
        };
      }
      case 'abort_turn':
        return {
          type,
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
        };
      case 'abort_tool':
        assertOnlyKeys(parsed, ['type', 'executionId'], type);
        return { type, executionId: readNonEmptyString(parsed.executionId, 'executionId') };
      case 'get_model_catalog':
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
        };
      case 'settings_action':
        assertOnlyKeys(parsed, ['type', 'requestId', 'action', 'input'], type);
        if (!Object.hasOwn(parsed, 'input')) {
          throw new ProtocolError('INVALID_MESSAGE', 'settings_action requires input.');
        }
        return {
          type, requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          action: readNonEmptyString(parsed.action, 'action'), input: parsed.input,
        };
      case 'create_session':
        assertOnlyKeys(parsed, ['type', 'requestId', 'permissionMode'], type);
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          permissionMode: readOptionalPermissionMode(parsed.permissionMode, 'permissionMode'),
        };
      case 'subscribe_session':
      case 'unsubscribe_session':
        assertOnlyKeys(parsed, ['type', 'requestId', 'sessionId'], type);
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
        };
      case 'get_session_permission_mode':
        assertOnlyKeys(parsed, ['type', 'sessionId'], type);
        return {
          type,
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
        };
      case 'set_session_permission_mode':
        assertOnlyKeys(parsed, ['type', 'sessionId', 'mode'], type);
        return {
          type,
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
          mode: readPermissionMode(parsed.mode, 'mode'),
        };
      case 'validate_session_permission_mode':
        assertOnlyKeys(parsed, ['type', 'requestId', 'mode'], type);
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          mode: readPermissionMode(parsed.mode, 'mode'),
        };
      case 'list_sessions':
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          archived: readOptionalBoolean(parsed.archived, 'archived'),
        };
      case 'get_session_approvals':
        assertOnlyKeys(parsed, ['type', 'requestId', 'sessionId'], type);
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readOptionalNonEmptyString(parsed.sessionId, 'sessionId'),
        };
      case 'get_session':
      case 'archive_session':
      case 'unarchive_session':
      case 'delete_session':
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
        };
      case 'get_session_history':
        assertOnlyKeys(
          parsed,
          ['type', 'requestId', 'sessionId', 'beforeEntryId', 'limit'],
          type,
        );
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
          beforeEntryId: readOptionalNonEmptyString(parsed.beforeEntryId, 'beforeEntryId'),
          limit: readOptionalBoundedPositiveInteger(parsed.limit, 'limit', 100),
        };
      case 'rename_session':
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
          title: readNullableString(parsed.title, 'title'),
        };
      case 'fork_session':
        return {
          type,
          requestId: readNonEmptyString(parsed.requestId, 'requestId'),
          sessionId: readNonEmptyString(parsed.sessionId, 'sessionId'),
          entryId: readOptionalNonEmptyString(parsed.entryId, 'entryId'),
        };
      default:
        throw new ProtocolError('UNSUPPORTED_MESSAGE', `Unsupported message type: ${type}`);
    }
  }

  private handleHello(socket: WebSocket, message: Extract<ClientMessage, { type: 'hello' }>): void {
    const currentClientId = this.socketClientIds.get(socket);
    if (currentClientId && currentClientId !== message.clientId) {
      throw new ProtocolError('INVALID_MESSAGE', 'A socket cannot switch clientId after hello.');
    }

    const previousSocket = this.clients.get(message.clientId);
    if (previousSocket && previousSocket !== socket) {
      this.clearClientSessionAudiences(message.clientId);
    }
    this.clients.set(message.clientId, socket);
    this.socketClientIds.set(socket, message.clientId);

    this.logger.info('client hello acknowledged', {
      channelId: this.id,
      clientId: message.clientId,
      replacedExistingConnection: Boolean(previousSocket && previousSocket !== socket),
    });

    // One logical connection owns a clientId; stale close events are ignored.
    if (previousSocket && previousSocket !== socket) {
      this.logger.info('closing superseded client connection', {
        channelId: this.id,
        clientId: message.clientId,
      });
      previousSocket.close(CLOSE_CODE_SUPERSEDED, 'superseded by newer connection');
    }

    this.sendJson(socket, {
      type: 'hello_ack',
      clientId: message.clientId,
    });
    this.sendSandboxModeSnapshot(socket);
  }

  private sendSandboxModeSnapshot(socket: WebSocket): void {
    const capability = this.runtimeCapabilities?.sandbox;
    if (!capability) return;
    let mode: ChannelSandboxMode;
    try {
      mode = capability.getMode();
    } catch (error) {
      this.logger.warn('sandbox mode snapshot failed', {
        channelId: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.sendJson(socket, { type: 'sandbox_mode_changed', mode });
  }

  private broadcastSandboxMode(mode: ChannelSandboxMode): void {
    for (const [clientId, socket] of this.clients) {
      try {
        this.sendJson(socket, { type: 'sandbox_mode_changed', mode });
      } catch (error) {
        this.logger.warn('sandbox mode broadcast failed', {
          channelId: this.id,
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async handleRunTurn(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'run_turn' }>,
  ): Promise<void> {
    const clientId = this.requireBoundClientId(socket);
    const handler = this.messageHandler;
    if (!handler) {
      throw new ProtocolError('SERVER_NOT_READY', 'Message handler is not ready.');
    }
    if (!this.clientSessions.get(clientId)?.has(message.sessionId)) {
      throw new ProtocolError(
        'INVALID_MESSAGE',
        'run_turn requires an active subscription for the Session.',
      );
    }

    const options = message.options ?? {};
    this.logger.info('run_turn received', {
      channelId: this.id,
      clientId,
      sessionId: message.sessionId,
      hasModelOverride: options.modelReference !== undefined,
      messageLength: typeof message.message === 'string' ? message.message.length : undefined,
      blockCount: Array.isArray(message.message) ? message.message.length : undefined,
    });
    await handler({
      clientId,
      sessionId: message.sessionId,
      message: message.message,
      ...(options.modelReference ? { modelReference: options.modelReference } : {}),
      ...(options.reasoning ? { reasoning: options.reasoning } : {}),
      ...(options.inputTokenLimit === undefined
        ? {}
        : { inputTokenLimit: options.inputTokenLimit }),
    });
  }

  private handleApprovalResolve(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'approval_resolve' }>,
  ): void {
    const clientId = this.requireBoundClientId(socket);
    if (!this.options.config.approval) {
      throw new ProtocolError('UNSUPPORTED_MESSAGE', 'Approval is not enabled for this channel.');
    }
    this.logger.info('approval response received', {
      channelId: this.id,
      clientId,
      approvalId: message.id,
      decision: message.decision,
    });
    this.dispatchApprovalSubmission(message.id, message.decision);
  }

  // ── Abort（core-abort-spec.md §13）────────────────────────────

  bindRuntimeCapabilities(capabilities: ChannelRuntimeCapabilities): void {
    this.runtimeCapabilities = capabilities;
    this.logger.debug('Runtime capabilities bound', { channelId: this.id });
  }

  private async handleAbortTool(socket: WebSocket, executionId: string): Promise<void> {
    try {
      this.requireBoundClientId(socket);
      const capability = this.runtimeCapabilities?.backgroundTools;
      if (!capability) throw new ProtocolError('SERVER_NOT_READY', 'Runtime Tool control is not bound.');
      if (!await capability.abort(executionId)) {
        throw new ProtocolError('TOOL_EXECUTION_UNAVAILABLE', 'Tool execution is unavailable.');
      }
    } catch (error) {
      if (!(error instanceof ProtocolError)) {
        this.logger.warn('Tool cancellation dispatch failed', { executionId, error: String(error) });
      }
      this.sendJson(socket, {
        type: 'channel_error',
        executionId,
        code: error instanceof ProtocolError ? error.code : 'TOOL_ABORT_FAILED',
        message: error instanceof ProtocolError ? error.message : 'Tool cancellation could not be requested.',
      });
    }
  }

  private async handleGetModelCatalog(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'get_model_catalog' }>,
  ): Promise<void> {
    this.requireBoundClientId(socket);
    if (!this.runtimeCapabilities) {
      throw new ProtocolError('SERVER_NOT_READY', 'Runtime Model Catalog is not bound.');
    }
    let snapshot: ModelCatalogSnapshot;
    try {
      snapshot = await this.runtimeCapabilities.modelCatalog.getSnapshot();
    } catch (error) {
      this.logger.warn('model catalog query failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.sendJson(socket, {
        type: 'channel_error', code: 'SERVER_NOT_READY',
        message: 'Runtime Model Catalog is not ready.', requestId: message.requestId,
      });
      return;
    }
    this.sendJson(socket, {
      type: 'model_catalog',
      requestId: message.requestId,
      catalog: toWireModelCatalog(snapshot),
    });
  }

  private async handleSettingsAction(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'settings_action' }>,
  ): Promise<void> {
    this.requireBoundClientId(socket);
    const request = { requestId: message.requestId, action: message.action, input: message.input };
    if (!this.runtimeCapabilities) {
      this.sendJson(socket, {
        type: 'settings_action_result', requestId: request.requestId, action: request.action, ok: false,
        error: { code: 'settings_not_ready', message: 'Runtime Settings are not bound.' },
      });
      return;
    }
    try {
      const result = await this.runtimeCapabilities.settings.execute(request);
      this.sendJson(socket, { type: 'settings_action_result', ...result });
    } catch {
      this.logger.error('Runtime Settings request failed', { channelId: this.id });
      this.sendJson(socket, {
        type: 'settings_action_result', requestId: message.requestId, action: message.action, ok: false,
        error: { code: 'settings_failed', message: 'The Settings operation failed; its outcome could not be confirmed.' },
      });
    }
  }

  private async handleCreateSession(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'create_session' }>,
  ): Promise<void> {
    const clientId = this.requireBoundClientId(socket);
    const { sessionId, permission } = await this.invokeSessionOperation((capability) =>
      capability.createSession({
        ...(message.permissionMode === undefined ? {} : { permissionMode: message.permissionMode }),
        originClientId: clientId,
      }));
    this.requireBoundClientId(socket);
    this.registerSessionAudience(clientId, sessionId);
    this.sendJson(socket, {
      type: 'session_created',
      requestId: message.requestId,
      sessionId,
      permission,
    });
    this.sendBackgroundTools(sessionId, [socket]);
  }

  private async handlePermissionModeRequest(
    socket: WebSocket,
    message: Extract<
      ClientMessage,
      { type: 'get_session_permission_mode' | 'set_session_permission_mode' | 'validate_session_permission_mode' }
    >,
  ): Promise<void> {
    const clientId = this.requireBoundClientId(socket);
    if (message.type === 'validate_session_permission_mode') {
      await this.invokeSessionOperation((capability) => capability.validatePermissionMode(message.mode));
      this.sendJson(socket, {
        type: 'session_permission_mode_validated',
        requestId: message.requestId,
        mode: message.mode,
      });
      return;
    }
    const permission = message.type === 'get_session_permission_mode'
      ? await this.invokeSessionOperation((capability) =>
          capability.getPermissionMode(message.sessionId))
      : await this.invokeSessionOperation((capability) =>
          capability.setPermissionMode({
            sessionId: message.sessionId,
            mode: message.mode,
            originClientId: clientId,
          }));
    this.sendJson(socket, {
      type: 'session_permission_mode_changed',
      ...toWirePermissionMode(permission),
    });
  }

  private broadcastPermissionMode(permission: SessionPermissionState): void {
    const audience = this.sessions.get(permission.sessionId);
    if (!audience) return;
    for (const clientId of audience) {
      if (clientId === permission.changedByClientId) continue;
      const socket = this.clients.get(clientId);
      if (socket?.readyState === WebSocket.OPEN) {
        this.sendJson(socket, {
          type: 'session_permission_mode_changed',
          ...toWirePermissionMode(permission),
        });
      }
    }
  }

  private sendBackgroundTools(sessionId: string, sockets: readonly (WebSocket | undefined)[]): void {
    const capability = this.runtimeCapabilities?.backgroundTools;
    if (!capability) return;
    let tools: ReturnType<typeof capability.list>;
    try {
      tools = capability.list(sessionId);
    } catch (error) {
      this.logger.warn('Background Tool list read failed', { sessionId, error: String(error) });
      return;
    }
    for (const socket of sockets) {
      if (!socket) continue;
      try {
        this.sendJson(socket, { type: 'background_tools', sessionId, tools });
      } catch (error) {
        this.logger.warn('Background Tool list send failed', { sessionId, error: String(error) });
      }
    }
  }

  private async handleSessionSubscriptionRequest(
    socket: WebSocket,
    message: Extract<
      ClientMessage,
      { type: 'subscribe_session' | 'unsubscribe_session' }
    >,
  ): Promise<void> {
    const clientId = this.requireBoundClientId(socket);
    if (message.type === 'unsubscribe_session') {
      this.unregisterSessionAudience(clientId, message.sessionId);
      this.sendJson(socket, {
        type: 'session_unsubscribed',
        requestId: message.requestId,
        sessionId: message.sessionId,
      });
      return;
    }

    try {
      await this.invokeSessionObservation((capability) =>
        capability.resolveSession(message.sessionId));
    } catch (error) {
      const code = error instanceof ProtocolError || isChannelOperationError(error)
        ? error.code : 'SERVER_NOT_READY';
      this.sendJson(socket, {
        type: 'session_subscription_error',
        requestId: message.requestId,
        sessionId: message.sessionId,
        code,
      });
      return;
    }
    this.requireBoundClientId(socket);
    this.registerSessionAudience(clientId, message.sessionId);
    this.sendJson(socket, {
      type: 'session_subscribed',
      requestId: message.requestId,
      sessionId: message.sessionId,
    });
    this.sendBackgroundTools(message.sessionId, [socket]);
  }

  private async handleSessionHistoryRequest(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'get_session_history' }>,
  ): Promise<void> {
    this.requireBoundClientId(socket);
    try {
      const page = await this.invokeSessionObservation((capability) => capability.getHistory({
        sessionId: message.sessionId,
        ...(message.beforeEntryId === undefined
          ? {}
          : { beforeEntryId: message.beforeEntryId }),
        ...(message.limit === undefined ? {} : { limit: message.limit }),
      }));
      this.sendJson(socket, {
        type: 'session_history',
        requestId: message.requestId,
        ...page,
      });
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.sendJson(socket, {
          type: 'session_history_error',
          requestId: message.requestId,
          sessionId: message.sessionId,
          code: error.code,
          message: error.message,
        });
        return;
      }

      throw error;
    }
  }

  private handleImagePreviewGet(
    method: string | undefined,
    imagePath: string | undefined,
    response: ServerResponse,
  ): void {
    const respond = (status: number, message: string) => {
      if (response.headersSent || response.destroyed || response.writableEnded) return;
      response.writeHead(status, { ...IMAGE_PREVIEW_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
      response.end(message);
    };
    if (method !== 'GET') {
      respond(405, 'Method not allowed');
      return;
    }
    if (!imagePath || this.stopRequested) {
      respond(400, 'An absolute image path is required');
      return;
    }
    const normalizedPath = normalizeAbsoluteImagePath(imagePath);
    if (!normalizedPath) {
      respond(400, 'An absolute image path is required');
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!response.writableFinished) abort.abort(); };
    response.once('close', onClose);
    const timer = setTimeout(() => abort.abort(), IMAGE_PREVIEW_TRANSFER_MS);
    const onAbort = () => {
      if (response.headersSent) response.destroy();
      else respond(504, 'Image preview timed out');
    };
    abort.signal.addEventListener('abort', onAbort, { once: true });

    const done = (async () => {
      try {
        abort.signal.throwIfAborted();
        const handle = await open(
          normalizedPath,
          process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NONBLOCK,
        );
        let bytes: Buffer;
        try {
          const stats = await handle.stat();
          if (!stats.isFile()) {
            respond(400, 'Image source must be a regular file');
            return;
          }
          if (stats.size > ATTACHMENT_RAW_MAX_BYTES) {
            respond(413, 'Image exceeds the byte limit');
            return;
          }
          const buffer = Buffer.alloc(ATTACHMENT_RAW_MAX_BYTES + 1);
          let length = 0;
          while (length < buffer.length) {
            abort.signal.throwIfAborted();
            const result = await handle.read(buffer, length, buffer.length - length, length);
            if (result.bytesRead === 0) break;
            length += result.bytesRead;
          }
          abort.signal.throwIfAborted();
          if (length > ATTACHMENT_RAW_MAX_BYTES) {
            respond(413, 'Image exceeds the byte limit');
            return;
          }
          bytes = buffer.subarray(0, length);
        } finally {
          await handle.close();
        }

        const inspected = sniffImage(bytes);
        if (!inspected.ok) {
          respond(415, 'Unsupported or unreadable image');
          return;
        }
        if (!abort.signal.aborted && !response.destroyed) {
          response.writeHead(200, {
            ...IMAGE_PREVIEW_HEADERS,
            'content-type': inspected.metadata.mediaType,
            'content-length': bytes.length,
          });
          response.end(bytes);
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          this.logger.warn('Image preview read failed', {
            channelId: this.id,
            error: error instanceof Error ? error.message : String(error),
          });
          respond(404, 'Image is unavailable');
        }
      }
    })().finally(() => {
      clearTimeout(timer);
      response.off('close', onClose);
      abort.signal.removeEventListener('abort', onAbort);
      this.imagePreviewReads.delete(abort);
    });
    this.imagePreviewReads.set(abort, done);
  }

  private async handleSessionApprovalsRequest(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'get_session_approvals' }>,
  ): Promise<void> {
    this.requireBoundClientId(socket);
    try {
      const sessionId = message.sessionId;
      if (sessionId !== undefined) {
        await this.invokeSessionObservation((capability) => capability.resolveSession(sessionId));
      }
      // Read and send synchronously after validation: later closures cannot be overtaken.
      this.requireBoundClientId(socket);
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!this.runtimeCapabilities) {
        throw new ProtocolError('SERVER_NOT_READY', 'Runtime Approvals are not bound.');
      }
      const approvals = this.isAcceptableApproval({})
        ? this.runtimeCapabilities.approvals.getPending(sessionId).map(projectApprovalRequest) : [];
      this.sendJson(socket, {
        type: 'session_approvals',
        requestId: message.requestId,
        ...(sessionId === undefined ? {} : { sessionId }),
        approvals,
      });
    } catch (error) {
      const code = error instanceof ProtocolError || isChannelOperationError(error)
        ? error.code : 'SERVER_NOT_READY';
      this.sendJson(socket, {
        type: 'session_approvals_error',
        requestId: message.requestId,
        ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
        code,
        message: error instanceof Error ? error.message : 'Runtime Approvals are not ready.',
      });
    }
  }

  private async handleSessionRequest(
    socket: WebSocket,
    message: Exclude<
      ClientMessage,
      { type: 'hello' | 'run_turn' | 'approval_resolve' | 'abort_turn' | 'get_model_catalog' | 'settings_action' | 'create_session' | 'subscribe_session' | 'unsubscribe_session' | 'get_session_permission_mode' | 'set_session_permission_mode' | 'validate_session_permission_mode' | 'get_session_approvals' }
    >,
  ): Promise<void> {
    this.requireBoundClientId(socket);
    switch (message.type) {
      case 'list_sessions': {
        const sessions = await this.invokeSessionOperation((capability) =>
          capability.listSessions(message.archived === undefined
            ? undefined
            : { archived: message.archived }));
        this.sendJson(socket, { type: 'sessions_listed', requestId: message.requestId, sessions });
        return;
      }
      case 'get_session': {
        const session = await this.invokeSessionObservation((capability) =>
          capability.resolveSession(message.sessionId));
        this.sendJson(socket, { type: 'session_retrieved', requestId: message.requestId, session });
        return;
      }
      case 'rename_session': {
        const session = await this.invokeSessionOperation((capability) =>
          capability.renameSession(message.sessionId, message.title));
        this.sendJson(socket, { type: 'session_renamed', requestId: message.requestId, session });
        return;
      }
      case 'archive_session': {
        const session = await this.invokeSessionOperation((capability) =>
          capability.archiveSession(message.sessionId));
        this.sendJson(socket, { type: 'session_archived', requestId: message.requestId, session });
        return;
      }
      case 'unarchive_session': {
        const session = await this.invokeSessionOperation((capability) =>
          capability.unarchiveSession(message.sessionId));
        this.sendJson(socket, { type: 'session_unarchived', requestId: message.requestId, session });
        return;
      }
      case 'delete_session':
        await this.invokeSessionOperation((capability) =>
          capability.deleteSession(message.sessionId));
        this.sendJson(socket, {
          type: 'session_deleted',
          requestId: message.requestId,
          sessionId: message.sessionId,
        });
        return;
      case 'fork_session': {
        const session = await this.invokeSessionOperation((capability) =>
          capability.forkSession(message.sessionId, message.entryId));
        this.sendJson(socket, { type: 'session_forked', requestId: message.requestId, session });
        return;
      }
    }
  }

  private async invokeSessionOperation<T>(
    operation: (capability: ChannelRuntimeCapabilities['chatSessions']) => Promise<T> | T,
  ): Promise<T> {
    const capability = this.runtimeCapabilities?.chatSessions;
    if (!capability) {
      throw new ProtocolError('SERVER_NOT_READY', 'Runtime Chat Session capability is not bound.');
    }
    try {
      return await operation(capability);
    } catch (error) {
      if (isChannelOperationError(error)) {
        throw new ProtocolError(error.code, error.message);
      }
      throw new ProtocolError('SERVER_NOT_READY', 'Runtime Chat Session capability is not ready.');
    }
  }

  private async invokeSessionObservation<T>(
    operation: (capability: ChannelRuntimeCapabilities['sessionObservation']) => Promise<T> | T,
  ): Promise<T> {
    const capability = this.runtimeCapabilities?.sessionObservation;
    if (!capability) {
      throw new ProtocolError(
        'SERVER_NOT_READY',
        'Runtime Session observation capability is not bound.',
      );
    }
    try {
      return await operation(capability);
    } catch (error) {
      if (isChannelOperationError(error)) {
        throw new ProtocolError(error.code, error.message);
      }
      throw new ProtocolError(
        'SERVER_NOT_READY',
        'Runtime Session observation capability is not ready.',
      );
    }
  }

  /**
  * `abort_turn` relies on parseMessage for a non-empty sessionId. Under the
  * single-trust-domain assumption, any initialized client may abort a Session.
  * Completion arrives through run_end; there is no inline acknowledgment.
   */
  private handleAbortTurn(
    socket: WebSocket,
    message: Extract<ClientMessage, { type: 'abort_turn' }>,
  ): void {
    const clientId = this.requireBoundClientId(socket);
    if (!this.runtimeCapabilities) {
      this.logger.warn('abort_turn received but Runtime capabilities not bound; ignoring', {
        channelId: this.id,
        clientId,
        sessionId: message.sessionId,
      });
      return;
    }
    const result = this.runtimeCapabilities.abort.abortTurn(message.sessionId);
    this.logger.info('abort_turn dispatched', {
      channelId: this.id,
      clientId,
      sessionId: message.sessionId,
      aborted: result.aborted,
      dropped: result.dropped,
    });
  }

  private handleSocketClose(socket: WebSocket): void {
    const clientId = this.socketClientIds.get(socket);
    if (!clientId) return;

    this.socketClientIds.delete(socket);
    // A stale close from the replaced socket must not clear the new owner.
    if (this.clients.get(clientId) !== socket) {
      this.logger.debug('ignoring stale socket close', {
        channelId: this.id,
        clientId,
      });
      return;
    }

    this.clients.delete(clientId);

    this.clearClientSessionAudiences(clientId);

    this.logger.info('client disconnected', {
      channelId: this.id,
      clientId,
    });
  }

  private requireBoundClientId(socket: WebSocket): string {
    if (socket.readyState !== WebSocket.OPEN) {
      throw new ProtocolError('SERVER_NOT_READY', 'Connection is no longer open.');
    }
    const clientId = this.socketClientIds.get(socket);
    if (!clientId) {
      throw new ProtocolError('SERVER_NOT_READY', 'hello must complete before business messages.');
    }
    if (this.clients.get(clientId) !== socket) {
      throw new ProtocolError('INVALID_MESSAGE', 'This connection has been superseded.');
    }
    return clientId;
  }

  // Session audiences route realtime events and requests, not decision authority or UI state.
  private registerSessionAudience(clientId: string, sessionId: string): void {
    let clientIds = this.sessions.get(sessionId);
    if (!clientIds) {
      clientIds = new Set<string>();
      this.sessions.set(sessionId, clientIds);
    }
    clientIds.add(clientId);

    let sessionIds = this.clientSessions.get(clientId);
    if (!sessionIds) {
      sessionIds = new Set<string>();
      this.clientSessions.set(clientId, sessionIds);
    }
    // The reverse index removes only this client's Session memberships on disconnect.
    sessionIds.add(sessionId);

    this.logger.debug('session audience registered', {
      channelId: this.id,
      clientId,
      sessionId,
      sessionAudienceSize: clientIds.size,
      clientSessionCount: sessionIds.size,
    });
  }

  private unregisterSessionAudience(clientId: string, sessionId: string): void {
    const clientIds = this.sessions.get(sessionId);
    clientIds?.delete(clientId);
    if (clientIds?.size === 0) {
      this.sessions.delete(sessionId);
    }

    const sessionIds = this.clientSessions.get(clientId);
    sessionIds?.delete(sessionId);
    if (sessionIds?.size === 0) {
      this.clientSessions.delete(clientId);
    }

    this.logger.debug('session audience unregistered', {
      channelId: this.id,
      clientId,
      sessionId,
      sessionAudienceSize: clientIds?.size ?? 0,
      clientSessionCount: sessionIds?.size ?? 0,
    });
  }

  private clearClientSessionAudiences(clientId: string): void {
    const sessionIds = this.clientSessions.get(clientId);
    if (!sessionIds) return;
    for (const sessionId of [...sessionIds]) {
      this.unregisterSessionAudience(clientId, sessionId);
    }
  }

  private makeInteractionAdapter(): ChannelInteractionAdapter {
    return {
      canAcceptApproval: (request) => this.isAcceptableApproval(request),
      sendInteractionRequest: (request) => {
        if (request.kind !== 'approval') {
          throw new Error(`WebSocketChannel does not support interaction kind: ${request.kind}`);
        }
        return this.sendApprovalRequestMessage(request);
      },
      sendInteractionClosed: (request, result) => {
        if (request.kind !== 'approval') {
          throw new Error(`WebSocketChannel does not support interaction kind: ${request.kind}`);
        }
        this.sendApprovalClosedMessage(request, result);
      },
      onInteractionResponse: (handler) => {
        this.interactionResponseHandler = handler;
      },
    };
  }

  private dispatchApprovalSubmission(id: string, decision: ApprovalDecision): void {
    if (this.interactionResponseHandler) {
      this.logger.debug('routing approval submission through interaction adapter', {
        channelId: this.id,
        approvalId: id,
        decision,
      });
      this.interactionResponseHandler({
        id,
        kind: 'approval',
        outcome: 'submitted',
        decision,
      });
      return;
    }

    throw new ProtocolError('UNSUPPORTED_MESSAGE', 'Approval is not enabled for this channel.');
  }

  private isAcceptableApproval(request: Pick<ApprovalRequest, 'originChannelId'>): boolean {
    return this.options.config.approval && this.started && !this.stopRequested
      && (request.originChannelId === undefined || request.originChannelId === this.id);
  }

  private sendApprovalRequestMessage(
    request: ApprovalRequest,
  ): { status: 'accepted' } | { status: 'unavailable'; reason: 'delivery_failed' } {
    if (!this.isAcceptableApproval(request)) {
      return { status: 'unavailable', reason: 'delivery_failed' };
    }
    for (const clientId of this.sessions.get(request.sessionId) ?? []) {
      const socket = this.clients.get(clientId);
      if (socket) this.sendJson(socket, {
        type: 'approval_requested',
        ...projectApprovalRequest(request),
      });
    }
    return { status: 'accepted' };
  }

  private sendApprovalClosedMessage(
    request: Pick<ApprovalRequest, 'id' | 'sessionId' | 'turnId' | 'callId' | 'originChannelId'>,
    result: ApprovalClosedResult,
  ): void {
    if (!this.options.config.approval) return;
    if (request.originChannelId !== undefined && request.originChannelId !== this.id) return;
    for (const socket of this.clients.values()) this.sendJson(socket, {
      type: 'approval_closed',
      id: request.id,
      result,
    });
  }

  private sendChannelError(socket: WebSocket, code: ChannelErrorCode, message: string, requestId?: string): void {
    this.sendJson(socket, {
      type: 'channel_error',
      code,
      message,
      ...(requestId === undefined ? {} : { requestId }),
    });
  }

  private sendJson(socket: WebSocket, payload: OutboundMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(payload));
  }

  private serializeEvent(event: AgentEvent, eventSessionId: string): Record<string, unknown> {
    if (event.type === 'request_end') {
      return {
        ...event,
        sessionId: eventSessionId,
      };
    }
    if (event.type === 'error') {
      // Error objects stringify to {}; project the message explicitly.
      return {
        ...event,
        error: event.error.message,
      };
    }
    return event as unknown as Record<string, unknown>;
  }

  private decodeRawMessage(raw: RawData): string {
    if (typeof raw === 'string') return raw;
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf-8');
    if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf-8');
    return raw.toString('utf-8');
  }
}

function toWireModelCatalog(snapshot: ModelCatalogSnapshot): Record<string, unknown> {
  const defaultSelection = snapshot.defaultSelection.state === 'unset'
    ? { state: 'unset' }
    : {
        state: snapshot.defaultSelection.state,
        reference: {
          providerId: snapshot.defaultSelection.reference.providerId,
          modelId: snapshot.defaultSelection.reference.modelId,
        },
        ...(snapshot.defaultSelection.state === 'unavailable'
          ? { reason: snapshot.defaultSelection.reason }
          : {}),
      };
  return {
    generation: snapshot.generation,
    defaultSelection,
    providers: snapshot.providers.map((provider) => ({
      providerId: provider.providerId,
      displayName: provider.displayName,
      models: provider.models.map((model) => ({
        modelId: model.modelId,
        displayName: model.displayName,
        ...(model.inputTokenBudget !== undefined
          && Number.isSafeInteger(model.inputTokenBudget) && model.inputTokenBudget > 0
          ? { inputTokenBudget: model.inputTokenBudget }
          : {}),
        ...(model.capabilities
          ? {
              capabilities: {
                ...(model.capabilities.toolUse !== undefined
                  ? { toolUse: model.capabilities.toolUse }
                  : {}),
                ...(model.capabilities.mediaKinds !== undefined
                  ? { mediaKinds: [...model.capabilities.mediaKinds] }
                  : {}),
                ...(model.capabilities.reasoning !== undefined
                  ? {
                      reasoning: {
                        ...(model.capabilities.reasoning.thinking !== undefined
                          ? { thinking: [...model.capabilities.reasoning.thinking] }
                          : {}),
                        ...(model.capabilities.reasoning.efforts !== undefined
                          ? { efforts: [...model.capabilities.reasoning.efforts] }
                          : {}),
                      },
                    }
                  : {}),
              },
            }
          : {}),
      })),
    })),
  };
}

function normalizeAbsoluteImagePath(value: string): string | undefined {
  if (!value || value.includes('\0') || value.trim() !== value || !isAbsolute(value)) return undefined;
  if (process.platform === 'win32') {
    const root = win32.parse(value).root;
    if (root.length === 1 || root.startsWith('\\\\')) return undefined;
  }
  return resolve(value);
}

function toWirePermissionMode(
  permission: SessionPermissionState,
): Pick<SessionPermissionState, 'sessionId' | 'mode' | 'changedAt'> {
  return {
    sessionId: permission.sessionId,
    mode: permission.mode,
    changedAt: permission.changedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ProtocolError('INVALID_MESSAGE', `${field} must be a non-empty string.`);
  }
  return value;
}

function readRunTurnOptions(value: unknown): NonNullable<Extract<ClientMessage, { type: 'run_turn' }>['options']> {
  if (!isPlainRecord(value)) {
    throw new ProtocolError('INVALID_MESSAGE', 'run_turn.options must be a plain object.');
  }
  assertOnlyKeys(value, ['modelReference', 'reasoning', 'inputTokenLimit'], 'run_turn.options');
  const inputTokenLimit = value.inputTokenLimit;
  if (
    inputTokenLimit !== undefined
    && (typeof inputTokenLimit !== 'number' || !Number.isSafeInteger(inputTokenLimit) || inputTokenLimit <= 0)
  ) {
    throw new ProtocolError(
      'INVALID_MESSAGE',
      'run_turn.options.inputTokenLimit must be a positive safe integer.',
    );
  }
  return {
    ...(value.modelReference === undefined
      ? {}
      : { modelReference: readOptionalModelReference(value.modelReference) }),
    ...(value.reasoning === undefined
      ? {}
      : { reasoning: readOptionalReasoningPreference(value.reasoning) }),
    ...(inputTokenLimit === undefined ? {} : { inputTokenLimit }),
  };
}

function readOptionalModelReference(
  value: unknown,
): ChannelRunRequest['modelReference'] | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ProtocolError('INVALID_MESSAGE', 'modelReference must be an object.');
  }
  assertOnlyKeys(value, ['providerId', 'modelId'], 'modelReference');
  return {
    providerId: readNonEmptyString(value.providerId, 'modelReference.providerId'),
    modelId: readOpaqueModelId(value.modelId, 'modelReference.modelId'),
  };
}

function readOptionalReasoningPreference(
  value: unknown,
): ReasoningPreference | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ProtocolError('INVALID_MESSAGE', 'reasoning must be an object.');
  }
  assertOnlyKeys(value, ['thinking', 'effort'], 'reasoning');
  const thinking = value.thinking;
  const effort = value.effort;
  if (thinking !== undefined && thinking !== 'on' && thinking !== 'off') {
    throw new ProtocolError('INVALID_MESSAGE', 'reasoning.thinking must be on or off.');
  }
  if (
    effort !== undefined
    && effort !== 'default'
    && effort !== 'none'
    && effort !== 'minimal'
    && effort !== 'low'
    && effort !== 'medium'
    && effort !== 'high'
    && effort !== 'xhigh'
    && effort !== 'max'
  ) {
    throw new ProtocolError('INVALID_MESSAGE', 'reasoning.effort is not supported.');
  }
  if (thinking === 'on' && effort === 'none') {
    throw new ProtocolError('INVALID_MESSAGE', 'reasoning on conflicts with effort none.');
  }
  if (
    thinking === 'off'
    && effort !== undefined
    && effort !== 'default'
    && effort !== 'none'
  ) {
    throw new ProtocolError('INVALID_MESSAGE', 'reasoning off conflicts with the effort.');
  }
  return {
    ...(thinking === undefined ? {} : { thinking }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function readOpaqueModelId(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ProtocolError('INVALID_MESSAGE', `${field} must be a string.`);
  }
  return value;
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  const allowedKeys = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unknown) {
    throw new ProtocolError('INVALID_MESSAGE', `${field}.${unknown} is not supported.`);
  }
}

function readOptionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ProtocolError('INVALID_MESSAGE', `${field} must be a positive integer.`);
  }
  return value;
}

function readOptionalBoundedPositiveInteger(
  value: unknown,
  field: string,
  maximum: number,
): number | undefined {
  const integer = readOptionalPositiveInteger(value, field);
  if (integer !== undefined && integer > maximum) {
    throw new ProtocolError(
      'INVALID_MESSAGE',
      `${field} must be no greater than ${maximum}.`,
    );
  }
  return integer;
}

/**
 * Wire-level shape check for `run_turn.message`. Accepts either a non-empty string
 * or an array of `InboundContentBlock`. Channel layer does NOT validate business
 * rules (MIME, byte budgets, etc.) — those belong to the media pipeline.
 */
function readRunTurnMessage(value: unknown): string | InboundContentBlock[] {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      throw new ProtocolError('INVALID_MESSAGE', 'message must be a non-empty string or content-block array.');
    }

    return value;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new ProtocolError('INVALID_MESSAGE', 'message must be a non-empty string or content-block array.');
  }
  const blocks: InboundContentBlock[] = [];
  for (let i = 0; i < value.length; i++) {
    blocks.push(parseInboundContentBlock(value[i], i));
  }
  return blocks;
}

function parseInboundContentBlock(value: unknown, index: number): InboundContentBlock {
  if (!isRecord(value)) {
    throw new ProtocolError('INVALID_MESSAGE', `message[${index}] must be an object.`);
  }
  const type = value.type;
  if (type === 'text') {
    if (typeof value.text !== 'string') {
      throw new ProtocolError('INVALID_MESSAGE', `message[${index}].text must be a string.`);
    }
    return { type: 'text', text: value.text };
  }
  if (type === 'image') {
    const source = value.source;
    if (!isRecord(source) || source.type !== 'base64') {
      throw new ProtocolError('INVALID_MESSAGE', `message[${index}].source must be {type:'base64',...}.`);
    }
    const mediaType = source.mediaType;
    if (
      mediaType !== 'image/png'
      && mediaType !== 'image/jpeg'
      && mediaType !== 'image/webp'
      && mediaType !== 'image/gif'
    ) {
      throw new ProtocolError('INVALID_MESSAGE', `message[${index}].source.mediaType unsupported at wire layer.`);
    }
    if (typeof source.data !== 'string' || source.data.length === 0) {
      throw new ProtocolError('INVALID_MESSAGE', `message[${index}].source.data must be a non-empty string.`);
    }
    return {
      type: 'image',
      source: { type: 'base64', mediaType, data: source.data },
    };
  }
  throw new ProtocolError('INVALID_MESSAGE', `message[${index}].type unsupported.`);
}

function readOptionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return readNonEmptyString(value, field);
}

function readNullableString(value: unknown, field: string): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new ProtocolError('INVALID_MESSAGE', `${field} must be a string or null.`);
}

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new ProtocolError('INVALID_MESSAGE', `${field} must be a boolean.`);
}

function readPermissionMode(value: unknown, field: string): SessionPermissionMode {
  if (value !== 'manual' && value !== 'smart' && value !== 'allow_all') {
    throw new ProtocolError('INVALID_MESSAGE', `${field} must be manual, smart or allow_all.`);
  }
  return value;
}

function readOptionalPermissionMode(
  value: unknown,
  field: string,
): SessionPermissionMode | undefined {
  return value === undefined ? undefined : readPermissionMode(value, field);
}

async function launchBrowser(url: string): Promise<void> {
  const command = process.platform === 'win32'
    ? 'rundll32.exe'
    : process.platform === 'darwin'
      ? 'open'
      : 'xdg-open';
  const args = process.platform === 'win32'
    ? ['url.dll,FileProtocolHandler', url]
    : [url];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}