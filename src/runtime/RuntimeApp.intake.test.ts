import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'fs/promises';
import { unusedInvocationPort } from '../test-fixtures/provider.js';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Channel,
  ChannelCompletion,
  ChannelRunRequest,
  InboundContentBlock,
} from '../core/channel/index.js';
import { ChannelOperationError } from '../core/channel/index.js';
import type { ChatContentBlock, ChatMessage, ModelInvocationRequest, ModelStreamEvent } from '../core/model-invocation/index.js';
import type {
  ProviderProjectionEntry,
  ReasoningCapabilities,
} from '../core/model-resolution/index.js';
import type { RunParams, RunResult } from '../core/runner/types.js';
import { SessionManager } from '../core/session/SessionManager.js';
import { AttachmentStore, createAttachmentId } from '../core/media/attachment-store.js';
import type { RuntimeContributionUnit } from '../core/registry/index.js';
import { createLoadedRuntimeUnit, type LoadedRuntimeUnit } from './composition/runtime-unit.js';
import type { Tool } from '../core/tools/types.js';
import {
  AgentRunner,
  type AgentEvent,
  type AgentRunnerConfig,
} from '../core/runner/index.js';
import type {
  DroppedAttachment,
  ProcessInboundResult,
} from '../core/media/attachment-pipeline.js';
import { RuntimeApp } from './RuntimeApp.js';
import type { SessionMessageScheduler } from './scheduling/session-message-scheduler.js';
import type { RuntimeHandle } from './composition/runtime-composition.js';
import type { RuntimeBuiltinToolOptions, RuntimeDependencies, RuntimeEvent } from './types.js';
import { createDefaultAgentConfig } from '../platform/config/default-composition.js';
import { DEFAULT_LOGGER_CONFIG } from '../platform/logger/index.js';
import { DEFAULT_MEMORY_CONFIG } from '../core/memory/index.js';
import { createEnvironmentContribution } from '../builtins/tools/environment/contribution.js';

const TWO_FRAME_GIF = 'R0lGODlhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBACwAAAAAAQABAIAAAP8AAAACAkQBADs=';

// Bypass image decoding so tests can inject normalized and dropped results.
const processInboundMock = vi.fn<
  (msg: string | InboundContentBlock[], store: AttachmentStore) =>
    Promise<Omit<ProcessInboundResult, 'normalized'> & { normalized: RunParams['message'] }>
>();

vi.mock(import('../core/media/attachment-pipeline.js'), async importOriginal => ({
  ...await importOriginal(),
  storeInboundMessage: (msg: string | InboundContentBlock[], store: AttachmentStore) =>
    processInboundMock(msg, store),
}));

