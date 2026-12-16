import { readFile, stat } from 'node:fs/promises';

import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';

const DEFAULT_MAX_LINES = 200;

function normalizePositiveInteger(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new Error(`"${fieldName}" must be a positive integer`);
  }

  return value;
}

function splitLines(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function formatReadResult(params: {
  displayPath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  selectedLines: string[];
  truncated: boolean;
}): string {
  const header = [
    `path: ${params.displayPath}`,
    `lines: ${params.startLine}-${params.endLine} of ${params.totalLines}`,
    ...(params.truncated ? ['truncated: true'] : []),
  ];

  return `${header.join('\n')}\n\n${params.selectedLines.join('\n')}`.trimEnd();
}

export function createReadFileTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'read_file',
    description: 'Read file contents, optionally limited to a 1-based line range.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Agent Home-relative or absolute file path.',
        },
        startLine: {
          type: 'number',
          description: '1-based start line.',
        },
        endLine: {
          type: 'number',
          description: '1-based end line, inclusive.',
        },
      },
      required: ['path'],
    },
    execute: async (params, context) => {
      try {
        const access = await resolveAccess?.(context);
        const policy = access === undefined ? basePolicy : access.policy;
        const bridge = access === undefined ? baseBridge : access.bridge;
        const target = resolveEnvironmentPath(params.path, agentHome);
        await policy?.assert(target.resolvedPath, 'read');
        const startLine = normalizePositiveInteger(params.startLine, 'startLine');
        const endLine = normalizePositiveInteger(params.endLine, 'endLine');

        if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
          return {
            content: 'Invalid input for tool "read_file": "startLine" must be less than or equal to "endLine"',
            outcome: 'failed',
          };
        }

        const isFile = bridge
          ? (await bridge.stat(target.resolvedPath))?.type === 'file'
          : (await stat(target.resolvedPath)).isFile();
        if (!isFile) {
          return {
            content: `Invalid input for tool "read_file": path is not a file: ${target.displayPath}`,
            outcome: 'failed',
          };
        }

        await context.authorize({
          operations: [{ action: 'read', targets: [{ path: target.resolvedPath, type: 'file' }] }],
        });
        context.signal.throwIfAborted();
        await policy?.assert(target.resolvedPath, 'read');
        const raw = bridge
          ? (await bridge.readFile(target.resolvedPath)).toString('utf8')
          : await readFile(target.resolvedPath, { encoding: 'utf8', signal: context.signal });
        const lines = splitLines(raw);
        const totalLines = lines.length;

        if (totalLines === 0) {
          return {
            outcome: 'success',
            content: `path: ${target.displayPath}\nlines: 0\n\n[empty file]`,
          };
        }

        const effectiveStart = startLine ?? 1;
        const requestedEnd = endLine ?? (startLine ? totalLines : DEFAULT_MAX_LINES);
        const effectiveEnd = Math.min(requestedEnd, totalLines);

        if (effectiveStart > totalLines) {
          return {
            content: `Invalid input for tool "read_file": startLine ${effectiveStart} exceeds file length ${totalLines}`,
            outcome: 'failed',
          };
        }

        const selectedLines = lines.slice(effectiveStart - 1, effectiveEnd);
        return {
          outcome: 'success',
          content: formatReadResult({
            displayPath: target.displayPath,
            startLine: effectiveStart,
            endLine: effectiveEnd,
            totalLines,
            selectedLines,
            truncated: startLine === undefined && endLine === undefined && totalLines > DEFAULT_MAX_LINES,
          }),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "read_file": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
