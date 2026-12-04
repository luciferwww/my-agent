import { createServer } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { webFetchTool } from './web-fetch-tool.js';
import { TEST_TOOL_CONTEXT } from '../../../../core/tools/test-utils.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';

let server: ReturnType<typeof createServer>;
let baseUrl = '';

beforeEach(async () => {
  server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/text' });
      res.end();
      return;
    }
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Hello</h1><p>World</p></body></html>');
      return;
    }

    if (req.url === '/text') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('plain text body');
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('missing');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve test server address');
  }

  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('webFetchTool', () => {
  it('extracts readable content from html', async () => {
    const result = await webFetchTool.execute({ url: `${baseUrl}/html`, extractMode: 'text' }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('Hello');
    expect(result.content).toContain('World');
  });

  it('returns text responses as-is', async () => {
    const result = await webFetchTool.execute({ url: `${baseUrl}/text` }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('plain text body');
  });

  it('rejects unsupported protocols', async () => {
    const result = await webFetchTool.execute({ url: 'file:///tmp/example.txt' }, TEST_TOOL_CONTEXT);
    expect(result.outcome).toBe('failed');
    expect(result.content).toContain('only http and https');
  });

  it('performs no GET when the initial operation is denied', async () => {
    const received = vi.fn();
    server.on('request', received);
    const authorize = vi.fn(async () => {
      throw new ToolAuthorizationError('initial', 'user_denied', 'User denied.');
    });
    await expect(webFetchTool.execute({ url: `${baseUrl}/text` }, {
      ...TEST_TOOL_CONTEXT, authorize,
    })).rejects.toMatchObject({ code: 'user_denied' });
    expect(received).not.toHaveBeenCalled();
  });

  it('authorizes a redirect target before following it', async () => {
    const received: string[] = [];
    server.on('request', request => {
      received.push(request.url ?? '');
    });
    const authorize = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ToolAuthorizationError('redirect', 'user_denied', 'User denied.'));
    await expect(webFetchTool.execute({ url: `${baseUrl}/redirect` }, {
      ...TEST_TOOL_CONTEXT, authorize,
    })).rejects.toMatchObject({ code: 'user_denied' });
    expect(authorize.mock.calls.map(([request]) => request)).toEqual([
      { operations: [{ action: 'webfetch', url: `${baseUrl}/redirect` }] },
      { operations: [{ action: 'webfetch', url: `${baseUrl}/text`, redirectedFrom: `${baseUrl}/redirect` }] },
    ]);
    expect(received).toEqual(['/redirect']);
  });
});