describe('RuntimeApp intake (PR-6 spec matrix)', () => {
  let agentHome: string;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'runtime-intake-test-'));
    processInboundMock.mockReset();
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux').each(['png', 'gif'] as const)('publishes a Session work %s through the registered tool', async (format) => {
    let sessionId: string;
    const filename = `output.${format}`;
    const source = format === 'gif' ? Buffer.from(TWO_FRAME_GIF, 'base64') : await sharp({
      create: { width: 2, height: 3, channels: 3, background: '#2a70c0' },
    }).png().toBuffer();
    const requests: ModelInvocationRequest[] = [];
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      publishImage: filename,
      beforeModelRequest: async request => {
        requests.push(request);
        if (requests.length === 1) {
          const files = join(agentHome, 'work', sessionId, 'files');
          await writeFile(join(files, filename), source);
          await writeFile(join(files, '..', 'outside.png'), source);
        }
      },
    });
    try {
      ({ sessionId } = await app.application.createSession());
      processInboundMock.mockResolvedValue({ normalized: 'Publish the output image.', dropped: [] });
      await testChannel.dispatch({ sessionId, message: 'Publish the output image.' });
      await vi.waitFor(() => {
        expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' }));
      });
      expect(requests).toHaveLength(2);
      expect(requests[0].system).toContain('# Environment');
      expect(requests[0].system).toContain(`Write session files to: ${await realpath(join(agentHome, 'work', sessionId, 'files'))}`);
      expect(requests[0].system).toContain('call publish_image with the file path relative to this directory');
      const page = await app.application.getSessionHistory({ sessionId });
      const blocks = page.items.flatMap(item => typeof item.content === 'string' ? [] : [...item.content]);
      const tools = blocks.filter(block => block.type === 'tool_use' && block.name === 'publish_image');
      expect(tools).toHaveLength(2);
      expect(tools).toContainEqual(expect.objectContaining({ input: { path: '../outside.png' }, status: 'error' }));
      const artifacts = tools.flatMap(tool => 'artifact' in tool && tool.artifact ? [tool.artifact] : []);
      expect(artifacts).toHaveLength(1);
      const [artifact] = artifacts;
      expect(JSON.stringify(requests[1])).not.toContain(artifact.reference.attachmentId);
      expect(artifact.reference.mediaType).toBe('image/png');
      expect(JSON.stringify(requests[1])).toContain('Published image:');
      const downloaded = await app.application.withSessionArtifactRead({
        sessionId, entryId: artifact.entryId, attachmentId: artifact.reference.attachmentId,
      }, new AbortController().signal, async ({ chunks }) => {
        const parts: Uint8Array[] = [];
        for await (const part of chunks) parts.push(part);
        return Buffer.concat(parts);
      });
      if (format === 'gif') {
        expect((await sharp(source).metadata()).pages).toBe(2);
        expect(await sharp(downloaded).metadata()).toMatchObject({ format: 'png', width: 1, height: 1 });
        expect(await sharp(downloaded).removeAlpha().raw().toBuffer()).toEqual(Buffer.from([255, 0, 0]));
      } else {
        expect(downloaded).toEqual(source);
      }
      expect(JSON.stringify(requests[1])).not.toContain(source.toString('base64'));
      expect(JSON.stringify(requests[1])).not.toContain(downloaded.toString('base64'));
    } finally {
      await app.close();
    }
  });
  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('publishes a Session work image with Sandbox enabled and rejects escaping paths', async () => {
    let sessionId: string;
    const filename = 'output.png';
    const source = await sharp({
      create: { width: 2, height: 3, channels: 3, background: '#2a70c0' },
    }).png().toBuffer();
    // Each Host uses an escaping sample it rejects before any read.
    const escapingPath = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd';
    const requests: ModelInvocationRequest[] = [];
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      publishPaths: ['../outside.png', escapingPath, filename],
      sandboxFiles: {
        config: { enabled: true, network: 'none', read: [], write: [], deny: [] },
        calls: [],
        production: true,
      },
      beforeModelRequest: async request => {
        requests.push(request);
        if (requests.length === 1) {
          const output = request.system?.match(/^Write session files to: (.+)$/m)?.[1];
          if (!output) throw new Error('The model was not given a Session output directory.');
          await writeFile(join(output, filename), source);
        }
      },
    });
    try {
      ({ sessionId } = await app.application.createSession());
      processInboundMock.mockResolvedValue({ normalized: 'Publish the output image.', dropped: [] });
      await testChannel.dispatch({ sessionId, message: 'Publish the output image.' });
      await vi.waitFor(() => {
        expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' }));
      });
      expect(requests[0].tools?.map(tool => tool.name)).toContain('publish_image');
      expect(requests[0].system).toContain('To deliver an image, call publish_image');
      const page = await app.application.getSessionHistory({ sessionId });
      const blocks = page.items.flatMap(item => typeof item.content === 'string' ? [] : [...item.content]);
      const tools = blocks.filter(block => block.type === 'tool_use' && block.name === 'publish_image');
      expect(tools).toHaveLength(3);
      expect(tools.filter(tool => 'status' in tool && tool.status === 'error')).toHaveLength(2);
      expect(tools).toContainEqual(expect.objectContaining({ input: { path: '../outside.png' }, status: 'error' }));
      expect(tools).toContainEqual(expect.objectContaining({ input: { path: escapingPath }, status: 'error' }));
      const artifacts = tools.flatMap(tool => 'artifact' in tool && tool.artifact ? [tool.artifact] : []);
      expect(artifacts).toHaveLength(1);
      const [artifact] = artifacts;
      expect(artifact.reference.mediaType).toBe('image/png');
      const downloaded = await app.application.withSessionArtifactRead({
        sessionId, entryId: artifact.entryId, attachmentId: artifact.reference.attachmentId,
      }, new AbortController().signal, async ({ chunks }) => {
        const parts: Uint8Array[] = [];
        for await (const part of chunks) parts.push(part);
        return Buffer.concat(parts);
      });
      expect(downloaded).toEqual(source);
    } finally {
      await app.close();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('refuses Sandbox-enabled publication when policy denies the Session work directory', async () => {
    let sessionId: string;
    const filename = 'output.png';
    const source = await sharp({
      create: { width: 2, height: 3, channels: 3, background: '#2a70c0' },
    }).png().toBuffer();
    const requests: ModelInvocationRequest[] = [];
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      publishPaths: [filename],
      sandboxFiles: {
        config: { enabled: true, network: 'none', read: [], write: [], deny: [join(agentHome, 'work')] },
        calls: [],
        production: true,
      },
      beforeModelRequest: async request => {
        requests.push(request);
        if (requests.length === 1) {
          const files = join(agentHome, 'work', sessionId, 'files');
          await mkdir(files, { recursive: true });
          await writeFile(join(files, filename), source);
        }
      },
    });
    try {
      ({ sessionId } = await app.application.createSession());
      processInboundMock.mockResolvedValue({ normalized: 'Publish the output image.', dropped: [] });
      await testChannel.dispatch({ sessionId, message: 'Publish the output image.' });
      await vi.waitFor(() => {
        expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' }));
      });
      expect(requests[0].tools?.map(tool => tool.name)).toContain('publish_image');
      const page = await app.application.getSessionHistory({ sessionId });
      const blocks = page.items.flatMap(item => typeof item.content === 'string' ? [] : [...item.content]);
      const tools = blocks.filter(block => block.type === 'tool_use' && block.name === 'publish_image');
      expect(tools).toHaveLength(1);
      expect(tools).toContainEqual(expect.objectContaining({ status: 'error' }));
      expect(tools.flatMap(tool => 'artifact' in tool && tool.artifact ? [tool.artifact] : [])).toHaveLength(0);
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('Sandbox filesystem policy rejects read');
    } finally {
      await app.close();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux').each([
    'unavailable directory', 'unregistered publisher',
    'disabled publisher',
  ] as const)('continues a text Turn with %s', async (scenario) => {
    const requests: ModelInvocationRequest[] = [];
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      publishImage: 'output.png',
      denyPublishImage: scenario === 'disabled publisher',
      omitPublishImage: scenario === 'unregistered publisher',
      beforeModelRequest: async request => { requests.push(request); },
    });
    try {
      const { sessionId } = await app.application.createSession();
      const work = join(agentHome, 'work', sessionId);
      const files = join(work, 'files');
      if (scenario === 'unavailable directory') {
        await mkdir(work, { recursive: true });
        await writeFile(files, 'not a directory');
      }
      processInboundMock.mockResolvedValue({ normalized: 'Answer with text.', dropped: [] });
      await testChannel.dispatch({ sessionId, message: 'Answer with text.' });
      await vi.waitFor(() => {
        expect(agentEvents).toContainEqual(expect.objectContaining({
          type: 'run_end', result: expect.objectContaining({ text: 'ok' }),
        }));
      });
      expect(requests).toHaveLength(1);
      expect(requests[0].tools?.map(tool => tool.name)).toContain('read_file');
      expect(requests[0].tools?.map(tool => tool.name)).not.toContain('publish_image');
      expect(requests[0].system).toContain('# Environment');
      expect(requests[0].system).not.toContain('publish_image');
      expect(requests[0].system).toContain(`Host system temporary directory: ${resolve(tmpdir())}`);
      if (scenario === 'unavailable directory') {
        expect(requests[0].system).toContain('No managed session files directory is available');
        expect(requests[0].system).toContain('ask where to save it. Do not fall back to Agent Home.');
        expect(requests[0].system).not.toContain('Write session files to:');
      } else {
        expect(requests[0].system).toContain(`Write session files to: ${await realpath(files)}`);
        expect(requests[0].system).toContain('use a built-in file tool with an absolute path inside this directory');
        expect(requests[0].system).toContain('Image publishing is unavailable');
      }
    } finally {
      await app.close();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('scopes sandboxed file tools to the current Session, including after a fork', async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const requests: ModelInvocationRequest[] = [];
    const csv = 'id,name\n1,Ada\n';
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      sandboxFiles: {
        config: { enabled: true, network: 'none', read: [], write: [], deny: [join(agentHome, 'work', 'restricted')] },
        calls,
      },
      beforeModelRequest: async request => {
        if (requests.length === 0) {
          const output = request.system?.match(/^Write session files to: (.+)$/m)?.[1];
          if (!output) throw new Error('The model was not given a Session output directory.');
          expect(await readdir(output)).toEqual([]);
          calls.unshift({ name: 'write_file', input: { path: join(output, 'report.csv'), content: csv } });
        }
        requests.push(request);
      },
    });
    try {
      const owner = await app.application.createSession();
      const sibling = await app.application.createSession();
      const ownerFiles = join(agentHome, 'work', owner.sessionId, 'files');
      const own = join(ownerFiles, 'report.csv');
      const other = join(agentHome, 'work', sibling.sessionId, 'files', 'report.txt');
      const restricted = join(agentHome, 'work', 'restricted', 'report.txt');
      await mkdir(join(other, '..'), { recursive: true });
      await mkdir(join(restricted, '..'), { recursive: true });
      await writeFile(other, 'SIBLING_PRIVATE');
      await writeFile(restricted, 'RESTRICTED_PRIVATE');
      calls.push(
        { name: 'read_file', input: { path: other } },
        { name: 'write_file', input: { path: other, content: 'OVERWRITE' } },
        { name: 'read_file', input: { path: restricted } },
      );
      const message = 'Generate a small CSV and save it.';
      processInboundMock.mockResolvedValue({ normalized: message, dropped: [] });
      await testChannel.dispatch({ sessionId: owner.sessionId, message });
      await vi.waitFor(() => expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' })));
      expect(await readFile(own, 'utf8')).toBe(csv);
      expect(requests[0].system).toContain(`Write session files to: ${await realpath(ownerFiles)}`);
      expect(requests[0].system).not.toContain('Host system temporary directory:');
      expect(requests[0].system).toContain('use a built-in file tool with an absolute path inside this directory');
      expect(requests[0].system).toContain('Using an explicit path or cwd does not change existing exec permissions.');
      expect(await readFile(other, 'utf8')).toBe('SIBLING_PRIVATE');
      const results = JSON.stringify(requests.at(-1)?.messages);
      expect(results).toContain('Sandbox filesystem policy rejects write');
      expect(results.match(/Sandbox filesystem policy rejects read/gu)).toHaveLength(2);
      expect(results).not.toContain('SIBLING_PRIVATE');
      expect(results).not.toContain('RESTRICTED_PRIVATE');

      const sourceOnly = join(own, '..', 'source-only.txt');
      await writeFile(sourceOnly, 'SOURCE_ONLY_PRIVATE');
      const fork = await app.application.forkSession(owner.sessionId);
      const forkOutput = join(agentHome, 'work', fork.sessionId, 'files', 'report.txt');
      calls.push(
        { name: 'write_file', input: { path: forkOutput, content: 'FORK_OUTPUT' } },
        { name: 'read_file', input: { path: sourceOnly } },
        { name: 'write_file', input: { path: sourceOnly, content: 'OVERWRITE' } },
      );
      await testChannel.dispatch({ sessionId: fork.sessionId, message: 'Run file tools from the fork.' });
      await vi.waitFor(() => expect(agentEvents.filter(event => event.type === 'run_end')).toHaveLength(2));
      expect(await readFile(forkOutput, 'utf8')).toBe('FORK_OUTPUT');
      expect(requests.at(-1)?.system).toContain(`Write session files to: ${await realpath(join(forkOutput, '..'))}`);
      expect(requests.at(-1)?.system).not.toContain(await realpath(ownerFiles));
      expect(await readFile(sourceOnly, 'utf8')).toBe('SOURCE_ONLY_PRIVATE');
      const forkResults = requests.at(-1)?.messages
        .flatMap(message => typeof message.content === 'string' ? [message.content] : [])
        .join('\n');
      for (const action of ['read', 'write']) {
        expect(forkResults).toContain(JSON.stringify(`Sandbox filesystem policy rejects ${action}: ${sourceOnly}`).slice(1, -1));
      }
      expect(forkResults).not.toContain('SOURCE_ONLY_PRIVATE');
    } finally {
      await app.close();
    }
  });

  it('keeps scratch files out of Session files when Sandbox policy permits host temp writes', async () => {
    const requests: ModelInvocationRequest[] = [];
    // Linux rejects the host temp root itself as a configured path, so it grants a subdirectory
    // there; the prompt advertises a Host temp directory only when the policy writes all of it.
    const linux = process.platform === 'linux';
    const temp = linux ? join(tmpdir(), basename(agentHome)) : resolve(tmpdir());
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const scratch = join(temp, basename(agentHome), 'scratch.txt');
    const csv = 'id,name\n1,Ada\n';
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      sandboxFiles: {
        config: { enabled: true, network: 'none', read: [], write: [temp], deny: [] },
        calls,
      },
      beforeModelRequest: async request => {
        if (requests.length === 0) {
          if (linux) expect(request.system).not.toContain('Host system temporary directory:');
          else expect(request.system).toContain(`Host system temporary directory: ${temp}`);
          const output = request.system?.match(/^Write session files to: (.+)$/m)?.[1];
          if (!output) throw new Error('Missing Session files directory in prompt.');
          calls.push(
            { name: 'write_file', input: { path: scratch, content: 'temporary data' } },
            { name: 'write_file', input: { path: join(output, 'report.csv'), content: csv } },
          );
        }
        requests.push(request);
      },
    });
    try {
      const { sessionId } = await app.application.createSession();
      const message = 'Prepare temporary data and save the final CSV.';
      processInboundMock.mockResolvedValue({ normalized: message, dropped: [] });
      await testChannel.dispatch({ sessionId, message });
      await vi.waitFor(() => expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' })));
      const output = join(agentHome, 'work', sessionId, 'files');
      expect(await readFile(scratch, 'utf8')).toBe('temporary data');
      expect(await readFile(join(output, 'report.csv'), 'utf8')).toBe(csv);
      expect(await readdir(output)).toEqual(['report.csv']);
    } finally {
      await app.close();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux').each([
    'denied work directory', 'files is not a directory',
  ])('does not advertise a sandboxed output path when %s', async scenario => {
    const requests: ModelInvocationRequest[] = [];
    const work = join(agentHome, 'work');
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      sandboxFiles: {
        config: {
          enabled: true, network: 'none', read: [], write: [],
          deny: scenario === 'denied work directory' ? [work] : [],
        },
        calls: [],
      },
      beforeModelRequest: async request => { requests.push(request); },
    });
    try {
      const { sessionId } = await app.application.createSession();
      if (scenario === 'files is not a directory') {
        const root = join(work, sessionId);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'files'), 'not a directory');
      }
      const message = 'Generate a small CSV and save it.';
      processInboundMock.mockResolvedValue({ normalized: message, dropped: [] });
      await testChannel.dispatch({ sessionId, message });
      await vi.waitFor(() => expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end' })));
      expect(requests[0].system).toContain('No managed session files directory is available');
      expect(requests[0].system).not.toContain('Write session files to:');
    } finally {
      await app.close();
    }
  });

  it('permits reading an attachment only through its visible Session entry', async () => {
    const sessions = new SessionManager(agentHome);
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const otherSessionId = '22222222-2222-4222-8222-222222222222';
    for (const id of [sessionId, otherSessionId]) {
      await sessions.materializeSession({ sessionId: id, createdAt: 1 });
    }
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1kAAAAASUVORK5CYII=', 'base64');
    const store = new AttachmentStore(agentHome);
    const metadata = { mediaType: 'image/png', dimensions: { width: 1, height: 1 } } as const;
    const reference = await store.storeOriginal(createAttachmentId(), bytes, metadata);
    await store.storeOriginal(createAttachmentId(), bytes, metadata);
    const entry = await sessions.appendMessage(sessionId, {
      turnId: 'attached', role: 'user', content: [reference],
    });
    const { app } = await buildApp(agentHome, { useRealRunner: true });
    try {
      const query = { sessionId, entryId: entry.id, attachmentId: reference.attachmentId };
      await expect(app.application.readSessionAttachment(query)).resolves.toEqual({ mediaType: 'image/png', bytes });
      for (const blocked of [{ ...query, sessionId: otherSessionId }, { ...query, entryId: 'unknown' }]) {
        await expect(app.application.readSessionAttachment(blocked)).rejects.toMatchObject({
          code: 'ATTACHMENT_UNAVAILABLE', message: 'Attachment is not available in this Session.',
        });
      }
      await vi.waitFor(async () => expect(await readdir(join(agentHome, 'attachments'))).toEqual([reference.attachmentId]));
      await expect(app.application.readSessionAttachment(query)).resolves.toEqual({ mediaType: 'image/png', bytes });
    } finally {
      await app.close();
    }
  });

  it('reads committed Artifacts across branch switches and drains admitted reads on shutdown', async () => {
    const store = new AttachmentStore(agentHome);
    const sessions = new SessionManager(agentHome, { attachmentStore: store });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const otherSessionId = '22222222-2222-4222-8222-222222222222';
    for (const id of [sessionId, otherSessionId]) {
      await sessions.materializeSession({ sessionId: id, createdAt: 1 });
    }
    const beforeCall = await sessions.appendMessage(sessionId, {
      turnId: 'turn', role: 'user', content: 'publish the fixture',
    });
    await sessions.appendMessage(sessionId, {
      turnId: 'turn', role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'publish', input: {} }],
    });
    await sessions.appendToolExecutionAccepted(sessionId, {
      turnId: 'turn', callId: 'call', executionId: 'execution', toolName: 'publish',
    });
    const signal = new AbortController().signal;
    const bytes = await sharp({
      create: { width: 256, height: 256, channels: 3, background: '#2a70c0' },
    }).png({ compressionLevel: 0 }).toBuffer();
    const workDir = join(agentHome, 'work', sessionId, 'files');
    const sourcePath = join(workDir, 'output.png');
    let captured = bytes;
    if (process.platform === 'win32') {
      await mkdir(workDir, { recursive: true });
      await writeFile(sourcePath, bytes);
      captured = await sessions.readSessionWorkFile(sessionId, 'output.png', signal);
    }
    const { entryId } = await sessions.publishToolExecutionArtifact(sessionId, {
      executionId: 'execution', outcome: 'success', content: 'done',
    }, { bytes: captured, mediaType: 'image/png', dimensions: { width: 256, height: 256 } }, signal);
    if (process.platform === 'win32') await writeFile(sourcePath, 'replaced after publishing');
    const artifact = sessions.getAsyncToolRecords(sessionId).find(record => record.id === entryId);
    if (artifact?.type !== 'tool_execution_terminal' || !artifact.artifact) throw new Error('Missing Artifact fixture.');
    const query = { sessionId, entryId, attachmentId: artifact.artifact.attachmentId };
    await sessions.close();

    const { app } = await buildApp(agentHome, { useRealRunner: true });
    const unblock = createDeferred<void>();
    let closing: Promise<unknown> | undefined;
    const lookup = SessionManager.prototype.findPublishedArtifact;
    const read = app.application.withSessionArtifactRead.bind(app.application);
    const blocked = { code: 'ATTACHMENT_UNAVAILABLE', message: 'Artifact is not available in this Session.' };
    const consume = vi.fn();
    try {
      await expect(read({ ...query, sessionId: otherSessionId }, signal, consume)).rejects.toMatchObject(blocked);
      await expect(app.application.readSessionAttachment(query)).rejects.toMatchObject({ code: 'ATTACHMENT_UNAVAILABLE' });
      const lookupSpy = vi.spyOn(SessionManager.prototype, 'findPublishedArtifact').mockImplementationOnce(function (this: SessionManager, ...args) {
        const reference = lookup.call(this, ...args);
        queueMicrotask(() => this.branch(sessionId, beforeCall.id));
        return reference;
      });
      try {
        await expect(read(query, signal, async ({ mediaType, byteLength, chunks }) => {
          expect(mediaType).toBe('image/png');
          expect(byteLength).toBe(bytes.length);
          const parts: Uint8Array[] = [];
          for await (const part of chunks) parts.push(part);
          return Buffer.concat(parts);
        })).resolves.toEqual(bytes);
      } finally {
        lookupSpy.mockRestore();
      }

      const started = createDeferred<void>();
      const aborted = createDeferred<void>();
      const active = read(query, signal, async ({ signal: readSignal }) => {
        readSignal.addEventListener('abort', () => aborted.resolve(), { once: true });
        started.resolve();
        await unblock.promise;
        readSignal.throwIfAborted();
      });
      const cancelled = expect(active).rejects.toThrow('Runtime is shutting down.');
      await started.promise;
      let closed = false;
      closing = app.close().then(report => { closed = true; return report; });
      await aborted.promise;
      expect(closed).toBe(false);
      await expect(read(query, signal, consume)).rejects.toMatchObject(blocked);
      unblock.resolve();
      await cancelled;
      await expect(closing).resolves.toMatchObject({ outcome: 'completed', residuals: [] });
    } finally {
      unblock.resolve();
      await (closing ?? app.close());
    }
  });

  it('serves a queued GIF as the same static image later sent to the model and read from history', async () => {
    const { storeInboundMessage } = await vi.importActual<typeof import('../core/media/attachment-pipeline.js')>(
      '../core/media/attachment-pipeline.js',
    );
    processInboundMock.mockImplementation(storeInboundMessage);
    const unblock = createDeferred<void>();
    const requests: ModelInvocationRequest[] = [];
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
      async beforeModelRequest(request) {
        requests.push(structuredClone(request));
        if (requests.length === 1) await unblock.promise;
      },
    });
    const { sessionId } = await app.application.createSession();
    const first = testChannel.dispatch({ sessionId, message: 'Hold the queue' });
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const gif = TWO_FRAME_GIF;
      expect((await sharp(Buffer.from(gif, 'base64')).metadata()).pages).toBe(2);
      await testChannel.dispatch({ sessionId, message: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/gif', data: gif },
      }] });
      const event = agentEvents.find(event => event.type === 'user_message' && event.attachmentSummaries?.length);
      if (event?.type !== 'user_message' || !event.attachmentSummaries?.[0]?.attachmentId) {
        throw new Error('Missing admitted image reference.');
      }
      const query = { sessionId, entryId: event.messageId, attachmentId: event.attachmentSummaries[0].attachmentId };
      const live = await app.application.readSessionAttachment(query);
      expect(live.mediaType).toBe('image/png');
      expect((await sharp(live.bytes).metadata()).format).toBe('png');
      expect(await sharp(live.bytes).removeAlpha().raw().toBuffer()).toEqual(Buffer.from([255, 0, 0]));
      expect(await readdir(join(agentHome, 'attachments'))).toHaveLength(1);
      const encoded = Buffer.from(live.bytes).toString('base64');
      expect(JSON.stringify(event)).not.toContain(encoded);
      expect(JSON.stringify(event)).not.toContain(gif);
      unblock.resolve();
      await first;
      await vi.waitFor(() => {
        const start = agentEvents.find(candidate => candidate.type === 'run_start' && candidate.originMessageId === event.messageId);
        if (start?.type !== 'run_start') throw new Error('Queued image Turn did not start.');
        expect(agentEvents).toContainEqual(expect.objectContaining({ type: 'run_end', turnId: start.turnId }));
      });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.messages.at(-1)?.content).toEqual(expect.arrayContaining([expect.objectContaining({
        type: 'image', source: { type: 'base64', media_type: 'image/png', data: encoded },
      })]));
      const page = await app.application.getSessionHistory({ sessionId });
      const item = page.items.find(item => item.messageId === event.messageId);
      if (!item) throw new Error('Missing persisted image message.');
      expect(item.content).toEqual([expect.objectContaining({ type: 'image_attachment', attachmentId: query.attachmentId })]);
      await expect(app.application.readSessionAttachment({ ...query, entryId: item.entryId })).resolves.toEqual(live);
      await expect(app.application.readSessionAttachment(query)).resolves.toEqual(live);
    } finally {
      unblock.resolve();
      try {
        await first;
      } finally {
        await app.close();
      }
    }
  });

  it('preserves the message and builds a timestamped model-only user prompt', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'hello', dropped: [] });

    const { app, runnerRun, testChannel, agentEvents, runtimeEvents } =
      await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: 'hello',
      clientId: 'c1',
    });

    expect(runnerRun).toHaveBeenCalledTimes(1);
    expect(runnerRun.mock.calls[0]?.[0]?.message).toBe('hello');
    expect(runnerRun.mock.calls[0]?.[0]?.userPrompt).toMatch(
      /^<turn_start>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z<\/turn_start>\n\nhello$/,
    );
    assertNoAttachmentEvents(runtimeEvents, agentEvents);
    await app.close();
  });

  it('normalizes and snapshots a supported reasoning preference before enqueue', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'reason', dropped: [] });
    const { app, runnerRun, testChannel, agentEvents } = await buildApp(agentHome, {
      reasoning: { thinking: ['on'], efforts: ['high'] },
    });

    const reasoning = { thinking: 'on', effort: 'high' } as const;
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'reason',
      reasoning,
      clientId: 'c1',
    });

    expect(runnerRun).toHaveBeenCalledWith(expect.objectContaining({
      reasoningPreference: reasoning,
      reasoningPolicy: reasoning,
    }));
    expect(agentEvents).toContainEqual(expect.objectContaining({
      type: 'user_message',
      reasoning,
    }));
    await app.close();
  });

  it.each([
    { effrot: 'high' },
    { thinking: 'on', effort: 'none' },
    { thinking: 'off', effort: 'high' },
  ])('rejects invalid reasoning before media processing and enqueue: %j', async (reasoning) => {
    const { app, runnerRun, testChannel, agentEvents } = await buildApp(agentHome);

    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: 'invalid reasoning',
      reasoning: reasoning as never,
      clientId: 'c1',
    })).rejects.toMatchObject({
      name: 'ChannelOperationError',
      code: 'REQUEST_INVALID',
    });

    expect(processInboundMock).not.toHaveBeenCalled();
    expect(runnerRun).not.toHaveBeenCalled();
    expect(agentEvents).toEqual([]);
    await app.close();
  });

  it('rejects an unsupported explicit reasoning option before Runner execution', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'unsupported', dropped: [] });
    const { app, runnerRun, testChannel } = await buildApp(agentHome, {
      reasoning: { efforts: ['low'] },
    });

    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: 'unsupported',
      reasoning: { effort: 'high' },
      clientId: 'c1',
    })).rejects.toThrow('does not support the requested reasoning policy');

    expect(runnerRun).not.toHaveBeenCalled();
    await app.close();
  });

  it('mixed text + image message is forwarded as ChatContentBlock[]', async () => {
    const normalized: ChatContentBlock[] = [
      { type: 'text', text: 'see image' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
        dimensions: { width: 10, height: 10 },
      },
    ];
    processInboundMock.mockResolvedValue({ normalized, dropped: [] });

    const { app, runnerRun, testChannel } = await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: [{ type: 'text', text: 'see image' }] as InboundContentBlock[],
      clientId: 'c1',
    });

    const got = runnerRun.mock.calls[0]?.[0]?.message as ChatContentBlock[];
    expect(Array.isArray(got)).toBe(true);
    expect(got).toEqual(normalized);
    const prompt = runnerRun.mock.calls[0]?.[0]?.userPrompt as ChatContentBlock[];
    expect(prompt[0]).toEqual({
      type: 'text', text: expect.stringMatching(/^<turn_start>.*<\/turn_start>\n\nsee image$/u),
    });
    expect(prompt[1]).toEqual(normalized[1]);
    expect(got[0]?.type).toBe('text');
    expect((got[0] as { text: string }).text).toContain('see image');
    // Image block preserved unchanged (position + dimensions)
    expect(got[1]).toMatchObject({
      type: 'image',
      source: { media_type: 'image/png', data: 'aaaa' },
      dimensions: { width: 10, height: 10 },
    });
    await app.close();
  });

  it('does not invoke the provider path when image capability is explicitly unsupported', async () => {
    const normalized: ChatContentBlock[] = [{
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
      dimensions: { width: 10, height: 10 },
    }];
    processInboundMock.mockResolvedValue({ normalized, dropped: [] });

    const { app, runnerRun, testChannel } = await buildApp(agentHome, { mediaKinds: [] });
    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aaaa' },
      }],
      clientId: 'c1',
    })).rejects.toThrow('does not support all requested media kinds');

    expect(runnerRun).not.toHaveBeenCalled();
    await app.close();
  });

  it('attempts an image request when media capability is unknown', async () => {
    const normalized: ChatContentBlock[] = [{
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
      dimensions: { width: 10, height: 10 },
    }];
    processInboundMock.mockResolvedValue({ normalized, dropped: [] });

    const { app, runnerRun, testChannel } = await buildApp(agentHome, { mediaKinds: null });
    await testChannel.dispatch({
      sessionId: 'main',
      message: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aaaa' },
      }],
      clientId: 'c1',
    });

    expect(runnerRun).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('rejects text and attachments atomically when one attachment fails', async () => {
    processInboundMock.mockResolvedValue({
      normalized: 'hello world',
      dropped: [{ blockIndex: 1, reason: 'too_large' }] satisfies DroppedAttachment[],
    });

    const { app, runnerRun, testChannel, agentEvents, runtimeEvents } =
      await buildApp(agentHome);

    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: 'hello world',
      clientId: 'c1',
    })).rejects.toEqual(expect.objectContaining({
      name: ChannelOperationError.name,
      code: 'ATTACHMENT_REJECTED',
      message: expect.stringContaining('attachment validation failure'),
    }));

    expect(runnerRun).not.toHaveBeenCalled();
    expect(agentEvents).toEqual([]);
    assertNoAttachmentEvents(runtimeEvents, agentEvents);
    await app.close();
  });

  it('rejects a pure bad attachment before enqueue', async () => {
    processInboundMock.mockResolvedValue({
      normalized: [],
      dropped: [{ blockIndex: 0, reason: 'unsupported_mime' }],
    });

    const { app, runnerRun, testChannel } = await buildApp(agentHome);

    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: [
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'x' },
        },
      ] satisfies InboundContentBlock[],
      clientId: 'c1',
    })).rejects.toThrow('attachment validation failure');

    expect(runnerRun).not.toHaveBeenCalled();
    await app.close();
  });

  it('degenerate input (no text, no successful attachments, no drops) skips enqueue', async () => {
    processInboundMock.mockResolvedValue({ normalized: '', dropped: [] });

    const { app, runnerRun, testChannel } = await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: '',
      clientId: 'c1',
    });

    expect(runnerRun).not.toHaveBeenCalled();
    await app.close();
  });

  it('steering: image-bearing message remains multimodal when active capability is unknown', async () => {
    const normalized: ChatContentBlock[] = [
      { type: 'text', text: 'steer me' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
        dimensions: { width: 10, height: 10 },
      },
    ];

    const releaseRun = createDeferred<void>();
    let drainedSteering: ChatMessage[] = [];

    const runnerRun = vi.fn(async (params: {
      steeringSource?: { claimReady(): ChatMessage[] };
      prepareSteeringMessages?: (messages: ChatMessage[]) => Promise<ChatMessage[]>;
    }): Promise<RunResult> => {
      await releaseRun.promise;
      const claimed = params.steeringSource?.claimReady() ?? [];
      drainedSteering = params.prepareSteeringMessages
        ? await params.prepareSteeringMessages(claimed)
        : claimed;
      return defaultRunResult('done');
    });

    const { app, testChannel } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    // 1) First turn: text only, starts the run loop and blocks at runnerRun
    processInboundMock.mockResolvedValueOnce({
      normalized: 'first',
      dropped: [],
    });
    const firstDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      clientId: 'c1',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    // 2) Steering dispatch: text + image is retained in the canonical FIFO.
    processInboundMock.mockResolvedValueOnce({ normalized, dropped: [] });
    await testChannel.dispatch({
      sessionId: 'main',
      message: [{ type: 'text', text: 'steer me' }] as InboundContentBlock[],
      clientId: 'c2',
    });

    releaseRun.resolve();
    await firstDispatch;

    expect(drainedSteering).toHaveLength(1);
    expect(drainedSteering[0]?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', text: expect.stringContaining('steer me') }),
      expect.objectContaining({ type: 'image' }),
    ]));

    await app.close();
  });

  it('steering: a pure image can be claimed when active capability is unknown', async () => {
    const releaseRun = createDeferred<void>();
    let drainedSteering: ChatMessage[] = [];

    const runnerRun = vi.fn(async (params: {
      steeringSource?: { claimReady(): ChatMessage[] };
      prepareSteeringMessages?: (messages: ChatMessage[]) => Promise<ChatMessage[]>;
    }): Promise<RunResult> => {
      await releaseRun.promise;
      const claimed = params.steeringSource?.claimReady() ?? [];
      drainedSteering = params.prepareSteeringMessages
        ? await params.prepareSteeringMessages(claimed)
        : claimed;
      return defaultRunResult('done');
    });

    const { app, testChannel } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    processInboundMock.mockResolvedValueOnce({
      normalized: 'first',
      dropped: [],
    });
    const firstDispatch = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      clientId: 'c1',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    // Steering dispatch with only an image block (no text in normalized)
    processInboundMock.mockResolvedValueOnce({
      normalized: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aaaa' },
          dimensions: { width: 10, height: 10 },
        },
      ],
      dropped: [],
    });
    await testChannel.dispatch({
      sessionId: 'main',
      message: [
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'aaaa' },
        },
      ] satisfies InboundContentBlock[],
      clientId: 'c2',
    });

    releaseRun.resolve();
    await firstDispatch;

    expect(drainedSteering).toHaveLength(1);
    expect(drainedSteering[0]?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image' }),
    ]));
    await app.close();
  });

  it('does not emit user or turn events for a rejected attachment message', async () => {
    processInboundMock.mockResolvedValue({
      normalized: 'hello',
      dropped: [{ blockIndex: 0, reason: 'unsupported_mime' }],
    });

    const { app, testChannel, runtimeEvents, agentEvents } =
      await buildApp(agentHome);

    await expect(testChannel.dispatch({
      sessionId: 'main',
      message: 'hello',
      clientId: 'c1',
    })).rejects.toThrow('attachment validation failure');

    expect(agentEvents).toEqual([]);
    assertNoAttachmentEvents(runtimeEvents, agentEvents);
    await app.close();
  });
});

