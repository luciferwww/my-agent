import { isAbsolute } from 'node:path';
import { Ajv } from 'ajv/dist/ajv.js';
import { assertJsonValue, deepFreeze } from './portable-schema.js';

export type ExecAuthorizationOperation = {
  readonly action: 'exec';
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
} & (
  | { readonly mode: 'foreground'; readonly timeoutMs: number }
  | { readonly mode: 'background'; readonly timeoutMs?: number }
  | { readonly mode: 'yield'; readonly yieldMs: number; readonly timeoutMs?: number }
);

export type ReadTarget =
  | { readonly path: string; readonly type: 'file' }
  | {
      readonly path: string;
      readonly type: 'directory';
      readonly access: 'entries' | 'contents';
      readonly recursive: boolean;
    };

export interface ReadAuthorizationOperation {
  readonly action: 'read';
  readonly targets: readonly ReadTarget[];
}

export type FileWriteChange =
  | {
      readonly operation: 'create' | 'delete';
      readonly path: string;
      readonly diff?: string;
    }
  | {
      readonly operation: 'edit';
      readonly path: string;
      readonly moveTo?: string;
      readonly diff?: string;
    };

export interface WriteAuthorizationOperation {
  readonly action: 'write';
  readonly files: readonly FileWriteChange[];
}

export interface WebFetchAuthorizationOperation {
  readonly action: 'webfetch';
  readonly url: string;
  readonly redirectedFrom?: string;
}

export interface ToolCallAuthorizationOperation {
  readonly action: 'tool_call';
  readonly input: Readonly<Record<string, unknown>>;
}

export type ToolAuthorizationOperation =
  | ExecAuthorizationOperation
  | ReadAuthorizationOperation
  | WriteAuthorizationOperation
  | WebFetchAuthorizationOperation
  | ToolCallAuthorizationOperation;

export interface ToolAuthorizationRequest {
  readonly operations: readonly ToolAuthorizationOperation[];
}

export type ToolAuthorizationErrorCode =
  | 'policy_denied'
  | 'user_denied'
  | 'approval_unavailable'
  | 'invalid_request'
  | 'execution_timeout'
  | 'aborted'
  | 'failed';

export type AuthorizationSource =
  | 'user'
  | 'session_allow_all'
  | 'smart_rule'
  | 'smart_reviewer';

export type AuthorizationResult =
  | {
      readonly code: 'approved';
      readonly source: AuthorizationSource;
      readonly message?: string;
    }
  | {
      readonly code: ToolAuthorizationErrorCode;
      readonly message: string;
    };

export class ToolAuthorizationError extends Error {
  constructor(
    readonly requestId: string,
    readonly code: ToolAuthorizationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ToolAuthorizationError';
  }
}

export function authorizationCancellationResult(signal: AbortSignal): Exclude<
  AuthorizationResult, { readonly code: 'approved' }
> {
  const timeout = signal.reason === 'idle_timeout' || signal.reason === 'total_timeout';
  return {
    code: timeout ? 'execution_timeout' : 'aborted',
    message: timeout ? `Tool execution ${signal.reason}.` : 'Tool execution was cancelled or ended.',
  };
}

const text = { type: 'string' };
const path = { type: 'string', minLength: 1 };
const duration = { type: 'number', minimum: 0 };
const exec = {
  action: { const: 'exec' },
  command: { type: 'string', minLength: 1 },
  cwd: path,
  env: { type: 'object', additionalProperties: text },
};

function objectSchema(
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const TOOL_AUTHORIZATION_REQUEST_SCHEMA = deepFreeze(objectSchema({
  operations: {
    type: 'array',
    minItems: 1,
    items: {
      oneOf: [
        objectSchema({ ...exec, mode: { const: 'foreground' }, timeoutMs: duration }),
        objectSchema(
          { ...exec, mode: { const: 'background' }, timeoutMs: duration },
          [...Object.keys(exec), 'mode'],
        ),
        objectSchema(
          { ...exec, mode: { const: 'yield' }, yieldMs: duration, timeoutMs: duration },
          [...Object.keys(exec), 'mode', 'yieldMs'],
        ),
        objectSchema({
          action: { const: 'read' },
          targets: {
            type: 'array',
            minItems: 1,
            items: {
              oneOf: [
                objectSchema({ path, type: { const: 'file' } }),
                objectSchema({
                  path,
                  type: { const: 'directory' },
                  access: { enum: ['entries', 'contents'] },
                  recursive: { type: 'boolean' },
                }),
              ],
            },
          },
        }),
        objectSchema({
          action: { const: 'write' },
          files: {
            type: 'array',
            minItems: 1,
            items: {
              oneOf: [
                objectSchema(
                  { operation: { enum: ['create', 'delete'] }, path, diff: text },
                  ['operation', 'path'],
                ),
                objectSchema(
                  { operation: { const: 'edit' }, path, moveTo: path, diff: text },
                  ['operation', 'path'],
                ),
              ],
            },
          },
        }),
        objectSchema(
          { action: { const: 'webfetch' }, url: path, redirectedFrom: path },
          ['action', 'url'],
        ),
        objectSchema({
          action: { const: 'tool_call' },
          input: { type: 'object', additionalProperties: true },
        }),
      ],
    },
  },
}));

const validate = new Ajv({
  allErrors: true,
  coerceTypes: false,
  removeAdditional: false,
  strict: true,
  useDefaults: false,
}).compile<ToolAuthorizationRequest>(TOOL_AUTHORIZATION_REQUEST_SCHEMA);

export function captureToolAuthorizationRequest(
  value: unknown,
  requestId: string,
): ToolAuthorizationRequest {
  try {
    const snapshot: unknown = structuredClone(value);
    assertJsonValue(snapshot, '$');
    if (!validate(snapshot)) {
      throw new Error(validate.errors?.map(error => (
        `${error.instancePath || '/'} ${error.message}`
      )).join('; ') || 'Invalid authorization request.');
    }
    for (const operation of snapshot.operations) {
      const paths = operation.action === 'exec' ? [operation.cwd]
        : operation.action === 'read' ? operation.targets.map(target => target.path)
          : operation.action === 'write' ? operation.files.flatMap(file => (
            file.operation === 'edit' && file.moveTo
              ? [file.path, file.moveTo] : [file.path]
          )) : [];
      if (paths.some(target => !isAbsolute(target))) {
        throw new Error('Authorization paths must be absolute.');
      }
      if (operation.action === 'webfetch') {
        for (const target of [operation.url, operation.redirectedFrom]) {
          if (target !== undefined && !['http:', 'https:'].includes(new URL(target).protocol)) {
            throw new Error('Web fetch authorization requires an HTTP(S) URL.');
          }
        }
      }
    }
    return deepFreeze(snapshot);
  } catch (cause) {
    throw new ToolAuthorizationError(
      requestId,
      'invalid_request',
      cause instanceof Error ? cause.message : 'Invalid authorization request.',
      { cause },
    );
  }
}
