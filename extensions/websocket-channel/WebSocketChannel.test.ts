import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { WebSocket } from 'ws';
import {
  ATTACHMENT_RAW_MAX_BYTES,
  ChannelOperationError,
  projectApprovalRequest,
  type ExtensionLogger,
  type ApprovalInteractionRequest,
  type ApprovalClosedResult,
  type ChannelRuntimeCapabilities,
  type ChannelSandboxMode,
  type AgentEvent,
  type ModelCatalogSnapshot,
} from 'my-agent/extension-api';
import {
  WebSocketChannel,
  type BrowserLauncher,
  type WebSocketChannelOptions,
} from './WebSocketChannel.js';
import type { WebSocketExtensionConfig } from './config.js';
import { LOCAL_IMAGE_PREVIEW_PATH } from './websocket-constants.js';
import { SettingsManager } from '../../src/runtime/settings/index.js';
import type { RuntimeReloadResult } from '../../src/runtime/composition/runtime-composition.js';
import { createBuiltinLlmProviderUnit } from '../../src/builtins/providers/builtin/index.js';
import { RuntimeDeadlineBudget, DEFAULT_RUNTIME_DEADLINE_POLICY, createSystemRuntimeDeadlineDriver } from '../../src/runtime/runtime-deadline.js';
import { SessionPermissionRegistry } from '../../src/runtime/session/SessionPermissionRegistry.js';
import { createExecTool } from '../../src/builtins/tools/environment/process/exec-tool.js';
import { processRegistry } from '../../src/builtins/tools/environment/process/process-registry.js';
import { DefaultAsyncToolExecutionFramework } from '../../src/core/runner/async-tools/framework.js';
import { ToolExecutionRuntimeState } from '../../src/core/runner/async-tools/runtime-state.js';
import { SessionExecutions } from '../../src/core/runner/async-tools/session-executions.js';
import { SessionManager } from '../../src/core/session/index.js';
import { object, parseSection } from './client/src/client/settings.js';

const CLIENT_FILE_PATH = fileURLToPath(
  new URL('./test-fixtures/legacy-client.html', import.meta.url),
);
const CLIENT_VARIANT_FILE_PATH = fileURLToPath(
  new URL('./test-fixtures/legacy-client-variant.html', import.meta.url),
);
const logger: ExtensionLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};
const temporaryDirectories: string[] = [];