// ── user_message emit tests ─────────────────────────────────────
// channel-multi-client-user-message-spec §7 unit tests
describe('RuntimeApp handleInboundChannelMessage user_message emit', () => {
  let agentHome: string;

  beforeEach(async () => {
    agentHome = await mkdtemp(join(tmpdir(), 'runtime-usermsg-test-'));
    processInboundMock.mockReset();
  });

  afterEach(async () => {
    await rm(agentHome, { recursive: true, force: true });
  });

  it('CH-02 threads the queued user_message ID to the runner', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'hello world', dropped: [] });

    const { app, testChannel, agentEvents, runnerRun } = await buildApp(agentHome);

    const before = Date.now();
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'hello world',
      clientId: 'client-A',
    });
    const after = Date.now();

    const userMsgs = agentEvents.filter((e) => e.type === 'user_message');
    expect(userMsgs).toHaveLength(1);
    const evt = userMsgs[0]! as Extract<AgentEvent, { type: 'user_message' }>;
    expect(evt.sessionId).toBe('main');
    expect(evt.content).toBe('hello world');
    expect(evt.originClientId).toBe('client-A');
    expect(evt.messageId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(evt.timestamp).toBeGreaterThanOrEqual(before);
    expect(evt.timestamp).toBeLessThanOrEqual(after);
    expect(evt.attachmentSummaries).toBeUndefined();

    // originMessageId threaded to runner
    expect(runnerRun).toHaveBeenCalledTimes(1);
    const runParams = runnerRun.mock.calls[0]?.[0] as { originMessageId?: string; turnId?: string };
    expect(runParams.originMessageId).toBe(evt.messageId);
    expect(runParams.turnId).toMatch(/^[0-9a-f-]{36}$/i);

    await app.close();
  });

  it('queued path: originClientId is null when clientId absent (CLI / library entry)', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'from cli', dropped: [] });

    const { app, testChannel, agentEvents } = await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: 'from cli',
    });

    const evt = agentEvents.find((e) => e.type === 'user_message') as
      | Extract<AgentEvent, { type: 'user_message' }>
      | undefined;
    expect(evt).toBeDefined();
    expect(evt!.originClientId).toBeNull();

    await app.close();
  });

  it('queued path: image attachment surfaces summary but no raw bytes', async () => {
    const normalized: ChatContentBlock[] = [
      { type: 'text', text: 'look' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'YWFhYQ==' },
        dimensions: { width: 1, height: 1 },
      },
    ];
    processInboundMock.mockResolvedValue({ normalized, dropped: [] });

    const { app, testChannel, agentEvents } = await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: [{ type: 'text', text: 'look' }] as InboundContentBlock[],
      clientId: 'c1',
    });

    const evt = agentEvents.find((e) => e.type === 'user_message') as
      | Extract<AgentEvent, { type: 'user_message' }>
      | undefined;
    expect(evt).toBeDefined();
    expect(evt!.attachmentSummaries).toHaveLength(1);
    expect(evt!.attachmentSummaries![0]).toMatchObject({
      type: 'image',
      mime: 'image/png',
    });
    // raw base64 must not leak into event payload
    expect(JSON.stringify(evt)).not.toContain('YWFhYQ==');
    // text content preserved (assembleInboundMessage prepends drop notice to first
    // text block only if any dropped; here no drops so pure "look")
    expect(evt!.content).toContain('look');

    await app.close();
  });

  it('claims FIFO input regardless of model selection without allocating queued gates', async () => {
    const releaseRun = createDeferred<void>();
    let claimed: ReturnType<NonNullable<RunParams['steeringSource']>['claimReady']> = [];
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (params.message === 'first') {
        await releaseRun.promise;
        claimed = params.steeringSource?.claimReady() ?? [];
      }
      return defaultRunResult(String(params.message));
    });
    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    processInboundMock.mockResolvedValueOnce({ normalized: 'first', dropped: [] });
    const first = testChannel.dispatch({ sessionId: 'main', message: 'first' });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    processInboundMock.mockResolvedValueOnce({ normalized: 'same', dropped: [] });
    await testChannel.dispatch({ sessionId: 'main', message: 'same' });
    processInboundMock.mockResolvedValueOnce({ normalized: 'other', dropped: [] });
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'other',
      modelReference: { providerId: ' test ', modelId: 'other-model' },
    });
    processInboundMock.mockResolvedValueOnce({ normalized: 'later', dropped: [] });
    await testChannel.dispatch({ sessionId: 'main', message: 'later' });

    const runtime = app.application as unknown as {
      messageScheduler: SessionMessageScheduler;
      requestGates: Map<string, unknown>;
    };
    expect(runtime.messageScheduler.pendingCount('main')).toBe(3);
    expect(runtime.requestGates.size).toBe(1);

    releaseRun.resolve();
    await first;
    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(1);
      expect(app.application.getState().activeRunCount).toBe(0);
    });

    const messages = agentEvents.filter(
      (event): event is Extract<AgentEvent, { type: 'user_message' }> =>
        event.type === 'user_message',
    );
    expect(messages).toHaveLength(4);
    expect(claimed).toEqual(['same', 'other', 'later'].map((content, index) => ({
      role: 'user', content, messageId: messages[index + 1]?.messageId,
    })));
    expect(runnerRun.mock.calls.map(([params]) => params.message)).toEqual([
      'first',
    ]);
    expect(runtime.messageScheduler.pendingCount('main')).toBe(0);
    expect(runtime.requestGates.size).toBe(0);
    expect(agentEvents.filter((event) => event.type === 'user_message_bound')).toEqual(
      messages.slice(1).map((message) => expect.objectContaining({
        messageId: message.messageId,
        binding: 'steering',
      })),
    );

    await app.close();
  });

  it('degenerate input (assembled === undefined): does not emit user_message', async () => {
    processInboundMock.mockResolvedValue({ normalized: '', dropped: [] });

    const { app, testChannel, agentEvents, runnerRun } = await buildApp(agentHome);

    await testChannel.dispatch({
      sessionId: 'main',
      message: '',
      clientId: 'c1',
    });

    const userMsgs = agentEvents.filter((e) => e.type === 'user_message');
    expect(userMsgs).toHaveLength(0);
    expect(runnerRun).not.toHaveBeenCalled();

    await app.close();
  });

  it('leaves unclaimed FIFO messages for distinct Turns without duplicate intake events', async () => {
    const releaseRun = createDeferred<void>();
    const releasePromotedRun = createDeferred<void>();
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (params.message === 'first') {
        await releaseRun.promise;
      } else if (params.message === 'steer one') {
        await releasePromotedRun.promise;
      }
      return defaultRunResult(String(params.message));
    });

    const { app, testChannel, agentEvents, runtimeEvents } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    // First dispatch: starts and blocks the runner
    processInboundMock.mockResolvedValueOnce({ normalized: 'first', dropped: [] });
    const first = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      clientId: 'client-A',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    // Second dispatch: routes to steering (active turn present)
    processInboundMock.mockResolvedValueOnce({ normalized: 'steer one', dropped: [] });
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'steer one',
      clientId: 'client-B',
      modelReference: { providerId: 'test', modelId: 'test-model' },
    });
    processInboundMock.mockResolvedValueOnce({ normalized: 'steer two', dropped: [] });
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'steer two',
      clientId: 'client-C',
    });

    const userMsgs = agentEvents.filter((e) => e.type === 'user_message') as Array<
      Extract<AgentEvent, { type: 'user_message' }>
    >;
    expect(userMsgs).toHaveLength(3);
    expect(userMsgs[0]!.originClientId).toBe('client-A');
    expect(userMsgs[1]!.originClientId).toBe('client-B');
    expect(userMsgs[1]!.content).toBe('steer one');
    expect(userMsgs[2]!.originClientId).toBe('client-C');

    // Steering does not interrupt or spawn a Turn before normal completion.
    expect(runnerRun).toHaveBeenCalledTimes(1);

    releaseRun.resolve();
    await first;
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(2));

    expect(runnerRun.mock.calls[1]![0]).toEqual(expect.objectContaining({
      originMessageId: userMsgs[1]!.messageId,
      resolvedModel: expect.objectContaining({
        identity: { providerId: 'test', modelId: 'test-model' },
      }),
    }));
    const promotedTurnId = runnerRun.mock.calls[1]![0].turnId;
    const routeMap = (
      app.application as unknown as {
        routeContextByTurn: Map<string, { originClientId?: string; originChannel?: Channel }>;
      }
    ).routeContextByTurn;
    expect(routeMap.get(promotedTurnId)).toEqual(expect.objectContaining({
      originClientId: 'client-B',
      originChannel: expect.objectContaining({ id: 'intake-test' }),
    }));

    releasePromotedRun.resolve();
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(3));
    expect(runnerRun.mock.calls.map(([params]) => params.message)).toEqual([
      'first',
      'steer one',
      'steer two',
    ]);
    const starts = runtimeEvents.filter((event) => event.type === 'turn_start');
    expect(starts.map((event) => event.originMessageId)).toEqual([
      userMsgs[0]!.messageId,
      userMsgs[1]!.messageId,
      userMsgs[2]!.messageId,
    ]);
    expect(agentEvents.filter((event) => event.type === 'user_message')).toHaveLength(3);
    await app.close();
  });

  it.each([
    { stopReason: 'max_llm_calls' },
    { stopReason: 'aborted' },
    { stopReason: 'error' },
  ])(
    'schedules unclaimed FIFO input after $stopReason',
    async ({ stopReason }) => {
      const releaseRun = createDeferred<void>();
      const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
        if (params.message === 'first') {
          await releaseRun.promise;
          return {
            ...defaultRunResult('first result'),
            stopReason,
          };
        }
        return defaultRunResult('promoted result');
      });
      const { app, testChannel } = await buildApp(agentHome, {
        steerMode: true,
        runnerRun,
      });

      processInboundMock.mockResolvedValueOnce({ normalized: 'first', dropped: [] });
      const first = testChannel.dispatch({
        sessionId: 'main',
        message: 'first',
      });
      await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

      processInboundMock.mockResolvedValueOnce({ normalized: 'late', dropped: [] });
      await testChannel.dispatch({
        sessionId: 'main',
        message: 'late',
      });

      releaseRun.resolve();
      await first;
      await vi.waitFor(() => {
        expect(runnerRun).toHaveBeenCalledTimes(2);
        expect(app.application.getState().activeRunCount).toBe(0);
      });
      expect(runnerRun.mock.calls[1]![0].message).toEqual(
        'late',
      );

      await app.close();
    },
  );

  it('schedules unclaimed FIFO input when the active Turn throws', async () => {
    const releaseRun = createDeferred<void>();
    const runnerRun = vi.fn(async (params: RunParams): Promise<RunResult> => {
      if (params.message === 'first') {
        await releaseRun.promise;
        throw new Error('test failure');
      }
      return defaultRunResult('late');
    });
    const { app, testChannel } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    processInboundMock.mockResolvedValueOnce({ normalized: 'first', dropped: [] });
    const first = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
    });
    await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));

    processInboundMock.mockResolvedValueOnce({ normalized: 'late', dropped: [] });
    await testChannel.dispatch({
      sessionId: 'main',
      message: 'late',
    });

    releaseRun.resolve();
    await expect(first).rejects.toThrow('test failure');
    await vi.waitFor(() => {
      expect(runnerRun).toHaveBeenCalledTimes(2);
      expect(app.application.getState().activeRunCount).toBe(0);
    });
    expect(runnerRun.mock.calls[1]![0].message).toEqual(
      'late',
    );

    await app.close();
  });

  it('keeps a real image reserved after FIFO steering claim and before append', async () => {
    const { storeInboundMessage } = await vi.importActual<typeof import('../core/media/attachment-pipeline.js')>(
      '../core/media/attachment-pipeline.js',
    );
    const releaseRun = createDeferred<void>();
    let storage: AttachmentStore | undefined;
    let drainedSteering: ChatMessage[] = [];
    const sweepFailures = vi.fn();
    const signal = new AbortController().signal;

    const runnerRun = vi.fn(async (params: {
      steeringSource?: { claimReady(): ChatMessage[] };
      prepareSteeringMessages?: (messages: ChatMessage[]) => Promise<ChatMessage[]>;
    }): Promise<RunResult> => {
      await releaseRun.promise;
      const claimed = params.steeringSource?.claimReady() ?? [];
      if (!storage) throw new Error('Upload did not use the shared store.');
      const orphan = await storage.storeOriginal(createAttachmentId(), Buffer.from([1]), {
        mediaType: 'image/png', dimensions: { width: 1, height: 1 },
      });
      await storage.sweep(signal, async () => {}, sweepFailures);
      await expect(storage.readOriginal(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
      drainedSteering = params.prepareSteeringMessages
        ? await params.prepareSteeringMessages(claimed)
        : claimed;
      return defaultRunResult('done');
    });

    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      steerMode: true,
      runnerRun,
    });

    processInboundMock.mockResolvedValueOnce({ normalized: 'first', dropped: [] });
    const first = testChannel.dispatch({
      sessionId: 'main',
      message: 'first',
      clientId: 'client-A',
    });
    try {
      await vi.waitFor(() => expect(runnerRun).toHaveBeenCalledTimes(1));
      processInboundMock.mockImplementationOnce((message, store) => {
        storage = store;
        return storeInboundMessage(message, store);
      });
      await testChannel.dispatch({
        sessionId: 'main',
        message: [{
          type: 'image',
          source: {
            type: 'base64', mediaType: 'image/gif', data: TWO_FRAME_GIF,
          },
        }],
        clientId: 'client-B',
      });
      releaseRun.resolve();
      await first;

      const userMsgs = agentEvents.filter(e => e.type === 'user_message');
      expect(userMsgs).toHaveLength(2);
      const steeringEvt = userMsgs[1];
      const reference = steeringEvt?.attachmentSummaries?.[0];
      expect(steeringEvt?.content).toBe('');
      expect(reference?.attachmentId).toBeDefined();
      expect(drainedSteering).toHaveLength(1);
      expect(drainedSteering[0]?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'image_attachment', attachmentId: reference?.attachmentId }),
      ]));
      if (!storage) throw new Error('Missing shared store.');
      await storage.sweep(signal, async () => {}, sweepFailures);
      expect(sweepFailures).not.toHaveBeenCalled();
      expect(await readdir(join(agentHome, 'attachments'))).toEqual([]);
    } finally {
      releaseRun.resolve();
      try {
        await first;
      } finally {
        await app.close();
      }
    }
  });

  it('CH-02 correlates a runtime-generated message ID through real runner events', async () => {
    processInboundMock.mockResolvedValue({ normalized: 'go', dropped: [] });
    const sessionId = '00000000-0000-4000-8000-000000000001';
    await new SessionManager(agentHome).materializeSession({
      sessionId,
      createdAt: 1,
    });

    const { app, testChannel, agentEvents } = await buildApp(agentHome, {
      useRealRunner: true,
    });

    await testChannel.dispatch({
      sessionId,
      message: 'go',
      clientId: 'c1',
    });

    const correlatedEvents = agentEvents.filter((event) =>
      event.type === 'user_message' || event.type === 'run_start' || event.type === 'run_end');
    expect(correlatedEvents.map((event) => event.type)).toEqual([
      'user_message',
      'run_start',
      'run_end',
    ]);
    const userMessage = correlatedEvents[0] as Extract<AgentEvent, { type: 'user_message' }>;
    const runStart = correlatedEvents[1] as Extract<AgentEvent, { type: 'run_start' }>;
    const runEnd = correlatedEvents[2] as Extract<AgentEvent, { type: 'run_end' }>;
    expect(runStart.originMessageId).toBe(userMessage.messageId);
    expect(runEnd.turnId).toBe(runStart.turnId);

    await app.close();
  });
});

