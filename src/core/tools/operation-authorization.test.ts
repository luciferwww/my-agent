import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  captureToolAuthorizationRequest,
  ToolAuthorizationError,
} from './operation-authorization.js';

describe('operation authorization requests', () => {
  it('captures one immutable whole-operation snapshot without changing the caller input', () => {
    const source = {
      operations: [
        { action: 'exec', command: 'git --version', cwd: resolve('.'), env: {}, mode: 'foreground', timeoutMs: 1000 },
        { action: 'read', targets: [
          { path: resolve('source.txt'), type: 'file' },
          { path: resolve('.'), type: 'directory', access: 'contents', recursive: true },
        ] },
        { action: 'write', files: [
          { operation: 'create', path: resolve('created.txt') },
          { operation: 'edit', path: resolve('source.txt'), moveTo: resolve('moved.txt'), diff: '' },
          { operation: 'delete', path: resolve('deleted.txt') },
        ] },
        { action: 'webfetch', url: 'https://example.test/api', redirectedFrom: 'https://example.test/' },
        { action: 'tool_call', input: { nested: { value: 'original' } } },
      ],
    };

    const request = captureToolAuthorizationRequest(source, 'request-1');
    expect(request).toEqual(source);
    expect(Object.isFrozen(request.operations)).toBe(true);
    const last = source.operations.at(-1)!;
    last.input!.nested.value = 'changed';
    expect(request.operations.at(-1)).toEqual({
      action: 'tool_call', input: { nested: { value: 'original' } },
    });
  });

  it.each([
    { operations: [] },
    { operations: [{ action: 'read', targets: [] }] },
    { operations: [{ action: 'read', targets: [{ path: 'relative.txt', type: 'file' }] }] },
    { operations: [{ action: 'write', files: [{ operation: 'create', path: resolve('a'), moveTo: resolve('b') }] }] },
    { operations: [{ action: 'webfetch', url: 'file:///private.txt' }] },
    { operations: [{ action: 'write', files: [{ operation: 'edit', path: resolve('a'), movePath: resolve('b') }] }] },
    { operations: [{ action: 'exec', command: 'run', cwd: resolve('.'), env: {}, mode: 'foreground', timeoutMs: '1' }] },
    { operations: [{ action: 'tool_call', input: { hidden: new Map([['target', 'secret']]) } }] },
  ])('rejects invalid facts without coercion or dropping fields: %j', (input) => {
    try {
      captureToolAuthorizationRequest(input, 'invalid-id');
      expect.fail('Expected authorization validation to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolAuthorizationError);
      expect(error).toMatchObject({ requestId: 'invalid-id', code: 'invalid_request' });
    }
  });
});