describe('WebSocketChannel', () => {
  let channel: WebSocketChannel | undefined;
  const clients: WebSocket[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close();
    }
    await channel?.stop();
    channel = undefined;
    await Promise.all(temporaryDirectories.splice(0).map(
      path => rm(path, { recursive: true, force: true }),
    ));
  });

  it('requires an onMessage handler before start', async () => {
    channel = createChannel({ port: 0 });
    await expect(channel.start()).rejects.toThrow('WebSocketChannel.start: no message handler registered');
    await expect(channel.completion).resolves.toEqual(
      expect.objectContaining({ outcome: 'failed', phase: 'startup' }),
    );
  });

  it('reports listening readiness separately from terminal stop completion', async () => {
    channel = createChannel({ port: 0 });
    channel.onMessage(async () => undefined);
    let completed = false;
    void channel.completion.then(() => {
      completed = true;
    });

    await channel.start();
    await Promise.resolve();
    expect(completed).toBe(false);

    await channel.stop();
    await expect(channel.completion).resolves.toEqual({ outcome: 'closed', reason: 'stopped' });
  });

  it('rejects startup and cleans up when the configured port is occupied', async () => {
    const occupyingServer = createServer();
    occupyingServer.listen(0, '127.0.0.1');
    await once(occupyingServer, 'listening');
    const address = occupyingServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Occupied test listener address is unavailable');
    }

    try {
      channel = createChannel({ port: address.port });
      channel.onMessage(async () => undefined);

      await expect(channel.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
      await expect(channel.completion).resolves.toEqual(
        expect.objectContaining({ outcome: 'failed', phase: 'startup' }),
      );
      expect((channel as unknown as { server?: unknown }).server).toBeUndefined();
      expect((channel as unknown as { httpServer?: unknown }).httpServer).toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => {
        occupyingServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });

  it('serves the packaged client and derives its WebSocket URL from the listener', async () => {
    channel = createChannel({ port: 0 });
    channel.onMessage(async () => undefined);
    await channel.start();

    const response = await fetch(clientUrl(channel));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = await response.text();
    expect(html).toContain('const SOCKET_PATH = "/ws";');
    expect(html).not.toContain('__MY_AGENT_WEBSOCKET_PATH__');
    const variantResponse = await fetch(`${clientUrl(channel)}chat2.html`);
    expect(variantResponse.status).toBe(200);
    expect(variantResponse.headers.get('content-type')).toContain('text/html');
    const variantHtml = await variantResponse.text();
    expect(variantHtml).toContain('<title>Legacy Client Variant Fixture</title>');
    expect(variantHtml).toContain('const SOCKET_PATH = "/ws";');
    expect(variantHtml).not.toContain('__MY_AGENT_WEBSOCKET_PATH__');
    await expect(fetch(`${clientUrl(channel)}missing`)).resolves.toMatchObject({ status: 404 });
  });

  it('serves a built Client asset inventory from a nested Client path', async () => {
    const directoryPath = await createBuiltClientFixture();
    channel = createBuiltClientChannel(directoryPath, { clientPath: '/nested/chat' });
    channel.onMessage(async () => undefined);
    await channel.start();

    const builtClientUrl = new URL('/nested/chat', clientUrl(channel));
    const htmlResponse = await fetch(builtClientUrl);
    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get('cache-control')).toBe('no-store');
    expect(htmlResponse.headers.get('content-type')).toContain('text/html');
    const html = await htmlResponse.text();
    expect(html).not.toContain('__MY_AGENT_CLIENT_CONFIG_JSON__');
    expect(html).toContain('{"webSocketPath":"/ws"}');

    const scriptUrl = new URL('./assets/app-123.js', builtClientUrl);
    const scriptResponse = await fetch(scriptUrl);
    expect(scriptResponse.status).toBe(200);
    expect(scriptResponse.headers.get('cache-control')).toContain('immutable');
    expect(scriptResponse.headers.get('content-type')).toContain('text/javascript');
    expect(await scriptResponse.text()).toBe('console.log("client");');

    const styleUrl = new URL('./assets/app-123.css', builtClientUrl);
    const styleResponse = await fetch(styleUrl);
    expect(styleResponse.status).toBe(200);
    expect(styleResponse.headers.get('content-type')).toContain('text/css');
    expect(await styleResponse.text()).toBe(':root { color: black; }');

    const headResponse = await fetch(scriptUrl, { method: 'HEAD' });
    expect(headResponse.status).toBe(200);
    expect(await headResponse.text()).toBe('');
    await expect(fetch(new URL('/chat2.html', builtClientUrl)))
      .resolves.toMatchObject({ status: 404 });
    await expect(fetch(new URL('/nested/missing.js', builtClientUrl)))
      .resolves.toMatchObject({ status: 404 });
    await expect(fetch(new URL('/nested/%2e%2e/package.json', builtClientUrl)))
      .resolves.toMatchObject({ status: 404 });
  });

  it('rejects built Client assets that collide with the WebSocket path', async () => {
    const directoryPath = await createBuiltClientFixture();
    channel = createBuiltClientChannel(directoryPath, {
      clientPath: '/nested/chat',
      webSocketPath: '/nested/assets/app-123.js',
    });
    channel.onMessage(async () => undefined);

    await expect(channel.start()).rejects.toThrow(
      'duplicate client resource path "/nested/assets/app-123.js"',
    );
  });

  it('rejects source maps in the built Client inventory', async () => {
    const directoryPath = await createBuiltClientFixture();
    await writeFile(join(directoryPath, 'assets', 'app-123.js.map'), '{}');
    channel = createBuiltClientChannel(directoryPath);
    channel.onMessage(async () => undefined);

    await expect(channel.start()).rejects.toThrow('client dist contains a source map');
  });

  it('escapes runtime configuration injected into the built Client', async () => {
    const directoryPath = await createBuiltClientFixture();
    channel = createBuiltClientChannel(directoryPath, {
      webSocketPath: '/</script><script>alert(1)</script>',
    });
    channel.onMessage(async () => undefined);
    await channel.start();

    const html = await (await fetch(clientUrl(channel))).text();

    expect(html).toContain('\\u003c/script>');
    expect(html).not.toContain('"</script><script>alert(1)</script>"');
  });

  it('requires exactly one runtime configuration token in the built Client', async () => {
    const directoryPath = await createBuiltClientFixture();
    await writeFile(
      join(directoryPath, 'index.html'),
      '__MY_AGENT_CLIENT_CONFIG_JSON____MY_AGENT_CLIENT_CONFIG_JSON__',
    );
    channel = createBuiltClientChannel(directoryPath);
    channel.onMessage(async () => undefined);

    await expect(channel.start()).rejects.toThrow(
      'client asset must contain exactly one config token',
    );
  });

  it('escapes the configured WebSocket path before embedding it in the client script', async () => {
    channel = createChannel({ port: 0, webSocketPath: '/</script><script>alert(1)</script>' });
    channel.onMessage(async () => undefined);
    await channel.start();

    const html = await (await fetch(clientUrl(channel))).text();

    expect(html).toContain('\\u003c/script>');
    expect(html).not.toContain('"/</script><script>alert(1)</script>"');
  });

  it('opens the browser only when explicitly enabled and contains launch failure', async () => {
    const browserLauncher = vi.fn<BrowserLauncher>().mockRejectedValue(new Error('launch failed'));
    channel = createChannel({ port: 0 }, browserLauncher);
    channel.onMessage(async () => undefined);
    await channel.start();
    expect(browserLauncher).not.toHaveBeenCalled();
    await channel.stop();

    channel = createChannel({ port: 0, openBrowser: true }, browserLauncher);
    channel.onMessage(async () => undefined);
    await expect(channel.start()).resolves.toBeUndefined();
    expect(browserLauncher).toHaveBeenCalledWith(clientUrl(channel));
    expect(logger.warn).toHaveBeenCalledWith('browser launch failed', {
      channelId: 'websocket',
    });
  });

  it('stops safely while start is still waiting for listening readiness', async () => {
    channel = createChannel({ port: 0 });
    channel.onMessage(async () => undefined);

    const start = channel.start();
    await channel.stop();

    await expect(start).rejects.toThrow('server closed before readiness');
    await expect(channel.completion).resolves.toEqual({ outcome: 'closed', reason: 'stopped' });
  });

  it('binds hello and forwards run_turn with clientId', async () => {
    const modelId = ' model/vendor:v1?x=1\n\u0000 ';
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    subscribe(channel, 'client-1', 'main');

    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'hello ws',
      options: {
        modelReference: { providerId: 'test', modelId },
        reasoning: { thinking: 'on', effort: 'high' },
        inputTokenLimit: 8192,
      },
    }));

    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledWith({
        clientId: 'client-1',
        sessionId: 'main',
        message: 'hello ws',
        modelReference: { providerId: 'test', modelId },
        reasoning: { thinking: 'on', effort: 'high' },
        inputTokenLimit: 8192,
      });
    });
    expect(sessionAudience(channel, 'main')).toEqual(['client-1']);
    expect(clientSessionAudiences(channel, 'client-1')).toEqual(['main']);
  });

  it('returns an attachment rejection to the originating client', async () => {
    channel = createChannel({ port: 0 });
    channel.onMessage(async () => {
      throw new ChannelOperationError(
        'ATTACHMENT_REJECTED',
        'Inbound message rejected because 1 attachment validation failure(s) occurred.',
      );
    });
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    subscribe(channel, 'client-1', 'main');
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: [
        { type: 'text', text: 'do not send without the image' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' },
        },
      ],
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'ATTACHMENT_REJECTED',
      message: 'Inbound message rejected because 1 attachment validation failure(s) occurred.',
    });
  });

  it('preserves an empty string Model ID instead of treating it as missing', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'empty-model-client' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'empty-model-client' });
    subscribe(channel, 'empty-model-client', 'main');
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'empty model id',
      options: { modelReference: { providerId: 'test', modelId: '' } },
    }));

    await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({
      clientId: 'empty-model-client',
      sessionId: 'main',
      message: 'empty model id',
      modelReference: { providerId: 'test', modelId: '' },
    }));
  });

  it('accepts camelCase mediaType and converts it to the internal content-block shape', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'image-client' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'image-client' });
    subscribe(channel, 'image-client', 'main');
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
      }],
    }));

    await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({
      clientId: 'image-client',
      sessionId: 'main',
      message: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
      }],
    }));
  });

  it.each([
    { model: 'legacy-model' },
    { maxTokens: 2048 },
    { requestOverride: { maxOutputTokens: 2048 } },
  ])('rejects removed legacy run_turn fields: %j', async (legacyField) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'legacy',
      ...legacyField,
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'Legacy model/output-token override fields are not supported; use options.modelReference.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { modelReference: { providerId: 'test', modelId: 'model' } },
    { reasoning: { effort: 'high' } },
    { inputTokenLimit: 4096 },
  ])('rejects run_turn fields outside options: %j', async (retiredField) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'flat fields',
      ...retiredField,
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'modelReference' in retiredField || 'reasoning' in retiredField
        ? 'run_turn.modelReference and run_turn.reasoning are retired top-level fields; use run_turn.options.'
        : 'run_turn.inputTokenLimit is not supported.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects message-level maxLlmCalls', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'policy override',
      maxLlmCalls: 2,
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'maxLlmCalls is execution policy and is not accepted on run_turn.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'reasoning must be an object.'],
    [{ effrot: 'high' }, 'reasoning.effrot is not supported.'],
    [{ thinking: true }, 'reasoning.thinking must be on or off.'],
    [{ effort: 'ultra' }, 'reasoning.effort is not supported.'],
    [{ thinking: 'on', effort: 'none' }, 'reasoning on conflicts with effort none.'],
    [{ thinking: 'off', effort: 'high' }, 'reasoning off conflicts with the effort.'],
  ])('rejects invalid reasoning policy %j', async (reasoning, message) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'invalid reasoning',
      options: { reasoning },
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([null, [], 'high', 4096, true])('rejects non-object run_turn options: %j', async (options) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'bad options',
      options,
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'run_turn.options must be a plain object.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { model: 'legacy-model' },
    { maxTokens: 2048 },
    { maxLlmCalls: 2 },
    { model_reference: { provider_id: 'test', model_id: 'model' } },
    { unknownChoice: true },
  ])('rejects unknown or retired options keys: %j', async (options) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'unknown options',
      options,
    }));

    const key = Object.keys(options)[0];
    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: `run_turn.options.${key} is not supported.`,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    0, -1, 1.5, '4096', null, true, Number.MAX_SAFE_INTEGER + 1,
  ])('rejects invalid run_turn.options.inputTokenLimit: %j', async (inputTokenLimit) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'bad budget',
      options: { inputTokenLimit },
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'run_turn.options.inputTokenLimit must be a positive safe integer.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('accepts empty options and an oversized positive safe inputTokenLimit', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    subscribe(channel, 'client-1', 'main');
    client.send(JSON.stringify({
      type: 'run_turn', sessionId: 'main', message: 'empty options', options: {},
    }));
    await vi.waitFor(() => expect(handler).toHaveBeenNthCalledWith(1, {
      clientId: 'client-1', sessionId: 'main', message: 'empty options',
    }));

    client.send(JSON.stringify({
      type: 'run_turn', sessionId: 'main', message: 'large budget',
      options: { inputTokenLimit: Number.MAX_SAFE_INTEGER },
    }));
    await vi.waitFor(() => expect(handler).toHaveBeenNthCalledWith(2, {
      clientId: 'client-1', sessionId: 'main', message: 'large budget',
      inputTokenLimit: Number.MAX_SAFE_INTEGER,
    }));
  });

  it.each([
    [{
      model_reference: { provider_id: 'test', model_id: 'model' },
    }, 'snake_case fields are not supported; use options.modelReference.'],
    [{
      request_override: { max_output_tokens: 2048 },
    }, 'Legacy model/output-token override fields are not supported; use options.modelReference.'],
  ] as const)('rejects retired snake_case run_turn fields: %j', async (retiredField, message) => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });
    client.send(JSON.stringify({
      type: 'run_turn',
      sessionId: 'main',
      message: 'retired',
      ...retiredField,
    }));

    await expectMessage(client, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  describe('global Sandbox mode protocol', () => {
    function captureMessages(client: WebSocket): Record<string, unknown>[] {
      const messages: Record<string, unknown>[] = [];
      client.on('message', raw => messages.push(JSON.parse(raw.toString('utf-8'))));
      return messages;
    }

    it('sends the applied mode after hello and broadcasts changes to every hello-bound client without subscriptions', async () => {
      const sandbox = sandboxCapability('strict');
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(undefined, undefined, undefined, sandbox.capability));
      await channel.start();

      const first = await connectClient(channel);
      clients.push(first);
      const firstMessages = captureMessages(first);
      first.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-first' }));
      await vi.waitFor(() => expect(firstMessages).toEqual([
        { type: 'hello_ack', clientId: 'sandbox-first' },
        { type: 'sandbox_mode_changed', mode: 'strict' },
      ]));

      const second = await connectClient(channel);
      clients.push(second);
      const secondMessages = captureMessages(second);
      second.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-second' }));
      await vi.waitFor(() => expect(secondMessages).toEqual([
        { type: 'hello_ack', clientId: 'sandbox-second' },
        { type: 'sandbox_mode_changed', mode: 'strict' },
      ]));
      expect(clientSessionAudiences(channel, 'sandbox-first')).toEqual([]);
      expect(clientSessionAudiences(channel, 'sandbox-second')).toEqual([]);

      sandbox.setMode('off');
      await vi.waitFor(() => {
        expect(firstMessages.at(-1)).toEqual({ type: 'sandbox_mode_changed', mode: 'off' });
        expect(secondMessages.at(-1)).toEqual({ type: 'sandbox_mode_changed', mode: 'off' });
      });

      sandbox.setMode('permissive');
      await vi.waitFor(() => {
        expect(firstMessages.at(-1)).toEqual({ type: 'sandbox_mode_changed', mode: 'permissive' });
        expect(secondMessages.at(-1)).toEqual({ type: 'sandbox_mode_changed', mode: 'permissive' });
      });
      expect(firstMessages).toHaveLength(4);
      expect(secondMessages).toHaveLength(4);
      expect(sandbox.listenerCount()).toBe(1);
    });

    it('does not snapshot before hello or broadcast to replaced and closed connections', async () => {
      const sandbox = sandboxCapability('off');
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(undefined, undefined, undefined, sandbox.capability));
      await channel.start();

      const withoutHello = await connectClient(channel);
      clients.push(withoutHello);
      const messagesWithoutHello = captureMessages(withoutHello);

      const first = await connectClient(channel);
      clients.push(first);
      const firstMessages = captureMessages(first);
      first.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-replaced' }));
      await vi.waitFor(() => expect(firstMessages).toHaveLength(2));
      expect(firstMessages).toEqual([
        { type: 'hello_ack', clientId: 'sandbox-replaced' },
        { type: 'sandbox_mode_changed', mode: 'off' },
      ]);

      const replacement = await connectClient(channel);
      clients.push(replacement);
      const replacementMessages = captureMessages(replacement);
      replacement.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-replaced' }));
      await vi.waitFor(() => expect(replacementMessages).toEqual([
        { type: 'hello_ack', clientId: 'sandbox-replaced' },
        { type: 'sandbox_mode_changed', mode: 'off' },
      ]));
      await vi.waitFor(() => expect(first.readyState).toBe(WebSocket.CLOSED));

      sandbox.setMode('strict');
      await vi.waitFor(() => expect(replacementMessages.at(-1)).toEqual({
        type: 'sandbox_mode_changed', mode: 'strict',
      }));
      expect(messagesWithoutHello).toEqual([]);
      expect(firstMessages).toHaveLength(2);

      const closed = once(replacement, 'close');
      replacement.close();
      await closed;
      sandbox.setMode('permissive');
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      expect(messagesWithoutHello).toEqual([]);
      expect(replacementMessages).toHaveLength(3);

      await channel.stop();
      expect(sandbox.listenerCount()).toBe(0);
    });

    it('acknowledges hello without inventing a snapshot when the Sandbox capability is unbound', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      const messages = captureMessages(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-unbound' }));
      await vi.waitFor(() => expect(messages).toEqual([
        { type: 'hello_ack', clientId: 'sandbox-unbound' },
      ]));
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      expect(messages).toEqual([{ type: 'hello_ack', clientId: 'sandbox-unbound' }]);
    });
  });

  describe('Settings protocol', () => {
    it('runs real Settings save, rollback and model Test through the socket without exposing credentials', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'settings-wire-'));
      temporaryDirectories.push(directory);
      const builtin = {
        sources: [{
          id: 'relay', baseURL: 'https://fake.example/v1',
          models: [{ modelId: 'one', protocol: 'openai-responses' }],
        }],
      };
      const document = { llm: { builtin: { sources: [{
        ...builtin.sources[0], apiKey: '${WIRE_KEY}',
      }] } } };
      await writeFile(join(directory, 'config.json'), JSON.stringify(document));
      const chat = vi.fn(async () => ({
        content: [], toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 },
      }));
      let generation = 1;
      let rejectNext = true;
      const manager = new SettingsManager({
        agentHome: directory, document, environment: { WIRE_KEY: 'fake-wire-secret' },
        startupMemoryEnabled: true,
        getModelCatalog: async () => ({ generation, defaultSelection: { state: 'unset' }, providers: [] }),
        createBuiltinProviderUnit: (config) => createBuiltinLlmProviderUnit(config, {
          createClient: () => ({ chat, chatStream: () => { throw new Error('Unexpected stream.'); } }),
        }),
        applySandboxConfiguration: async () => ({ outcome: 'already-equal' as const }),
        applyLlmConfiguration: async (): Promise<RuntimeReloadResult> => {
          const common = { requestId: 'apply', change: { operation: 'configure-llm' as const, unitId: 'builtin-llm-provider' }, warnings: [] };
          if (rejectNext) {
            rejectNext = false;
            return { ...common, outcome: 'rejected', generation: 1, category: 'preparation_failed', message: 'Rejected.' };
          }
          generation = 2;
          return { ...common, outcome: 'published', previousGeneration: 1, generation: 2, retiredUnitIds: [] };
        },
      });
      try {
        channel = createChannel({ port: 0 });
        channel.onMessage(async () => undefined);
        channel.bindRuntimeCapabilities({ ...capabilities(), settings: manager });
        await channel.start();
        const client = await connectClient(channel);
        clients.push(client);
        client.send(JSON.stringify({ type: 'hello', clientId: 'real-settings' }));
        await expectMessage(client, { type: 'hello_ack', clientId: 'real-settings' });
        const execute = async (action: string, input: unknown) => {
          client.send(JSON.stringify({ type: 'settings_action', requestId: action, action, input }));
          return nextMessage(client);
        };
        const loaded = await execute('load', {});
        const sections = object(loaded.output)['sections'];
        if (!Array.isArray(sections)) throw new Error('Expected Settings sections.');
        const initial = parseSection(sections[0]);
        const tested = await execute('test_llm_model', {
          reference: { providerId: 'builtin', modelId: 'relay:one' },
          builtin: { settings: builtin, expectedRevision: initial.revision },
        });
        expect(tested).toMatchObject({ ok: true, output: { outcome: 'completed' } });
        expect(chat).toHaveBeenCalledOnce();
        expect(JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'))).toEqual(document);
        const draft = {
          builtin: { sources: [{
            ...builtin.sources[0], baseURL: 'https://changed.example/v1',
          }] },
        };
        const rolledBack = await execute('update', { sectionId: 'llm', expectedRevision: initial.revision, settings: draft });
        expect(rolledBack).toMatchObject({ ok: false, output: { rollback: 'completed', fileState: 'restored', modelCatalog: { generation: 1 } } });
        const restored = parseSection(object(rolledBack.output)['section']);
        expect(restored.revision).not.toBe(initial.revision);
        expect(JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'))).toEqual(document);
        expect(await execute('update', { sectionId: 'llm', expectedRevision: restored.revision, settings: draft }))
          .toMatchObject({ ok: true });
        const saved = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'));
        expect(saved.llm.builtin.sources[0]).toMatchObject({
          baseURL: draft.builtin.sources[0].baseURL, apiKey: '${WIRE_KEY}',
        });
        for (const result of [loaded, tested, rolledBack]) {
          expect(JSON.stringify(result)).not.toContain('WIRE_KEY');
          expect(JSON.stringify(result)).not.toContain('fake-wire-secret');
        }
      } finally {
        expect(await manager.shutdown(new RuntimeDeadlineBudget(createSystemRuntimeDeadlineDriver(), DEFAULT_RUNTIME_DEADLINE_POLICY)))
          .toEqual({ failed: [], residuals: [] });
      }
    });

    it('forwards generic actions without transport fields and unicasts correlated domain failures', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      const execute = vi.fn<ChannelRuntimeCapabilities['settings']['execute']>(async (request) => ({
        requestId: request.requestId, action: request.action, ok: false,
        error: { code: 'application_failed_rolled_back', message: 'Restored.' },
        output: { rollback: 'completed', section: { revision: 'fresh' } },
      }));
      channel.bindRuntimeCapabilities({ ...capabilities(), settings: { execute } });
      await channel.start();
      const requester = await connectClient(channel);
      const observer = await connectClient(channel);
      clients.push(requester, observer);
      requester.send(JSON.stringify({ type: 'hello', clientId: 'settings-requester' }));
      observer.send(JSON.stringify({ type: 'hello', clientId: 'settings-observer' }));
      await expectMessage(requester, { type: 'hello_ack', clientId: 'settings-requester' });
      await expectMessage(observer, { type: 'hello_ack', clientId: 'settings-observer' });
      const observed = vi.fn();
      observer.on('message', observed);
      for (const action of ['load', 'update', 'test_llm_model', 'future_action']) {
        const request = { requestId: `settings-${action}`, action, input: { sentinel: true } };
        requester.send(JSON.stringify({ type: 'settings_action', ...request }));
        expect(await nextMessage(requester)).toEqual({
          type: 'settings_action_result', requestId: request.requestId, action, ok: false,
          error: { code: 'application_failed_rolled_back', message: 'Restored.' },
          output: { rollback: 'completed', section: { revision: 'fresh' } },
        });
        expect(execute).toHaveBeenLastCalledWith(request);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed).not.toHaveBeenCalled();
    });

    it('requires hello, returns correlated unavailable errors and hides unexpected upstream failures', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      await channel.start();
      const client = await connectClient(channel);
      clients.push(client);
      const request = { type: 'settings_action', requestId: 'settings-1', action: 'load', input: {} };
      client.send(JSON.stringify(request));
      expect(await nextMessage(client)).toMatchObject({ type: 'channel_error', code: 'SERVER_NOT_READY' });
      client.send(JSON.stringify({ type: 'hello', clientId: 'settings-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'settings-client' });
      client.send(JSON.stringify(request));
      expect(await nextMessage(client)).toMatchObject({
        type: 'settings_action_result', requestId: 'settings-1', action: 'load', ok: false,
        error: { code: 'settings_not_ready' },
      });
      channel.bindRuntimeCapabilities({
        ...capabilities(), settings: { execute: async () => { throw new Error('private-upstream-credential'); } },
      });
      client.send(JSON.stringify(request));
      const failed = await nextMessage(client);
      expect(failed).toMatchObject({ type: 'settings_action_result', ok: false, error: { code: 'settings_failed' } });
      expect(JSON.stringify(failed)).not.toContain('private-upstream-credential');
      expect(logger.error).toHaveBeenCalledWith('Runtime Settings request failed', { channelId: 'websocket' });
    });

    it('validates the envelope while leaving domain input to Runtime', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      const execute = vi.fn<ChannelRuntimeCapabilities['settings']['execute']>();
      channel.bindRuntimeCapabilities({ ...capabilities(), settings: { execute } });
      await channel.start();
      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'settings-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'settings-client' });
      for (const invalid of [{ requestId: '' }, { action: '' }, { input: undefined }, { extra: true }]) {
        client.send(JSON.stringify({ type: 'settings_action', requestId: 'request', action: 'load', input: {}, ...invalid }));
        expect(await nextMessage(client)).toMatchObject({ type: 'channel_error', code: 'INVALID_MESSAGE' });
      }
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe('model catalog protocol', () => {
    const unavailableCatalog: ModelCatalogSnapshot = {
      generation: 12,
      defaultSelection: {
        state: 'unavailable',
        reference: { providerId: 'copilot-relay', modelId: 'missing-model' },
        reason: 'model_rejected',
      },
      providers: [{
        providerId: 'copilot-relay',
        displayName: 'Copilot Relay',
        models: [
          { modelId: 'unknown', displayName: 'Unknown' },
          {
            modelId: 'gpt-5.6-sol',
            displayName: 'GPT 5.6 Sol',
            capabilities: {
              toolUse: false,
              mediaKinds: [],
              reasoning: {
                thinking: ['on', 'off'],
                efforts: ['low', 'high'],
              },
            },
          },
        ],
      }],
    };

    it('returns a request-correlated camelCase Catalog after hello', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(() => unavailableCatalog));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'catalog-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'catalog-client' });
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'catalog-1' }));

      await expectMessage(client, {
        type: 'model_catalog',
        requestId: 'catalog-1',
        catalog: {
          generation: 12,
          defaultSelection: {
            state: 'unavailable',
            reference: {
              providerId: 'copilot-relay',
              modelId: 'missing-model',
            },
            reason: 'model_rejected',
          },
          providers: [{
            providerId: 'copilot-relay',
            displayName: 'Copilot Relay',
            models: [
              { modelId: 'unknown', displayName: 'Unknown' },
              {
                modelId: 'gpt-5.6-sol',
                displayName: 'GPT 5.6 Sol',
                capabilities: {
                  toolUse: false,
                  mediaKinds: [],
                  reasoning: {
                    thinking: ['on', 'off'],
                    efforts: ['low', 'high'],
                  },
                },
              },
            ],
          }],
        },
      });
    });

    it('unicasts a Catalog response only to the requesting client', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(() => unavailableCatalog));
      await channel.start();

      const requester = await connectClient(channel);
      const observer = await connectClient(channel);
      clients.push(requester, observer);
      requester.send(JSON.stringify({ type: 'hello', clientId: 'catalog-requester' }));
      observer.send(JSON.stringify({ type: 'hello', clientId: 'catalog-observer' }));
      await expectMessage(requester, { type: 'hello_ack', clientId: 'catalog-requester' });
      await expectMessage(observer, { type: 'hello_ack', clientId: 'catalog-observer' });

      const observerMessages = vi.fn();
      observer.on('message', observerMessages);
      requester.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'private-catalog' }));
      const response = await nextMessage(requester);
      expect(response).toMatchObject({
        type: 'model_catalog',
        requestId: 'private-catalog',
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observerMessages).not.toHaveBeenCalled();
    });

    it('observes the latest generation through one long-lived binding', async () => {
      let snapshot = unavailableCatalog;
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(() => snapshot));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'reload-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'reload-client' });
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'before' }));
      const before = await nextMessage(client);
      expect((before.catalog as { generation: number }).generation).toBe(12);

      snapshot = { ...unavailableCatalog, generation: 13 };
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'after' }));
      const after = await nextMessage(client);
      expect(after.requestId).toBe('after');
      expect((after.catalog as { generation: number }).generation).toBe(13);
    });

    it('rejects query before hello, blank requestId, and missing capability', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'early' }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'SERVER_NOT_READY',
        message: 'hello must complete before business messages.',
      });

      client.send(JSON.stringify({ type: 'hello', clientId: 'catalog-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'catalog-client' });
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: ' ' }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'INVALID_MESSAGE',
        message: 'requestId must be a non-empty string.',
      });
      client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'unbound' }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'SERVER_NOT_READY',
        message: 'Runtime Model Catalog is not bound.',
      });
    });
  });

  describe('Session creation protocol', () => {
    it('returns correlated Session history and History operation errors', async () => {
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const page = {
        sessionId,
        items: [{
          entryId: 'entry-1',
          turnId: 'turn-1',
          timestamp: '2026-09-27T00:00:00.000Z',
          role: 'user' as const,
          reasoning: { thinking: 'on' as const, effort: 'high' as const },
          content: [{
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: 'image/png',
              data: 'aGVsbG8=',
            },
            dimensions: { width: 32, height: 24 },
          }],
        }],
        nextCursor: null,
        hasMore: false,
      };
      const getHistory = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(
        new ChannelOperationError(
          'SESSION_HISTORY_CURSOR_INVALID',
          'The history cursor is not on the active branch.',
        ),
      );
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({ getHistory }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'history-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'history-client' });

      client.send(JSON.stringify({
        type: 'get_session_history',
        requestId: 'history-1',
        sessionId,
        limit: 50,
      }));
      await expectMessage(client, {
        type: 'session_history',
        requestId: 'history-1',
        ...page,
      });
      expect(getHistory).toHaveBeenCalledWith({ sessionId, limit: 50 });

      client.send(JSON.stringify({
        type: 'get_session_history',
        requestId: 'history-2',
        sessionId,
        beforeEntryId: 'missing',
      }));
      await expectMessage(client, {
        type: 'session_history_error',
        requestId: 'history-2',
        sessionId,
        code: 'SESSION_HISTORY_CURSOR_INVALID',
        message: 'The history cursor is not on the active branch.',
      });

      client.send(JSON.stringify({
        type: 'get_session_history',
        requestId: 'history-3',
        sessionId,
        limit: 101,
      }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'INVALID_MESSAGE',
        message: 'limit must be no greater than 100.',
      });
    });

    it('serves bounded local image previews with byte-sniffed MIME and no-store headers', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'websocket-image-preview-'));
      temporaryDirectories.push(directory);
      const imagePath = join(directory, 'diagram.txt');
      const unsupportedPath = join(directory, 'notes.txt');
      const oversizedPath = join(directory, 'oversized.png');
      const bytes = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#ffffff' },
      }).png().toBuffer();
      await Promise.all([
        writeFile(imagePath, bytes),
        writeFile(unsupportedPath, 'not an image'),
        writeFile(oversizedPath, Buffer.alloc(ATTACHMENT_RAW_MAX_BYTES + 1)),
      ]);

      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      await channel.start();
      const base = clientUrl(channel);
      const previewUrl = (path: string) => new URL(
        `${LOCAL_IMAGE_PREVIEW_PATH}?${new URLSearchParams({ path })}`,
        base,
      );
      const response = await fetch(previewUrl(imagePath));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);

      expect((await fetch(previewUrl('relative.png'))).status).toBe(400);
      expect((await fetch(previewUrl(unsupportedPath))).status).toBe(415);
      expect((await fetch(previewUrl(oversizedPath))).status).toBe(413);
    });

    it('creates and re-subscribes a Pending Session before its first run', async () => {
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const createSession = vi.fn(async () => ({
        sessionId,
        permission: {
          sessionId,
          mode: 'manual' as const,
          changedAt: 1,
        },
      }));
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      channel.bindRuntimeCapabilities(capabilities(
        () => ({
          generation: 1,
          defaultSelection: { state: 'unset' },
          providers: [],
        }),
        undefined,
        sessionCapabilities({
          createSession,
          resolveSession: async () => ({ kind: 'chat', sessionId }),
        }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'session-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'session-client' });
      client.send(JSON.stringify({ type: 'create_session', requestId: 'create-1' }));

      await expectMessage(client, {
        type: 'session_created',
        requestId: 'create-1',
        sessionId,
        permission: {
          sessionId,
          mode: 'manual',
          changedAt: 1,
        },
      });
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(sessionAudience(channel, sessionId)).toEqual(['session-client']);
      expect(clientSessionAudiences(channel, 'session-client')).toEqual([sessionId]);

      client.send(JSON.stringify({ type: 'get_session', requestId: 'get-created', sessionId }));
      await expectMessage(client, {
        type: 'session_retrieved',
        requestId: 'get-created',
        session: { kind: 'chat', sessionId },
      });

      client.send(JSON.stringify({
        type: 'unsubscribe_session',
        requestId: 'unsubscribe-created',
        sessionId,
      }));
      await expectMessage(client, {
        type: 'session_unsubscribed',
        requestId: 'unsubscribe-created',
        sessionId,
      });
      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'session-client')).toEqual([]);

      client.send(JSON.stringify({
        type: 'subscribe_session',
        requestId: 'subscribe-created',
        sessionId,
      }));
      await expectMessage(client, {
        type: 'session_subscribed',
        requestId: 'subscribe-created',
        sessionId,
      });
      client.send(JSON.stringify({ type: 'run_turn', sessionId, message: 'First message' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({
        clientId: 'session-client',
        sessionId,
        message: 'First message',
      }));
    });

    it('explicitly subscribes and idempotently unsubscribes a persisted Session', async () => {
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const resolveSession = vi.fn(async (requestedSessionId: string) => {
        if (requestedSessionId !== sessionId) {
          throw new ChannelOperationError('SESSION_NOT_FOUND', 'Session does not exist.');
        }
        return {
          kind: 'chat' as const,
          sessionId,
          entry: { sessionId, createdAt: 1, updatedAt: 1 },
        };
      });
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({ resolveSession }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'subscriber' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'subscriber' });

      for (const requestId of ['subscribe-1', 'subscribe-2']) {
        client.send(JSON.stringify({
          type: 'subscribe_session',
          requestId,
          sessionId,
        }));
        await expectMessage(client, {
          type: 'session_subscribed',
          requestId,
          sessionId,
        });
      }
      expect(resolveSession).toHaveBeenCalledTimes(2);
      expect(sessionAudience(channel, sessionId)).toEqual(['subscriber']);
      expect(clientSessionAudiences(channel, 'subscriber')).toEqual([sessionId]);

      for (const requestId of ['unsubscribe-1', 'unsubscribe-2']) {
        client.send(JSON.stringify({
          type: 'unsubscribe_session',
          requestId,
          sessionId,
        }));
        await expectMessage(client, {
          type: 'session_unsubscribed',
          requestId,
          sessionId,
        });
      }
      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'subscriber')).toEqual([]);
    });

    it('rejects an unknown subscription without creating membership', async () => {
      const sessionId = '323e4567-e89b-42d3-a456-426614174000';
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({
          resolveSession: async () => {
            throw new ChannelOperationError('SESSION_NOT_FOUND', 'Session does not exist.');
          },
        }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'unknown-subscriber' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'unknown-subscriber' });
      client.send(JSON.stringify({
        type: 'subscribe_session',
        requestId: 'subscribe-missing',
        sessionId,
      }));

      await expectMessage(client, {
        type: 'session_subscription_error',
        requestId: 'subscribe-missing',
        sessionId,
        code: 'SESSION_NOT_FOUND',
      });
      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'unknown-subscriber')).toEqual([]);
    });

    it('subscribes Parent and preparing Child concurrently and routes each audience', async () => {
      const parentSessionId = '423e4567-e89b-42d3-a456-426614174001';
      const childSessionId = '423e4567-e89b-42d3-a456-426614174002';
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({
          resolveSession: async (sessionId) => sessionId === parentSessionId
            ? {
                kind: 'chat',
                sessionId,
                entry: { sessionId, createdAt: 1, updatedAt: 1 },
              }
            : { kind: 'subagent', sessionId },
        }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'observer' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'observer' });
      for (const [requestId, sessionId] of [
        ['subscribe-parent', parentSessionId],
        ['subscribe-child', childSessionId],
      ]) {
        client.send(JSON.stringify({ type: 'subscribe_session', requestId, sessionId }));
        await expectMessage(client, { type: 'session_subscribed', requestId, sessionId });
      }

      channel.send({
        type: 'subagent_start',
        requestId: 'request-1',
        runId: 'run-1',
        sessionId: childSessionId,
        turnId: 'child-turn',
        depth: 1,
        subagentType: 'general-purpose',
        lifecycle: 'blocking',
        callerSessionId: parentSessionId,
        parentTurnId: 'parent-turn',
        parentToolUseId: 'tool-use',
      });
      await expectMessage(client, expect.objectContaining({
        type: 'subagent_start',
        sessionId: childSessionId,
        callerSessionId: parentSessionId,
      }));

      channel.send({
        type: 'user_message',
        sessionId: childSessionId,
        messageId: 'child-message',
        content: 'delegated work',
        originClientId: null,
        timestamp: 1,
      });
      await expectMessage(client, {
        type: 'user_message',
        sessionId: childSessionId,
        messageId: 'child-message',
        content: 'delegated work',
        originClientId: null,
        timestamp: 1,
      });
      expect(clientSessionAudiences(channel, 'observer')).toEqual([
        parentSessionId,
        childSessionId,
      ]);
    });

    it('rejects run_turn without an active Session subscription', async () => {
      const sessionId = '423e4567-e89b-42d3-a456-426614174000';
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'run-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'run-client' });
      client.send(JSON.stringify({ type: 'run_turn', sessionId, message: 'hello' }));

      await expectMessage(client, {
        type: 'channel_error',
        code: 'INVALID_MESSAGE',
        message: 'run_turn requires an active subscription for the Session.',
      });
      expect(handler).not.toHaveBeenCalled();
      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'run-client')).toEqual([]);
    });

    it('keeps an existing subscription when run_turn admission fails', async () => {
      const sessionId = '523e4567-e89b-42d3-a456-426614174000';
      const handler = vi.fn(async () => {
        throw new ChannelOperationError('REQUEST_INVALID', 'Run admission rejected.');
      });
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'concurrent-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'concurrent-client' });
      subscribe(channel, 'concurrent-client', sessionId);
      client.send(JSON.stringify({ type: 'run_turn', sessionId, message: 'hello' }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'REQUEST_INVALID',
        message: 'Run admission rejected.',
      });

      expect(sessionAudience(channel, sessionId)).toEqual(['concurrent-client']);
      expect(clientSessionAudiences(channel, 'concurrent-client')).toEqual([sessionId]);
    });

    it('does not register a created Session after its socket disconnects', async () => {
      const sessionId = '623e4567-e89b-42d3-a456-426614174000';
      let releaseCreate!: () => void;
      const createReady = new Promise<void>(resolve => { releaseCreate = resolve; });
      const createSession = vi.fn(async () => {
        await createReady;
        return {
          sessionId,
          permission: { sessionId, mode: 'manual' as const, changedAt: 1 },
        };
      });
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({ createSession }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'disconnected-creator' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'disconnected-creator' });
      client.send(JSON.stringify({ type: 'create_session', requestId: 'delayed-create' }));
      await vi.waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));

      client.close();
      await once(client, 'close');
      releaseCreate();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'disconnected-creator')).toEqual([]);
    });

    it('does not register a subscription after its socket disconnects', async () => {
      const sessionId = '723e4567-e89b-42d3-a456-426614174000';
      let releaseValidation!: () => void;
      const validationReady = new Promise<void>(resolve => { releaseValidation = resolve; });
      const resolveSession = vi.fn(async () => {
        await validationReady;
        return {
          kind: 'chat' as const,
          sessionId,
          entry: { sessionId, createdAt: 1, updatedAt: 1 },
        };
      });
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        undefined,
        undefined,
        sessionCapabilities({ resolveSession }),
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'disconnected-subscriber' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'disconnected-subscriber' });
      client.send(JSON.stringify({
        type: 'subscribe_session',
        requestId: 'delayed-subscribe',
        sessionId,
      }));
      await vi.waitFor(() => expect(resolveSession).toHaveBeenCalledTimes(1));

      client.close();
      await once(client, 'close');
      releaseValidation();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(sessionAudience(channel, sessionId)).toEqual([]);
      expect(clientSessionAudiences(channel, 'disconnected-subscriber')).toEqual([]);
    });

    it('supports create, first send, list, get, rename, and delete', async () => {
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const entry = { sessionId, createdAt: 1, updatedAt: 2, title: 'First message' };
      const renamed = { ...entry, updatedAt: 3, title: 'Renamed' };
      const sessionCapability = sessionCapabilities({
        createSession: vi.fn(async () => ({
          sessionId,
          permission: { sessionId, mode: 'manual' as const, changedAt: 1 },
        })),
        listSessions: vi.fn(async () => [entry]),
        resolveSession: vi.fn(async () => ({
          kind: 'chat' as const,
          sessionId: entry.sessionId,
          entry,
        })),
        renameSession: vi.fn(async () => renamed),
        deleteSession: vi.fn(async () => undefined),
      });

      const runPermissionProtocolTest = async () => {
        const sessionId = '123e4567-e89b-42d3-a456-426614174000';
        let changedAt = 0;
        const permissions = new SessionPermissionRegistry({ now: () => ++changedAt });
        permissions.setSandboxEnabled(true);
        const createSession = vi.fn(async (input) => ({
          sessionId,
          permission: permissions.initialize(sessionId, true, input?.permissionMode, input?.originClientId),
        }));
        const setPermissionMode = vi.fn(({ sessionId, mode, originClientId }) =>
          permissions.set(sessionId, mode, true, originClientId));
        const unsubscribe = vi.fn();
        const sessionCapability = sessionCapabilities({
          createSession,
          getPermissionMode: id => permissions.get(id, true),
          setPermissionMode,
          onPermissionModeChanged: (handler) => {
            const stop = permissions.onChange(handler);
            return () => {
              stop();
              unsubscribe();
            };
          },
        });
        channel = createChannel({ port: 0 });
        channel.onMessage(async () => undefined);
        channel.bindRuntimeCapabilities(capabilities(undefined, undefined, sessionCapability));
        await channel.start();

        const client = await connectClient(channel);
        clients.push(client);
        client.send(JSON.stringify({ type: 'hello', clientId: 'permission-client' }));
        await expectMessage(client, { type: 'hello_ack', clientId: 'permission-client' });

        client.send(JSON.stringify({
          type: 'create_session',
          requestId: 'create-permission',
          permissionMode: 'smart',
        }));
        await expectMessage(client, {
          type: 'session_created',
          requestId: 'create-permission',
          sessionId,
          permission: {
            sessionId,
            mode: 'smart',
            changedAt: 1,
            changedByClientId: 'permission-client',
          },
        });
        expect(createSession).toHaveBeenCalledWith({
          permissionMode: 'smart',
          originClientId: 'permission-client',
        });

        client.send(JSON.stringify({
          type: 'get_session_permission_mode',
          sessionId,
        }));
        await expectMessage(client, {
          type: 'session_permission_mode_changed',
          sessionId,
          mode: 'smart',
          changedAt: 1,
        });

        client.send(JSON.stringify({
          type: 'set_session_permission_mode',
          sessionId,
          mode: 'allow_all',
        }));
        await expectMessage(client, {
          type: 'session_permission_mode_changed',
          sessionId,
          mode: 'allow_all',
          changedAt: 2,
        });
        expect(setPermissionMode).toHaveBeenCalledWith({
          sessionId,
          mode: 'allow_all',
          originClientId: 'permission-client',
        });
        expect(sessionAudience(channel, sessionId)).toEqual(['permission-client']);
        expect(clientSessionAudiences(channel, 'permission-client')).toEqual([sessionId]);

        client.send(JSON.stringify({
          type: 'subscribe_session',
          requestId: 'subscribe-permission',
          sessionId,
        }));
        await expectMessage(client, {
          type: 'session_subscribed',
          requestId: 'subscribe-permission',
          sessionId,
        });

        const updates: unknown[] = [];
        client.on('message', raw => updates.push(JSON.parse(raw.toString('utf-8'))));
        permissions.setSandboxEnabled(false);
        permissions.setSandboxEnabled(true);
        await vi.waitFor(() => expect(updates).toEqual([
          { type: 'session_permission_mode_changed', sessionId, mode: 'manual', changedAt: 2 },
          { type: 'session_permission_mode_changed', sessionId, mode: 'allow_all', changedAt: 2 },
        ]));

        await channel.stop();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      };

      const runStrictPermissionValidationTest = async () => {
        channel = createChannel({ port: 0 });
        channel.onMessage(async () => undefined);
        channel.bindRuntimeCapabilities(capabilities());
        await channel.start();
        const client = await connectClient(channel);
        clients.push(client);
        client.send(JSON.stringify({ type: 'hello', clientId: 'strict-permission-client' }));
        await expectMessage(client, {
          type: 'hello_ack',
          clientId: 'strict-permission-client',
        });

        client.send(JSON.stringify({
          type: 'set_session_permission_mode',
          sessionId: 'main',
          mode: 'always',
        }));
        await expectMessage(client, {
          type: 'channel_error',
          code: 'INVALID_MESSAGE',
          message: 'mode must be manual, smart or allow_all.',
        });

        client.send(JSON.stringify({
          type: 'get_session_permission_mode',
          sessionId: 'main',
          mode: 'manual',
        }));
        await expectMessage(client, {
          type: 'channel_error',
          code: 'INVALID_MESSAGE',
          message: 'get_session_permission_mode.mode is not supported.',
        });
      };
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      channel.bindRuntimeCapabilities(capabilities(
        () => ({
          generation: 1,
          defaultSelection: { state: 'unset' },
          providers: [],
        }),
        undefined,
        sessionCapability,
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'session-flow-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'session-flow-client' });

      client.send(JSON.stringify({ type: 'create_session', requestId: 'create-1' }));
      await expectMessage(client, {
        type: 'session_created',
        requestId: 'create-1',
        sessionId,
        permission: { sessionId, mode: 'manual', changedAt: 1 },
      });
      client.send(JSON.stringify({ type: 'run_turn', sessionId, message: 'First message' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({
        clientId: 'session-flow-client',
        sessionId,
        message: 'First message',
      }));

      client.send(JSON.stringify({ type: 'list_sessions', requestId: 'list-1' }));
      await expectMessage(client, { type: 'sessions_listed', requestId: 'list-1', sessions: [entry] });
      client.send(JSON.stringify({ type: 'get_session', requestId: 'get-1', sessionId }));
      await expectMessage(client, {
        type: 'session_retrieved',
        requestId: 'get-1',
        session: { kind: 'chat', sessionId: entry.sessionId, entry },
      });
      client.send(JSON.stringify({
        type: 'rename_session',
        requestId: 'rename-1',
        sessionId,
        title: 'Renamed',
      }));
      await expectMessage(client, {
        type: 'session_renamed',
        requestId: 'rename-1',
        session: renamed,
      });
      client.send(JSON.stringify({ type: 'delete_session', requestId: 'delete-1', sessionId }));
      await expectMessage(client, { type: 'session_deleted', requestId: 'delete-1', sessionId });

      expect(sessionCapability.renameSession).toHaveBeenCalledWith(sessionId, 'Renamed');
      expect(sessionCapability.deleteSession).toHaveBeenCalledWith(sessionId);
      await channel.stop();
      await runPermissionProtocolTest();
      await runStrictPermissionValidationTest();
    });

    it('supports archive, unarchive, and fork and preserves Session error codes', async () => {
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const forkId = '223e4567-e89b-42d3-a456-426614174000';
      const entry = { sessionId, createdAt: 1, updatedAt: 2, archivedAt: 3 };
      const unarchived = { sessionId, createdAt: 1, updatedAt: 4 };
      const forked = { sessionId: forkId, createdAt: 5, updatedAt: 5 };
      const sessionCapability = sessionCapabilities({
        archiveSession: vi.fn(async () => entry),
        unarchiveSession: vi.fn(async () => unarchived),
        forkSession: vi.fn(async () => forked),
        resolveSession: vi.fn(async () => {
          throw new ChannelOperationError('SESSION_NOT_FOUND', 'Session does not exist.');
        }),
      });

      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(undefined, undefined, sessionCapability));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'session-lifecycle-client' }));
      await expectMessage(client, {
        type: 'hello_ack',
        clientId: 'session-lifecycle-client',
      });

      client.send(JSON.stringify({ type: 'archive_session', requestId: 'archive-1', sessionId }));
      await expectMessage(client, {
        type: 'session_archived',
        requestId: 'archive-1',
        session: entry,
      });
      client.send(JSON.stringify({
        type: 'unarchive_session',
        requestId: 'unarchive-1',
        sessionId,
      }));
      await expectMessage(client, {
        type: 'session_unarchived',
        requestId: 'unarchive-1',
        session: unarchived,
      });
      client.send(JSON.stringify({
        type: 'fork_session',
        requestId: 'fork-1',
        sessionId,
        entryId: 'entry-1',
      }));
      await expectMessage(client, {
        type: 'session_forked',
        requestId: 'fork-1',
        session: forked,
      });
      expect(sessionCapability.forkSession).toHaveBeenCalledWith(sessionId, 'entry-1');

      client.send(JSON.stringify({ type: 'get_session', requestId: 'get-missing', sessionId }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'SESSION_NOT_FOUND',
        message: 'Session does not exist.',
      });
    });

    it('preserves permission errors across the Jiti boundary without a Session subscription', async () => {
      const jiti = createJiti(import.meta.url, {
        alias: {
          'my-agent/extension-api': fileURLToPath(new URL('../../src/extension/api/index.js', import.meta.url)),
        },
        interopDefault: false,
        tryNative: false,
      });
      const { WebSocketChannel: LoadedChannel } =
        await jiti.import<typeof import('./WebSocketChannel.js')>('./WebSocketChannel.ts');
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const validatePermissionMode = vi.fn((mode: string) => {
        if (mode === 'allow_all') {
          throw new ChannelOperationError('SANDBOX_REQUIRED', 'Sandbox is required.');
        }
      });
      const createSession = vi.fn(sessionCapabilities().createSession);
      const setPermissionMode = vi.fn<CombinedSessionCapabilities['setPermissionMode']>((input) => {
        validatePermissionMode(input.mode);
        return { sessionId: input.sessionId, mode: input.mode, changedAt: 1 };
      });
      const sessionCapability = sessionCapabilities({
        createSession, setPermissionMode, validatePermissionMode,
      });
      channel = createChannel({ port: 0 }, undefined, LoadedChannel);
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(undefined, undefined, sessionCapability));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'sandbox-requirement-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'sandbox-requirement-client' });
      client.send(JSON.stringify({ type: 'validate_session_permission_mode', requestId: 'draft', mode: 'allow_all' }));
      await expectMessage(client, {
        type: 'channel_error',
        requestId: 'draft',
        code: 'SANDBOX_REQUIRED',
        message: 'Sandbox is required.',
      });
      client.send(JSON.stringify({ type: 'validate_session_permission_mode', requestId: 'manual', mode: 'manual' }));
      await expectMessage(client, {
        type: 'session_permission_mode_validated',
        requestId: 'manual',
        mode: 'manual',
      });
      client.send(JSON.stringify({ type: 'validate_session_permission_mode', requestId: 'smart', mode: 'smart' }));
      await expectMessage(client, {
        type: 'session_permission_mode_validated',
        requestId: 'smart',
        mode: 'smart',
      });
      expect(createSession).not.toHaveBeenCalled();
      expect(setPermissionMode).not.toHaveBeenCalled();

      client.send(JSON.stringify({
        type: 'set_session_permission_mode', sessionId, mode: 'allow_all',
      }));
      await expectMessage(client, {
        type: 'channel_error',
        code: 'SANDBOX_REQUIRED',
        message: 'Sandbox is required.',
      });
    });

    it('rejects a create request when the Session capability is not bound', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'session-client' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'session-client' });
      client.send(JSON.stringify({ type: 'create_session', requestId: 'create-1' }));

      await expectMessage(client, {
        type: 'channel_error',
        code: 'SERVER_NOT_READY',
        message: 'Runtime Chat Session capability is not bound.',
      });
    });
  });

  it('routes approval interactions to the origin client and forwards interaction responses', async () => {
    const interactionResponse = vi.fn();
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    channel.interaction?.onInteractionResponse(interactionResponse);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });

    const request: ApprovalInteractionRequest = {
      id: 'apr-1',
      kind: 'approval',
      callId: 'call-1',
      toolName: 'write_file',
      executionId: `execution-${'call-1'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'README.md' } }],
      sessionId: 'main',
      turnId: 'turn-1',
      originClientId: 'client-1',
      originChannelId: 'websocket',
    };
    subscribe(channel, 'client-1', 'main');
    expect(channel.interaction?.sendInteractionRequest(request)).toEqual({ status: 'accepted' });

    await expectMessage(client, {
      type: 'approval_requested',
      id: 'apr-1',
      callId: 'call-1',
      sessionId: 'main',
      turnId: 'turn-1',
      toolName: 'write_file',
      executionId: `execution-${'call-1'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'README.md' } }],
    });

    client.send(JSON.stringify({ type: 'approval_resolve', id: 'apr-1', decision: 'allow' }));

    await vi.waitFor(() => {
      expect(interactionResponse).toHaveBeenCalledWith({
        id: 'apr-1',
        kind: 'approval',
        outcome: 'submitted',
        decision: 'allow',
      });
    });
  });

  it('allows another connected client to decide and closes all bound clients', async () => {
    const interactionResponse = vi.fn();
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    channel.interaction?.onInteractionResponse(interactionResponse);
    await channel.start();

    const origin = await connectClient(channel);
    const foreign = await connectClient(channel);
    clients.push(origin, foreign);
    origin.send(JSON.stringify({ type: 'hello', clientId: 'approval-origin' }));
    foreign.send(JSON.stringify({ type: 'hello', clientId: 'approval-foreign' }));
    await expectMessage(origin, { type: 'hello_ack', clientId: 'approval-origin' });
    await expectMessage(foreign, { type: 'hello_ack', clientId: 'approval-foreign' });
    subscribe(channel, 'approval-origin', 'main');

    const request: ApprovalInteractionRequest = {
      id: 'apr-foreign',
      kind: 'approval',
      callId: 'call-foreign',
      toolName: 'write_file',
      executionId: `execution-${'call-foreign'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      sessionId: 'main',
      turnId: 'turn-foreign',
      originClientId: 'approval-origin',
    };
    expect(channel.interaction?.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    await expectMessage(origin, {
      type: 'approval_requested',
      id: 'apr-foreign',
      callId: 'call-foreign',
      sessionId: 'main',
      turnId: 'turn-foreign',
      toolName: 'write_file',
      executionId: `execution-${'call-foreign'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
    });

    foreign.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-foreign',
      decision: 'allow',
    }));
    await vi.waitFor(() => expect(interactionResponse).toHaveBeenCalledWith({
      id: request.id, kind: 'approval', outcome: 'submitted', decision: 'allow',
    }));
    const originClosed = nextMessage(origin);
    const foreignClosed = nextMessage(foreign);
    channel.interaction.sendInteractionClosed(request, { code: 'approved', source: 'user' });
    for (const message of await Promise.all([originClosed, foreignClosed])) {
      expect(message).toEqual({
        type: 'approval_closed', id: request.id, result: { code: 'approved', source: 'user' },
      });
    }
    origin.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-foreign',
      decision: 'deny',
    }));
    await vi.waitFor(() => {
      expect(interactionResponse).toHaveBeenCalledWith({
        id: 'apr-foreign',
        kind: 'approval',
        outcome: 'submitted',
        decision: 'deny',
      });
    });
  });

  it('correlates concurrent approvals for one client across different sessions', async () => {
    const interactionResponse = vi.fn();
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    channel.interaction?.onInteractionResponse(interactionResponse);
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'multi-session-client' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'multi-session-client' });
    subscribe(channel, 'multi-session-client', 'session-a', 'session-b');

    const requests: ApprovalInteractionRequest[] = [
      {
        id: 'apr-session-a',
        callId: 'call-session-a',
        kind: 'approval',
        toolName: 'write_file',
        executionId: `execution-${'call-session-a'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'a.txt' } }],
        sessionId: 'session-a',
        turnId: 'turn-a',
        originClientId: 'multi-session-client',
      },
      {
        id: 'apr-session-b',
        callId: 'call-session-b',
        kind: 'approval',
        toolName: 'write_file',
        executionId: `execution-${'call-session-b'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: { path: 'b.txt' } }],
        sessionId: 'session-b',
        turnId: 'turn-b',
        originClientId: 'multi-session-client',
      },
    ];

    for (const request of requests) {
      expect(channel.interaction?.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
      await expectMessage(client, {
        type: 'approval_requested',
        id: request.id,
        callId: request.callId,
        sessionId: request.sessionId,
        turnId: request.turnId,
        toolName: request.toolName,
        executionId: request.executionId, summary: request.summary, operations: request.operations,
      });
    }

    client.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-session-b',
      decision: 'deny',
    }));
    client.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-session-a',
      decision: 'allow',
    }));

    await vi.waitFor(() => {
      expect(interactionResponse).toHaveBeenCalledTimes(2);
    });
    expect(interactionResponse).toHaveBeenNthCalledWith(1, {
      id: 'apr-session-b',
      kind: 'approval',
      outcome: 'submitted',
      decision: 'deny',
    });
    expect(interactionResponse).toHaveBeenNthCalledWith(2, {
      id: 'apr-session-a',
      kind: 'approval',
      outcome: 'submitted',
      decision: 'allow',
    });
  });

  it('accepts pending delivery without connected or origin clients and restricts Origin Channel', async () => {
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    await channel.start();

    const request: ApprovalInteractionRequest = {
      id: 'apr-missing',
      kind: 'approval',
      callId: 'call-missing',
      toolName: 'write_file',
      executionId: `execution-${'call-missing'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      sessionId: 'main',
      turnId: 'turn-missing',
      originClientId: 'missing-client',
    };
    expect(channel.interaction.canAcceptApproval?.({})).toBe(true);
    expect(channel.interaction.canAcceptApproval?.({ originChannelId: 'cli' })).toBe(false);
    expect(channel.interaction.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    expect(channel.interaction.sendInteractionRequest({ ...request, originClientId: undefined })).toEqual({ status: 'accepted' });
    expect(channel.interaction.sendInteractionRequest({ ...request, originChannelId: 'cli' })).toEqual({ status: 'unavailable', reason: 'delivery_failed' });
    await channel.stop();
    expect(channel.interaction.canAcceptApproval?.({})).toBe(false);
    expect(channel.interaction.sendInteractionRequest(request)).toEqual({ status: 'unavailable', reason: 'delivery_failed' });
  });

  it('sends approval_closed for a non-user terminal outcome', async () => {
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-close' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-close' });
    subscribe(channel, 'client-close', 'main');

    const request: ApprovalInteractionRequest = {
      id: 'apr-close',
      kind: 'approval',
      callId: 'call-close',
      toolName: 'write_file',
      executionId: `execution-${'call-close'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      sessionId: 'main',
      turnId: 'turn-close',
      originClientId: 'client-close',
    };
    expect(channel.interaction?.sendInteractionRequest(request)).toEqual({ status: 'accepted' });
    await expectMessage(client, {
      type: 'approval_requested',
      id: 'apr-close',
      callId: 'call-close',
      sessionId: 'main',
      turnId: 'turn-close',
      toolName: 'write_file',
      executionId: `execution-${'call-close'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
    });

    channel.interaction?.sendInteractionClosed(request, {
      code: 'aborted',
      message: 'Turn aborted.',
    });
    await expectMessage(client, {
      type: 'approval_closed',
      id: 'apr-close',
      result: { code: 'aborted', message: 'Turn aborted.' },
    });

    channel.interaction?.sendInteractionClosed(request, {
      code: 'approved',
      source: 'session_allow_all',
    });
    await expectMessage(client, {
      type: 'approval_closed',
      id: 'apr-close',
      result: { code: 'approved', source: 'session_allow_all' },
    });
  });

  it('keeps pending approval bound across same-client socket replacement', async () => {
    const interactionResponse = vi.fn();
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    channel.interaction?.onInteractionResponse(interactionResponse);
    await channel.start();

    const firstClient = await connectClient(channel);
    clients.push(firstClient);
    firstClient.send(JSON.stringify({ type: 'hello', clientId: 'client-replace' }));
    await expectMessage(firstClient, { type: 'hello_ack', clientId: 'client-replace' });
    subscribe(channel, 'client-replace', 'main');

    const request: ApprovalInteractionRequest = {
      id: 'apr-replace',
      kind: 'approval',
      callId: 'call-replace',
      toolName: 'write_file',
      executionId: `execution-${'call-replace'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      sessionId: 'main',
      turnId: 'turn-replace',
      originClientId: 'client-replace',
    };
    channel.interaction?.sendInteractionRequest(request);
    await expectMessage(firstClient, {
      type: 'approval_requested',
      id: 'apr-replace',
      callId: 'call-replace',
      sessionId: 'main',
      turnId: 'turn-replace',
      toolName: 'write_file',
      executionId: `execution-${'call-replace'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
    });

    const serverSocket = (channel as unknown as { clients: Map<string, WebSocket> })
      .clients.get('client-replace')!;
    const closeSpy = vi.spyOn(serverSocket, 'close').mockImplementation(() => undefined);
    const replacementClient = await connectClient(channel);
    clients.push(replacementClient);
    replacementClient.send(JSON.stringify({ type: 'hello', clientId: 'client-replace' }));
    await expectMessage(replacementClient, { type: 'hello_ack', clientId: 'client-replace' });
    expect(sessionAudience(channel, 'main')).toEqual([]);
    expect(clientSessionAudiences(channel, 'client-replace')).toEqual([]);

    firstClient.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-replace',
      decision: 'allow',
    }));
    await expectMessage(firstClient, {
      type: 'channel_error',
      code: 'INVALID_MESSAGE',
      message: 'This connection has been superseded.',
    });
    expect(interactionResponse).not.toHaveBeenCalled();

    const firstClosed = once(firstClient, 'close');
    closeSpy.mockRestore();
    serverSocket.close();
    await firstClosed;

    replacementClient.send(JSON.stringify({
      type: 'approval_resolve',
      id: 'apr-replace',
      decision: 'deny',
    }));
    await vi.waitFor(() => {
      expect(interactionResponse).toHaveBeenCalledWith({
        id: 'apr-replace',
        kind: 'approval',
        outcome: 'submitted',
        decision: 'deny',
      });
    });
  });

  it('queries all acceptable pending requests or validates only the supplied Session', async () => {
    channel = createChannel({ approval: true });
    channel.onMessage(async () => undefined);
    const requests = [
      approvalRequest({ id: 'local', originChannelId: 'websocket', originClientId: 'disconnected' }),
      approvalRequest({ id: 'global', sessionId: 'other-session' }),
    ].map(projectApprovalRequest);
    const getPending = vi.fn((sessionId?: string) => requests.filter(
      request => sessionId === undefined || request.sessionId === sessionId,
    ));
    const resolveSession = vi.fn(async (sessionId: string) => ({
      kind: 'chat' as const,
      sessionId,
      entry: { sessionId, createdAt: 1, updatedAt: 1 },
    }));
    channel.bindRuntimeCapabilities({
      ...capabilities(undefined, undefined, sessionCapabilities({ resolveSession })),
      approvals: { getPending },
    });
    await channel.start();
    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'query-client' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'query-client' });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'all' }));
    await expectMessage(client, { type: 'session_approvals', requestId: 'all', approvals: requests.slice(0, 2) });
    expect(resolveSession).not.toHaveBeenCalled();
    expect(getPending).toHaveBeenCalledWith(undefined);
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'one', sessionId: 'main' }));
    await expectMessage(client, { type: 'session_approvals', requestId: 'one', sessionId: 'main', approvals: [requests[0]] });
    expect(resolveSession).toHaveBeenCalledWith('main');
    expect(getPending).toHaveBeenCalledWith('main');
  });

  it('returns explicit pending-query errors and keeps unsupported interaction unavailable', async () => {
    channel = createChannel();
    channel.onMessage(async () => undefined);
    await channel.start();
    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'unauthenticated' }));
    await expectMessage(client, { type: 'channel_error', code: 'SERVER_NOT_READY', message: 'hello must complete before business messages.' });
    client.send(JSON.stringify({ type: 'hello', clientId: 'query-errors' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'query-errors' });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'unbound' }));
    await expectMessage(client, {
      type: 'session_approvals_error', requestId: 'unbound',
      code: 'SERVER_NOT_READY', message: 'Runtime Approvals are not bound.',
    });
    const getPending = vi.fn(() => [approvalRequest()]);
    const resolveSession = vi.fn(async () => { throw new ChannelOperationError('SESSION_NOT_FOUND', 'Missing Session'); });
    channel.bindRuntimeCapabilities({
      ...capabilities(undefined, undefined, sessionCapabilities({ resolveSession })),
      approvals: { getPending },
    });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'missing', sessionId: 'missing' }));
    await expectMessage(client, {
      type: 'session_approvals_error', requestId: 'missing', sessionId: 'missing',
      code: 'SESSION_NOT_FOUND', message: 'Missing Session',
    });
    expect(getPending).not.toHaveBeenCalled();
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'disabled' }));
    await expectMessage(client, { type: 'session_approvals', requestId: 'disabled', approvals: [] });
    expect(channel.interaction.sendInteractionRequest(approvalRequest())).toEqual({ status: 'unavailable', reason: 'delivery_failed' });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'invalid', sessionId: '' }));
    await expectMessage(client, { type: 'channel_error', code: 'INVALID_MESSAGE', message: 'sessionId must be a non-empty string.' });
  });

  it('takes the pending snapshot after async Session validation and sends it before subsequent closure', async () => {
    channel = createChannel({ approval: true });
    channel.onMessage(async () => undefined);
    let release!: () => void;
    const validation = new Promise<void>(resolve => { release = resolve; });
    const resolveSession = vi.fn(async (sessionId: string) => {
      await validation;
      return {
        kind: 'chat' as const,
        sessionId,
        entry: { sessionId, createdAt: 1, updatedAt: 1 },
      };
    });
    const request = approvalRequest();
    let pending = [request];
    const getPending = vi.fn(() => pending);
    channel.bindRuntimeCapabilities({
      ...capabilities(undefined, undefined, sessionCapabilities({ resolveSession })),
      approvals: { getPending },
    });
    await channel.start();
    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'ordered-client' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'ordered-client' });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'ordered', sessionId: 'main' }));
    await vi.waitFor(() => expect(resolveSession).toHaveBeenCalledOnce());
    expect(getPending).not.toHaveBeenCalled();
    const messages: Record<string, unknown>[] = [];
    client.on('message', raw => messages.push(JSON.parse(raw.toString())));
    release();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    pending = [];
    channel.interaction.sendInteractionClosed(request, { code: 'user_denied', message: 'User denied.' });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[0]).toEqual({
      type: 'session_approvals', requestId: 'ordered', sessionId: 'main', approvals: [projectApprovalRequest(request)],
    });
    expect(messages[1]).toEqual({
      type: 'approval_closed', id: request.id, result: { code: 'user_denied', message: 'User denied.' },
    });
  });

  it('does not read a pending snapshot when the validated socket disconnected', async () => {
    channel = createChannel({ approval: true });
    channel.onMessage(async () => undefined);
    let release!: () => void;
    const validation = new Promise<void>(resolve => { release = resolve; });
    const resolveSession = vi.fn(async (sessionId: string) => {
      await validation;
      return {
        kind: 'chat' as const,
        sessionId,
        entry: { sessionId, createdAt: 1, updatedAt: 1 },
      };
    });
    const getPending = vi.fn(() => []);
    channel.bindRuntimeCapabilities({
      ...capabilities(undefined, undefined, sessionCapabilities({ resolveSession })),
      approvals: { getPending },
    });
    await channel.start();
    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'closing-query' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'closing-query' });
    client.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'closing', sessionId: 'main' }));
    await vi.waitFor(() => expect(resolveSession).toHaveBeenCalledOnce());
    const closed = once(client, 'close');
    client.close();
    await closed;
    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(getPending).not.toHaveBeenCalled();
  });

  it.each<{ result: ApprovalClosedResult }>([
    { result: { code: 'approved', source: 'user' } },
    { result: { code: 'user_denied', message: 'User denied.' } },
    { result: { code: 'aborted', message: 'Turn aborted.' } },
    { result: { code: 'approval_unavailable', message: 'Delivery failed.' } },
    { result: { code: 'failed', message: 'Adapter failed.' } },
  ])('broadcasts terminal closure $result without an origin Client or opened Session', async ({ result }) => {
    channel = createChannel({ approval: true });
    channel.onMessage(async () => undefined);
    await channel.start();
    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'closure-only' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'closure-only' });
    const request = approvalRequest();
    channel.interaction.sendInteractionClosed(request, result);
    await expectMessage(client, {
      type: 'approval_closed', id: request.id, result,
    });
  });

  it('retains canonical pending after client disconnect and exposes it to another client', async () => {
    const interactionResponse = vi.fn();
    channel = createChannel({ port: 0, approval: true });
    channel.onMessage(async () => undefined);
    channel.interaction.onInteractionResponse(interactionResponse);
    await channel.start();

    const client = await connectClient(channel);
    clients.push(client);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-disconnect' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-disconnect' });
    subscribe(channel, 'client-disconnect', 'main');

    const request: ApprovalInteractionRequest = {
      id: 'apr-disconnect',
      kind: 'approval',
      callId: 'call-disconnect',
      toolName: 'write_file',
      executionId: `execution-${'call-disconnect'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      reason: 'Review could not authorize this call.',
      sessionId: 'main',
      turnId: 'turn-disconnect',
      originClientId: 'client-disconnect',
    };
    const getPending = vi.fn(() => [request]);
    channel.bindRuntimeCapabilities({ ...capabilities(), approvals: { getPending } });
    channel.interaction.sendInteractionRequest(request);
    await expectMessage(client, {
      type: 'approval_requested',
      id: 'apr-disconnect',
      callId: 'call-disconnect',
      sessionId: 'main',
      turnId: 'turn-disconnect',
      toolName: 'write_file',
      executionId: `execution-${'call-disconnect'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }],
      reason: 'Review could not authorize this call.',
    });

    client.close();
    await once(client, 'close');
    const replacement = await connectClient(channel);
    clients.push(replacement);
    replacement.send(JSON.stringify({ type: 'hello', clientId: 'another-client' }));
    await expectMessage(replacement, { type: 'hello_ack', clientId: 'another-client' });
    replacement.send(JSON.stringify({ type: 'get_session_approvals', requestId: 'pending-1' }));
    await expectMessage(replacement, {
      type: 'session_approvals', requestId: 'pending-1', approvals: [projectApprovalRequest(request)],
    });
    replacement.send(JSON.stringify({ type: 'approval_resolve', id: request.id, decision: 'allow' }));
    await vi.waitFor(() => expect(interactionResponse).toHaveBeenCalledWith({
      id: request.id, kind: 'approval', outcome: 'submitted', decision: 'allow',
    }));
  });

  it('serializes resolution failure category and queued correlation', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-resolution' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-resolution' });
    subscribe(channel, 'client-resolution', 'main');
    client.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'hi' }));
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    channel.send({
      type: 'error',
      requestId: 'request-resolution',
      sessionId: 'main',
      turnId: 'resolution-turn',
      error: new Error('Provider is not registered.'),
      category: 'provider_unregistered',
      originMessageId: 'queued-message',
    });

    await expectMessage(client, {
      type: 'error',
      requestId: 'request-resolution',
      sessionId: 'main',
      turnId: 'resolution-turn',
      error: 'Provider is not registered.',
      category: 'provider_unregistered',
      originMessageId: 'queued-message',
    });
  });

  it('routes queued request_end by origin message with camelCase fields', async () => {
    const handler = vi.fn(async () => undefined);
    channel = createChannel({ port: 0 });
    channel.onMessage(handler);
    await channel.start();

    const client = await connectClient(channel);
    client.send(JSON.stringify({ type: 'hello', clientId: 'client-request-end' }));
    await expectMessage(client, { type: 'hello_ack', clientId: 'client-request-end' });
    subscribe(channel, 'client-request-end', 'main');
    client.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'hi' }));
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    channel.send({
      type: 'user_message',
      sessionId: 'main',
      messageId: 'origin-queued',
      content: 'queued',
      originClientId: 'client-request-end',
      timestamp: 1,
    });
    await expectMessage(client, {
      type: 'user_message',
      sessionId: 'main',
      messageId: 'origin-queued',
      content: 'queued',
      originClientId: 'client-request-end',
      timestamp: 1,
    });
    channel.send({
      type: 'request_end',
      requestId: 'request-queued',
      originMessageId: 'origin-queued',
      outcome: 'cancelled',
      reason: 'shutdown',
    });

    await expectMessage(client, {
      type: 'request_end',
      requestId: 'request-queued',
      sessionId: 'main',
      originMessageId: 'origin-queued',
      outcome: 'cancelled',
      reason: 'shutdown',
    });
  });

  // Subagent events carry the Child UUID; WebSocketChannel must
  // route them to the parent's audience so subscribers actually see them.
  describe('subagent event audience routing', () => {
    it('unions source and recursive ancestor audiences once without granting membership', async () => {
      channel = createChannel({ port: 0 });
      const handler = vi.fn(async () => undefined);
      channel.onMessage(handler);
      channel.bindRuntimeCapabilities(capabilities());
      await channel.start();
      const ids = ['root-only', 'parent-only', 'source-only', 'multiple', 'unrelated'];
      const sockets: WebSocket[] = [];
      const received: Record<string, unknown>[][] = ids.map(() => []);
      for (const [index, id] of ids.entries()) {
        const client = await connectClient(channel);
        clients.push(client);
        sockets.push(client);
        client.send(JSON.stringify({ type: 'hello', clientId: id }));
        await expectMessage(client, { type: 'hello_ack', clientId: id });
        client.on('message', raw => received[index]!.push(JSON.parse(raw.toString())));
      }
      subscribe(channel, ids[0]!, 'root');
      subscribe(channel, ids[1]!, 'A');
      subscribe(channel, ids[2]!, 'B');
      subscribe(channel, ids[3]!, 'root', 'A', 'B');
      subscribe(channel, ids[4]!, 'other');
      const routing = { rootTurnId: 'root-turn', ancestorSessionIds: ['A', 'root'] };
      const identity = {
        requestId: 'request', sessionId: 'B', turnId: 'b-turn', runId: 'run',
        depth: 2, subagentType: 'test', lifecycle: 'blocking' as const,
        callerSessionId: 'A', parentTurnId: 'a-turn', parentToolUseId: 'task',
      };
      const events: AgentEvent[] = [
        { type: 'subagent_start', ...identity },
        { type: 'run_start', sessionId: 'B', turnId: 'b-turn', requestId: 'request' },
        { type: 'thinking_delta', sessionId: 'B', turnId: 'b-turn', messageId: 'message',
          thinkingId: 'thought', text: 'thinking' },
        { type: 'text_delta', sessionId: 'B', turnId: 'b-turn', messageId: 'message', text: 'B text' },
        { type: 'tool_call_requested', sessionId: 'B', turnId: 'b-turn',
          callId: 'call', name: 'work', input: {} },
        { type: 'tool_output_delta', sessionId: 'B', turnId: 'b-turn',
          callId: 'call', executionId: 'work-execution', seq: 1, text: 'preview' },
        { type: 'tool_output_terminal', sessionId: 'B', turnId: 'b-turn',
          callId: 'call', executionId: 'work-execution', outcome: 'success', content: 'final' },
        { type: 'run_end', sessionId: 'B', turnId: 'b-turn', requestId: 'request',
          result: { text: 'B text', content: [], stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 }, toolRounds: 0 } },
        { type: 'subagent_end', ...identity, outcome: 'ok',
          usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 },
      ];
      for (const event of events) channel.send(event, routing);
      for (const client of sockets) {
        client.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'barrier' }));
      }
      await vi.waitFor(() => {
        for (const messages of received) expect(messages.at(-1)?.type).toBe('model_catalog');
      });
      const expected = events.map(event => ({ ...event, ...routing }));
      for (const messages of received.slice(0, 4)) expect(messages.slice(0, -1)).toEqual(expected);
      expect(received[4]).toHaveLength(1);
      expect(clientSessionAudiences(channel, ids[0]!)).toEqual(['root']);
      expect(sessionAudience(channel, 'B')).toEqual(['multiple', 'source-only']);
      sockets[0]!.send(JSON.stringify({ type: 'run_turn', sessionId: 'B', message: 'not authorized' }));
      await vi.waitFor(() => expect(received[0]!.at(-1)).toMatchObject({
        type: 'channel_error', code: 'INVALID_MESSAGE',
        message: 'run_turn requires an active subscription for the Session.',
      }));
      expect(handler).not.toHaveBeenCalled();
    });
    describe('Tool output presentation', () => {
      it.each([false, true])('delivers real exec preview before exit and final despite socket backlog (Yield: %s)', async yielded => {
        const directory = await mkdtemp(join(tmpdir(), 'ws-exec-preview-'));
        temporaryDirectories.push(directory);
        const sessionId = '00000000-0000-4000-8000-000000000301';
        const sessionManager = new SessionManager(directory);
        await sessionManager.materializeSession({ sessionId, createdAt: Date.now() });
        const transport = channel = createChannel({ port: 0 });
        transport.onMessage(async () => undefined);
        await transport.start();

        const received: Record<string, unknown>[][] = [];
        for (const clientId of ['healthy-preview', 'slow-preview']) {
          const socket = await connectClient(transport);
          clients.push(socket);
          socket.send(JSON.stringify({ type: 'hello', clientId }));
          await expectMessage(socket, { type: 'hello_ack', clientId });
          subscribe(transport, clientId, sessionId);
          const messages: Record<string, unknown>[] = [];
          received.push(messages);
          socket.on('message', raw => messages.push(JSON.parse(raw.toString())));
        }
        const [healthy, slow] = received;
        const slowSocket = (transport as unknown as { clients: Map<string, WebSocket> }).clients.get('slow-preview')!;
        const bufferedAmount = vi.spyOn(slowSocket, 'bufferedAmount', 'get').mockReturnValue(256 * 1024 - 1);

        const registry = new SessionExecutions();
        const handoff = vi.fn(() => { throw new Error('continuation unavailable'); });
        registry.setCompletionHandoff(handoff);
        registry.setOutputPresentation(event => transport.send(event));
        const framework = new DefaultAsyncToolExecutionFramework({
          sessionManager, sessionExecutions: registry, runtimeState: new ToolExecutionRuntimeState(),
          reportDetachedFailure: vi.fn(),
        });
        const exec = createExecTool(directory);
        const command = `node -e "const fs = require('node:fs'); let second = false; console.log('first'); const timer = setInterval(() => { if (!second && fs.existsSync('continue')) { second = true; console.error('second'); } if (second && fs.existsSync('finish')) clearInterval(timer); }, 20)"`;
        const turnId = 'original-turn';
        const callId = 'exec-call';
        const signal = new AbortController().signal;
        try {
          const { executionId } = await framework.submit({
            callId, toolName: exec.name, unitId: 'builtin-environment',
            input: { command }, execute: exec.execute, ...(yielded ? { yieldAfterMs: 0 } : {}),
          }, { sessionId, turnId, subagentDepth: 0, signal, authorize: async () => {} });
          const identity = { sessionId, turnId, callId, executionId };
          await vi.waitFor(() => expect(healthy).toEqual([
            { type: 'tool_output_delta', ...identity, seq: 1, text: 'first\n' },
          ]), { timeout: 4_000 });
          expect(sessionManager.getAsyncToolRecords(sessionId).map(record => record.type))
            .toEqual(['tool_execution_accepted']);
          if (yielded) {
            await expect(framework.waitForNextEvent(signal)).resolves.toEqual({ type: 'execution_yielded', executionId });
            framework.releaseTurn();
          }

          await writeFile(join(directory, 'continue'), '');
          await vi.waitFor(() => expect(healthy[1]).toEqual({
            type: 'tool_output_delta', ...identity, seq: 2, text: 'second\n',
          }));
          expect(slow).toEqual([]);

          await writeFile(join(directory, 'finish'), '');
          const final = { type: 'tool_output_terminal', ...identity, outcome: 'success', content: 'first\nsecond\n' };
          await vi.waitFor(() => {
            expect(healthy.slice(2)).toEqual([final]);
            expect(slow).toEqual([final]);
          });
          expect(sessionManager.getAsyncToolRecords(sessionId).at(-1)).toMatchObject({
            type: 'tool_execution_terminal', executionId, outcome: final.outcome, content: final.content,
          });
          if (yielded) expect(handoff).toHaveBeenCalledTimes(1);
          registry.retire(executionId);
        } finally {
          bufferedAmount.mockRestore();
          await processRegistry.cleanupSession(sessionId);
        }
      }, 12_000);
    });

    it('uses current subscriptions after unsubscribe and reconnect, not cached ancestor audiences', async () => {
      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities());
      await channel.start();
      const first = await connectClient(channel);
      clients.push(first);
      first.send(JSON.stringify({ type: 'hello', clientId: 'root-observer' }));
      await expectMessage(first, { type: 'hello_ack', clientId: 'root-observer' });
      subscribe(channel, 'root-observer', 'root');
      const routing = { rootTurnId: 'root-turn', ancestorSessionIds: ['A', 'root'] };
      const event: AgentEvent = { type: 'text_delta', sessionId: 'B', turnId: 'b-turn', text: 'text' };
      channel.send(event, routing);
      await expectMessage(first, { ...event, ...routing });
      first.send(JSON.stringify({ type: 'unsubscribe_session', requestId: 'leave', sessionId: 'root' }));
      await expectMessage(first, { type: 'session_unsubscribed', requestId: 'leave', sessionId: 'root' });
      channel.send(event, routing);
      first.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'barrier' }));
      expect(await nextMessage(first)).toMatchObject({ type: 'model_catalog', requestId: 'barrier' });
      first.close();
      await once(first, 'close');
      const reconnected = await connectClient(channel);
      clients.push(reconnected);
      reconnected.send(JSON.stringify({ type: 'hello', clientId: 'root-observer' }));
      await expectMessage(reconnected, { type: 'hello_ack', clientId: 'root-observer' });
      subscribe(channel, 'root-observer', 'root');
      channel.send(event, routing);
      await expectMessage(reconnected, { ...event, ...routing });
    });

    it('routes subagent_start to the caller Session audience', async () => {
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const client = await connectClient(channel);
      client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });

      subscribe(channel, 'client-1', 'main');
      client.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'hi' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());

      channel.send({
        type: 'subagent_start',
        requestId: 'request-1',
        runId: 'run-1',
        sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
        turnId: 'child-turn-1',
        depth: 1,
        subagentType: 'general-purpose',
        lifecycle: 'blocking',
        callerSessionId: 'main',
        parentTurnId: 'parent-turn-1',
        parentToolUseId: 'tu-1',
      });

      await expectMessage(client, {
        type: 'subagent_start',
        requestId: 'request-1',
        runId: 'run-1',
        sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
        turnId: 'child-turn-1',
        depth: 1,
        subagentType: 'general-purpose',
        lifecycle: 'blocking',
        callerSessionId: 'main',
        parentTurnId: 'parent-turn-1',
        parentToolUseId: 'tu-1',
      });
    });

    it('broadcasts user_message to every client on the session (including origin)', async () => {
      // channel-multi-client-user-message-spec §7: multi-client visibility
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const clientA = await connectClient(channel);
      clients.push(clientA);
      clientA.send(JSON.stringify({ type: 'hello', clientId: 'client-A' }));
      await expectMessage(clientA, { type: 'hello_ack', clientId: 'client-A' });

      const clientB = await connectClient(channel);
      clients.push(clientB);
      clientB.send(JSON.stringify({ type: 'hello', clientId: 'client-B' }));
      await expectMessage(clientB, { type: 'hello_ack', clientId: 'client-B' });

      subscribe(channel, 'client-A', 'main');
      subscribe(channel, 'client-B', 'main');
      clientA.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'first' }));
      clientB.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'second' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));

      const timestamp = Date.now();
      channel.send({
        type: 'user_message',
        sessionId: 'main',
        messageId: 'msg-abc',
        content: 'hello everyone',
        attachmentSummaries: [{ type: 'image', mime: 'image/png', bytes: 1024 }],
        originClientId: 'client-A',
        timestamp,
      });

      const expected = {
        type: 'user_message',
        sessionId: 'main',
        messageId: 'msg-abc',
        content: 'hello everyone',
        attachmentSummaries: [{ type: 'image', mime: 'image/png', bytes: 1024 }],
        originClientId: 'client-A',
        timestamp,
      };

      await expectMessage(clientA, expected);
      await expectMessage(clientB, expected);
    });

    it('routes subagent_end to the caller Session audience', async () => {
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const client = await connectClient(channel);
      client.send(JSON.stringify({ type: 'hello', clientId: 'client-1' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'client-1' });

      subscribe(channel, 'client-1', 'main');
      client.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'hi' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());

      channel.send({
        type: 'subagent_end',
        requestId: 'request-1',
        runId: 'run-1',
        sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
        turnId: 'child-turn-1',
        depth: 1,
        subagentType: 'general-purpose',
        lifecycle: 'blocking',
        callerSessionId: 'main',
        parentTurnId: 'parent-turn-1',
        parentToolUseId: 'tu-1',
        outcome: 'ok',
        usage: { inputTokens: 10, outputTokens: 5 },
        durationMs: 123,
      });

      await expectMessage(client, {
        type: 'subagent_end',
        requestId: 'request-1',
        runId: 'run-1',
        sessionId: '5cb8b687-f263-4355-9d09-7749064e3319',
        turnId: 'child-turn-1',
        depth: 1,
        subagentType: 'general-purpose',
        lifecycle: 'blocking',
        callerSessionId: 'main',
        parentTurnId: 'parent-turn-1',
        parentToolUseId: 'tu-1',
        outcome: 'ok',
        usage: { inputTokens: 10, outputTokens: 5 },
        durationMs: 123,
      });
    });
  });

  // ── Abort (core-abort-spec.md §13) ─────────────────────

  it('sends background Tool snapshots only to exact subscribers, including after reconnect', async () => {
    const sessionId = '123e4567-e89b-42d3-a456-426614174000';
    const otherId = '123e4567-e89b-42d3-a456-426614174001';
    const row = { executionId: 'silent', command: 'test', status: 'running' as const };
    let tools = [row];
    const list = vi.fn((id: string) => id === sessionId ? tools : []);
    let notify: (sessionId: string) => void = () => { throw new Error('No list listener.'); };
    const transport = channel = createChannel({ port: 0 });
    transport.onMessage(async () => undefined);
    transport.bindRuntimeCapabilities({
      ...capabilities(undefined, undefined, sessionCapabilities({
        resolveSession: async id => ({ kind: 'chat', sessionId: id, entry: { sessionId: id, createdAt: 1, updatedAt: 1 } }),
      })),
      backgroundTools: {
        list,
        onChanged(handler) { notify = handler; return () => undefined; },
        abort: async () => false,
      },
    });
    await transport.start();

    async function open(id: string) {
      const socket = await connectClient(transport);
      clients.push(socket);
      const messages: Record<string, unknown>[] = [];
      socket.on('message', raw => messages.push(JSON.parse(raw.toString())));
      socket.send(JSON.stringify({ type: 'hello', clientId: id }));
      await expectMessage(socket, { type: 'hello_ack', clientId: id });
      return { socket, messages };
    }
    async function subscribeTo(connection: Awaited<ReturnType<typeof open>>, id: string) {
      connection.socket.send(JSON.stringify({ type: 'subscribe_session', sessionId: id, requestId: id }));
      await vi.waitFor(() => expect(connection.messages.at(-1)).toEqual({
        type: 'background_tools', sessionId: id, tools: id === sessionId ? tools : [],
      }));
      expect(connection.messages.at(-2)?.type).toBe('session_subscribed');
    }

    notify(sessionId);
    expect(list).not.toHaveBeenCalled();
    const first = await open('subscriber');
    await subscribeTo(first, sessionId);
    const other = await open('other');
    await subscribeTo(other, otherId);
    const reconnect = await open('subscriber');
    notify(sessionId);
    expect(list.mock.calls.filter(([id]) => id === sessionId)).toHaveLength(1);
    await subscribeTo(reconnect, sessionId);
    tools = [];
    notify(sessionId);
    await vi.waitFor(() => expect(reconnect.messages.at(-1)).toEqual({
      type: 'background_tools', sessionId, tools: [],
    }));
    other.socket.send(JSON.stringify({ type: 'get_model_catalog', requestId: 'barrier' }));
    await vi.waitFor(() => expect(other.messages.at(-1)?.type).toBe('model_catalog'));
    expect(other.messages.filter(message => message.type === 'background_tools')).toEqual([
      { type: 'background_tools', sessionId: otherId, tools: [] },
    ]);
  });

  it('dispatches abort_tool by ID without a subscription and isolates Stop errors', async () => {
    const abort = vi.fn(async (executionId: string) => executionId === 'running');
    const abortTurn = vi.fn(() => ({ aborted: false, dropped: 0 }));
    channel = createChannel({ port: 0 });
    channel.onMessage(async () => undefined);
    const base = capabilities(undefined, { querySessionsNeedingAbort: () => [], abortTurn });
    channel.bindRuntimeCapabilities({ ...base, backgroundTools: { ...base.backgroundTools, abort } });
    await channel.start();
    const requester = await connectClient(channel);
    clients.push(requester);
    requester.send(JSON.stringify({ type: 'abort_tool', executionId: 'running' }));
    await expect(nextMessage(requester)).resolves.toMatchObject({
      type: 'channel_error', code: 'SERVER_NOT_READY', executionId: 'running',
    });
    expect(abort).not.toHaveBeenCalled();
    requester.send(JSON.stringify({ type: 'hello', clientId: 'requester' }));
    await expectMessage(requester, { type: 'hello_ack', clientId: 'requester' });
    requester.send(JSON.stringify({ type: 'abort_tool', executionId: 'running' }));
    requester.send(JSON.stringify({ type: 'abort_tool', executionId: 'missing' }));
    await expect(nextMessage(requester)).resolves.toMatchObject({
      type: 'channel_error', code: 'TOOL_EXECUTION_UNAVAILABLE', executionId: 'missing',
    });
    expect(abort.mock.calls).toEqual([['running'], ['missing']]);
    expect(abortTurn).not.toHaveBeenCalled();
  });

  describe('abort_turn', () => {
    it('inbound abort_turn → capabilities.abort.abortTurn called with sessionId', async () => {
      const abortTurn = vi.fn(() => ({ aborted: true, dropped: 0 }));
      const query = vi.fn(() => []);

      channel = createChannel({ port: 0 });
      channel.onMessage(async () => undefined);
      channel.bindRuntimeCapabilities(capabilities(
        () => ({ generation: 1, defaultSelection: { state: 'unset' }, providers: [] }),
        { querySessionsNeedingAbort: query, abortTurn },
      ));
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'client-abort' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'client-abort' });

      client.send(JSON.stringify({ type: 'abort_turn', sessionId: 'main' }));

      await vi.waitFor(() => {
        expect(abortTurn).toHaveBeenCalledTimes(1);
        expect(abortTurn).toHaveBeenCalledWith('main');
      });
    });

    it("run_end{stopReason:'aborted'} is fanned out to subscribed WS clients", async () => {
      // Proves the client-facing signal used to detect abort completion
      // (spec §13: no inline ack — client observes via run_end).
      const handler = vi.fn(async () => undefined);
      channel = createChannel({ port: 0 });
      channel.onMessage(handler);
      await channel.start();

      const client = await connectClient(channel);
      clients.push(client);
      client.send(JSON.stringify({ type: 'hello', clientId: 'client-observer' }));
      await expectMessage(client, { type: 'hello_ack', clientId: 'client-observer' });

      subscribe(channel, 'client-observer', 'main');
      client.send(JSON.stringify({ type: 'run_turn', sessionId: 'main', message: 'anything' }));
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());

      channel.send({
        type: 'run_end',
        requestId: 'request-aborted-1',
        sessionId: 'main',
        turnId: 'turn-aborted-1',
        result: {
          text: 'partial reply',
          content: [{ type: 'text', text: 'partial reply' }],
          stopReason: 'aborted',
          usage: { inputTokens: 12, outputTokens: 3 },
          toolRounds: 0,
        },
      });

      await expectMessage(client, {
        type: 'run_end',
        requestId: 'request-aborted-1',
        sessionId: 'main',
        turnId: 'turn-aborted-1',
        result: {
          text: 'partial reply',
          content: [{ type: 'text', text: 'partial reply' }],
          stopReason: 'aborted',
          usage: { inputTokens: 12, outputTokens: 3 },
          toolRounds: 0,
        },
      });
    });
  });
});

async function connectClient(channel: WebSocketChannel): Promise<WebSocket> {
  const address = channelAddress(channel);
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  await once(client, 'open');
  return client;
}

function channelAddress(channel: WebSocketChannel): { port: number } {
  const address = (channel as unknown as { httpServer?: { address(): unknown } }).httpServer?.address();
  if (!address || typeof address !== 'object' || !('port' in address)) {
    throw new Error('WebSocketChannel server address is not available');
  }
  return address as { port: number };
}

function clientUrl(channel: WebSocketChannel): string {
  const address = (channel as unknown as { httpServer?: { address(): unknown } }).httpServer?.address();
  if (!address || typeof address !== 'object' || !('port' in address)) {
    throw new Error('WebSocketChannel HTTP address is not available');
  }
  return `http://127.0.0.1:${address.port}/`;
}

async function expectMessage(client: WebSocket, expected: Record<string, unknown>): Promise<void> {
  const actual = await nextMessage(client);
  expect(actual).toEqual(expected);
}

async function nextMessage(client: WebSocket): Promise<Record<string, unknown>> {
  const [raw] = await once(client, 'message');
  return JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
}

function sandboxCapability(initialMode: ChannelSandboxMode = 'off') {
  let mode = initialMode;
  const listeners = new Set<(mode: ChannelSandboxMode) => void>();
  return {
    capability: {
      getMode: () => mode,
      onModeChanged(handler: (mode: ChannelSandboxMode) => void) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    },
    setMode(next: ChannelSandboxMode) {
      mode = next;
      for (const listener of [...listeners]) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

function capabilities(
  getSnapshot: () => ModelCatalogSnapshot = () => ({
    generation: 1,
    defaultSelection: { state: 'unset' },
    providers: [],
  }),
  abort: ChannelRuntimeCapabilities['abort'] = {
    querySessionsNeedingAbort: () => [],
    abortTurn: () => ({ aborted: false, dropped: 0 }),
  },
  sessions: CombinedSessionCapabilities = sessionCapabilities(),
  sandbox: ChannelRuntimeCapabilities['sandbox'] = sandboxCapability().capability,
): ChannelRuntimeCapabilities {
  const { resolveSession, getHistory, ...chatSessions } = sessions;
  return {
    settings: { execute: async () => { throw new Error('Unexpected Settings action.'); } },
    modelCatalog: { getSnapshot: async () => getSnapshot() },
    abort,
    sandbox,
    chatSessions,
    sessionObservation: { resolveSession, getHistory },
    backgroundTools: { list: () => [], onChanged: () => () => undefined, abort: async () => false },
    approvals: { getPending: () => [] },
  };
}

function subscribe(channel: WebSocketChannel, clientId: string, ...sessionIds: string[]): void {
  for (const sessionId of sessionIds) {
    (channel as unknown as { registerSessionAudience(clientId: string, sessionId: string): void })
      .registerSessionAudience(clientId, sessionId);
  }

}

function sessionAudience(channel: WebSocketChannel, sessionId: string): string[] {
  const sessions = (channel as unknown as {
    sessions: Map<string, Set<string>>;
  }).sessions;
  return [...(sessions.get(sessionId) ?? [])].sort();
}

function clientSessionAudiences(channel: WebSocketChannel, clientId: string): string[] {
  const clientSessions = (channel as unknown as {
    clientSessions: Map<string, Set<string>>;
  }).clientSessions;
  return [...(clientSessions.get(clientId) ?? [])].sort();
}

function approvalRequest(overrides: Partial<ApprovalInteractionRequest> = {}): ApprovalInteractionRequest {
  return {
    id: 'pending-query', kind: 'approval', sessionId: 'main', turnId: 'turn-query',
    callId: 'call-query', toolName: 'write_file', executionId: `execution-${'call-query'}`, summary: 'Authorize operation', operations: [{ action: 'tool_call' as const, input: {} }], ...overrides,
  };
}

type CombinedSessionCapabilities =
  & ChannelRuntimeCapabilities['chatSessions']
  & ChannelRuntimeCapabilities['sessionObservation'];

function sessionCapabilities(
  overrides: Partial<CombinedSessionCapabilities> = {},
): CombinedSessionCapabilities {
  const sessionId = '123e4567-e89b-42d3-a456-426614174000';
  const entry = { sessionId, createdAt: 1, updatedAt: 1 };
  return {
    createSession: async () => ({
      sessionId,
      permission: { sessionId, mode: 'manual', changedAt: 1 },
    }),
    listSessions: async () => [],
    resolveSession: async () => ({
      kind: 'chat',
      sessionId: entry.sessionId,
      entry,
    }),
    getHistory: async ({ sessionId: requestedSessionId }) => ({
      sessionId: requestedSessionId,
      items: [],
      nextCursor: null,
      hasMore: false,
    }),
    renameSession: async (_sessionId, title) => ({
      ...entry,
      ...(title === null ? {} : { title }),
    }),
    archiveSession: async () => ({ ...entry, archivedAt: 2 }),
    unarchiveSession: async () => entry,
    deleteSession: async () => undefined,
    forkSession: async () => ({ ...entry, sessionId: '223e4567-e89b-42d3-a456-426614174000' }),
    getPermissionMode: (requestedSessionId) => ({
      sessionId: requestedSessionId,
      mode: 'manual',
      changedAt: 1,
    }),
    validatePermissionMode: () => undefined,
    setPermissionMode: ({ sessionId: requestedSessionId, mode, originClientId }) => ({
      sessionId: requestedSessionId,
      mode,
      changedAt: 2,
      ...(originClientId ? { changedByClientId: originClientId } : {}),
    }),
    onPermissionModeChanged: () => () => undefined,
    ...overrides,
  };
}

function createChannel(
  config: Partial<WebSocketExtensionConfig> = {},
  browserLauncher?: BrowserLauncher,
  ChannelConstructor = WebSocketChannel,
): WebSocketChannel {
  const completeConfig: WebSocketExtensionConfig = {
    host: '127.0.0.1',
    port: 0,
    webSocketPath: '/ws',
    clientPath: '/',
    approval: false,
    openBrowser: false,
    ...config,
  };
  const options: WebSocketChannelOptions = {
    config: completeConfig,
    clientFilePath: CLIENT_FILE_PATH,
    clientVariants: Object.freeze({ '/chat2.html': CLIENT_VARIANT_FILE_PATH }),
    logger,
    ...(browserLauncher === undefined ? {} : { browserLauncher }),
  };
  return new ChannelConstructor(options);
}

function createBuiltClientChannel(
  clientAssetDirectoryPath: string,
  config: Partial<WebSocketExtensionConfig> = {},
): WebSocketChannel {
  return new WebSocketChannel({
    config: {
      host: '127.0.0.1',
      port: 0,
      webSocketPath: '/ws',
      clientPath: '/',
      approval: false,
      openBrowser: false,
      ...config,
    },
    clientAssetDirectoryPath,
    logger,
  });
}

async function createBuiltClientFixture(): Promise<string> {
  const directoryPath = await mkdtemp(join(tmpdir(), 'websocket-client-assets-'));
  temporaryDirectories.push(directoryPath);
  await mkdir(join(directoryPath, 'assets'));
  await Promise.all([
    writeFile(
      join(directoryPath, 'index.html'),
      [
        '<!doctype html>',
        '<script id="my-agent-client-config" type="application/json">',
        '__MY_AGENT_CLIENT_CONFIG_JSON__',
        '</script>',
        '<script type="module" src="./assets/app-123.js"></script>',
        '<link rel="stylesheet" href="./assets/app-123.css">',
      ].join('\n'),
    ),
    writeFile(join(directoryPath, 'assets', 'app-123.js'), 'console.log("client");'),
    writeFile(join(directoryPath, 'assets', 'app-123.css'), ':root { color: black; }'),
  ]);
  return directoryPath;
}