// ── helpers ────────────────────────────────────────────────────

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function defaultRunResult(text: string): RunResult {
  return {
    text,
    content: [{ type: 'text', text }],
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
    toolRounds: 0,
  };
}

function createTestChannel(id: string, approve = false): {
  channel: Channel;
  unit: LoadedRuntimeUnit;
  dispatch(req: ChannelRunRequest): Promise<void>;
} {
  let handler: ((req: ChannelRunRequest) => Promise<void>) | undefined;
  let respond: Parameters<NonNullable<Channel['interaction']>['onInteractionResponse']>[0] | undefined;
  const completion = createDeferred<ChannelCompletion>();
  const channel: Channel = {
    id,
    completion: completion.promise,
    interaction: {
      sendInteractionRequest(request) {
        if (!approve || request.kind !== 'approval') return { status: 'unavailable', reason: 'delivery_failed' };
        respond?.({ id: request.id, kind: 'approval', outcome: 'submitted', decision: 'allow' });
        return { status: 'accepted' };
      },
      sendInteractionClosed: () => {},
      onInteractionResponse(next) { respond = next; },
    },
    send() {},
    onMessage(next) {
      handler = next;
    },
    async start() {},
    async stop() {
      completion.resolve({ outcome: 'closed', reason: 'stopped' });
    },
  };
  return {
    channel,
    unit: createLoadedRuntimeUnit({
      registration: {
      id: `builtin-test-channel-${id}`,
      source: 'builtin',
      register(api) {
        api.registerChannel({ id, create: () => channel });
      },
      },
      required: false,
    }),
    async dispatch(req) {
      if (!handler) throw new Error('handler not registered');
      await handler(req);
    },
  };
}

async function buildApp(
  agentHome: string,
  options: {
    steerMode?: boolean;
    runnerRun?: ReturnType<typeof vi.fn>;
    useRealRunner?: boolean;
    beforeModelRequest?: (request: ModelInvocationRequest) => Promise<void>;
    mediaKinds?: readonly ['image'] | readonly [] | null;
    reasoning?: ReasoningCapabilities | null;
    publishImage?: string;
    publishPaths?: readonly string[];
    denyPublishImage?: boolean;
    omitPublishImage?: boolean;
    sandboxFiles?: {
      config: NonNullable<RuntimeBuiltinToolOptions['sandbox']>;
      calls: { name: string; input: Record<string, unknown> }[];
      production?: boolean;
    };
  } = {},
): Promise<{
  app: RuntimeHandle;
  runnerRun: ReturnType<typeof vi.fn>;
  testChannel: ReturnType<typeof createTestChannel>;
  runtimeEvents: RuntimeEvent[];
  agentEvents: AgentEvent[];
}> {
  const runnerRun =
    options.runnerRun ??
    vi.fn(async (): Promise<RunResult> => defaultRunResult('ok'));

  const builtinTool: Tool = {
    name: 'demo_tool',
    description: 'Demo tool',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { outcome: 'success', content: 'ok' };
    },
  };

  const deps: Partial<RuntimeDependencies> = {
    createBuiltinProviderUnit: () => {
      let initial = true;
      let fileCallId = 0;
      const invocationPort = options.useRealRunner
        ? ({
          async *chatStream(request: ModelInvocationRequest): AsyncGenerator<ModelStreamEvent> {
            await options.beforeModelRequest?.(request);
            yield { type: 'message_start' };
            if (options.sandboxFiles?.calls.length) {
              for (const { name, input } of options.sandboxFiles.calls.splice(0)) {
                yield { type: 'tool_call', call: {
                  callId: `file-${++fileCallId}`, name, input: { state: 'ready', value: input },
                } };
              }
              yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
              return;
            }
            const publishPaths = options.publishPaths
              ?? (options.publishImage ? ['../outside.png', options.publishImage] : undefined);
            if (publishPaths && initial && request.tools?.some(tool => tool.name === 'publish_image')) {
              initial = false;
              for (const [index, path] of publishPaths.entries()) {
                yield { type: 'tool_call', call: {
                  callId: `image-${index}`, name: 'publish_image', input: { state: 'ready', value: { path } },
                } };
              }
              yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
              return;
            }
            yield { type: 'text_delta', text: 'ok' };
            yield {
              type: 'message_end',
              stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1 },
            };
          },
          async chat() { throw new Error('Not used in tests'); },
        }) as never
        : unusedInvocationPort;
      return createTestProviderUnit({
        id: 'test',
        protocol: 'test',
        getModelCatalog: async () => ({ models: [
          {
            modelId: 'test-model',
            ...(options.reasoning
              ? { capabilities: { reasoning: options.reasoning } }
              : {}),
          },
          {
            modelId: 'other-model',
            ...(options.reasoning
              ? { capabilities: { reasoning: options.reasoning } }
              : {}),
          },
        ], resolveModel: (modelId, connection) => ({
          ok: true,
          descriptor: { invocationPort: invocationPort,
            identity: { providerId: 'test', modelId },
            protocol: 'test',
            connection,
            facts: {
              effectiveContextLimit: 200_000,
              maximumOutputTokens: 8192,
              toolUse: true,
              ...(options.mediaKinds === null
                ? {}
                : { mediaKinds: options.mediaKinds ?? ['image'] }),
              ...(options.reasoning ? { reasoning: options.reasoning } : {}),
            },
          },
        }),  }),

        resolveConnection: () => ({ ok: true, connection: { endpointId: 'test' } }),

      });
    },
    ...(options.useRealRunner
      ? {}
      : {
          createSessionManager: () => ({
            initialize: vi.fn(async () => undefined),
            prepareSessionWorkDirectory: vi.fn(async (sessionId: string) => join(agentHome, 'work', sessionId, 'files')),
            sweepExpiredSubagentTranscripts: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
            getSubagentPresentationRoute: vi.fn(() => undefined),
            getPersistedSession: vi.fn((sessionId: string) => ({
              sessionId,
              createdAt: 1,
              updatedAt: 1,
            })),
          }) as never,
        }),
    createMemoryManager: async () => null,
    ...(options.publishImage || options.publishPaths || options.sandboxFiles
      ? {}
      : { createSystemPromptBuilder: () => ({ build: () => 'SYSTEM_PROMPT' }) as never }),
    createAgentRunner: (config: AgentRunnerConfig) => options.useRealRunner
      ? new AgentRunner(config)
      : ({
          run: runnerRun,
          on: vi.fn(),
        }) as unknown as AgentRunner,
    ...(options.omitPublishImage || (options.sandboxFiles && !options.sandboxFiles.production)
      ? {
          getBuiltinContributionUnits: ({ agentHome, sandbox, filesystemPlan, resolveFilesystemPlan }) => [
            createEnvironmentContribution({
              agentHome, sandbox, filesystemPlan, resolveFilesystemPlan,
              webFetchEnabled: false, processEnabled: false, execEnabled: false,
            }),
          ],
        }
      : options.publishImage || options.publishPaths || options.sandboxFiles
        ? {}
        : { getBuiltinContributionUnits: () => [builtinUnit(builtinTool)] }),
  };

  const runtimeEvents: RuntimeEvent[] = [];
  const agentEvents: AgentEvent[] = [];
  const testChannel = createTestChannel('intake-test', options.publishImage !== undefined || options.publishPaths !== undefined || options.sandboxFiles !== undefined);

  const app = await RuntimeApp.create({
    agentHome: agentHome,
    ...(options.denyPublishImage ? { cliOverrides: { tools: { deny: ['publish_image'] } } } : {}),
    loadedUnits: [testChannel.unit],
    applicationConfig: {
      llm: {
        defaultModel: { providerId: 'test', modelId: 'test-model' },
        builtin: {
          baseURL: 'https://example.test/v1',
          models: [
            { modelId: 'test-model', protocol: 'openai-responses' },
            { modelId: 'other-model', protocol: 'openai-responses' },
          ],
        },
      },
      agents: {
        ...(options.sandboxFiles ? { sandbox: options.sandboxFiles.config } : {}),
        memory: { ...DEFAULT_MEMORY_CONFIG, enabled: false },
        steeringEnabled: options.steerMode ?? false,
        maxSubagentDepth: 1,
        defaults: createDefaultAgentConfig(),
        list: [],
      },
      logger: structuredClone(DEFAULT_LOGGER_CONFIG),
    },
    dependencies: deps,
    onEvent: (e) => runtimeEvents.push(e),
    onAgentEvent: (e) => agentEvents.push(e),
  });

  return { app, runnerRun, testChannel, runtimeEvents, agentEvents };
}

function createTestProviderUnit(provider: ProviderProjectionEntry): LoadedRuntimeUnit {
  return createLoadedRuntimeUnit({
    registration: {
      id: 'builtin-test-provider',
      source: 'builtin',
      register(api) { api.registerProvider(provider); },
    },
    required: true,
  });
}

function builtinUnit(tool: Tool): RuntimeContributionUnit {
  return {
    id: `builtin-test-${tool.name}`,
    source: 'builtin',
    register(api) {
      api.registerTool(tool);
    },
  };
}

function assertNoAttachmentEvents(
  runtimeEvents: RuntimeEvent[],
  agentEvents: AgentEvent[],
): void {
  // No 'error' / 'warning' event with attachment-related code
  for (const e of runtimeEvents) {
    if (e.type === 'error' || e.type === 'warning') {
      expect(e.info.message.toLowerCase()).not.toContain('attachment');
      expect(e.info.code).not.toBe('RUN_REJECTED');
    }
  }
  // No attachment events on the agent-event stream either
  for (const e of agentEvents) {
    expect(e.type).not.toBe('attachment_resized' as never);
  }
}
