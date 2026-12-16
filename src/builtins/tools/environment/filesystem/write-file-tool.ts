import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';
import { formatFileWriteDiff } from './apply-patch-update.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';

function formatWriteResult(params: { path: string; created: boolean; bytesWritten: number }): string {
  return [
    `path: ${params.path}`,
    `created: ${params.created}`,
    `bytesWritten: ${params.bytesWritten}`,
  ].join('\n');
}

export function createWriteFileTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'write_file',
    description:
      'Create a new file or intentionally replace an existing file in full. '
      + 'For localized changes to an existing file, prefer edit_file for one exact replacement '
      + 'or apply_patch for multiple edits so unrelated content is preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Agent Home-relative or absolute file path.',
        },
        content: {
          type: 'string',
          description: 'Complete replacement content. Existing content is discarded in full.',
        },
      },
      required: ['path', 'content'],
    },
    execute: async (params, context) => {
      try {
        const access = await resolveAccess?.(context);
        const policy = access === undefined ? basePolicy : access.policy;
        const bridge = access === undefined ? baseBridge : access.bridge;
        if (typeof params.content !== 'string') {
          return {
            content: 'Invalid input for tool "write_file": "content" must be a string',
            outcome: 'failed',
          };
        }

        const target = resolveEnvironmentPath(params.path, agentHome);
        await policy?.assertWrite(target.resolvedPath);
        let created = false;
        let before = '';

        try {
          before = bridge
            ? (await bridge.readFile(target.resolvedPath)).toString('utf8')
            : await readFile(target.resolvedPath, { encoding: 'utf8', signal: context.signal });
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          created = true;
        }

        await context.authorize({
          operations: [{
            action: 'write',
            files: [{
              operation: created ? 'create' : 'edit',
              path: target.resolvedPath,
              diff: formatFileWriteDiff(target.resolvedPath, before, params.content),
            }],
          }],
        });
        context.signal.throwIfAborted();
        await policy?.assertWrite(target.resolvedPath);
        context.signal.throwIfAborted();
        if (bridge) {
          await bridge.mkdir(dirname(target.resolvedPath));
          await bridge.writeFile(target.resolvedPath, params.content);
        } else {
          await mkdir(dirname(target.resolvedPath), { recursive: true });
          context.signal.throwIfAborted();
          await policy?.assert(target.resolvedPath, 'write');
          await writeFile(target.resolvedPath, params.content, { encoding: 'utf8', signal: context.signal });
        }

        return {
          outcome: 'success',
          content: formatWriteResult({
            path: target.displayPath,
            created,
            bytesWritten: Buffer.byteLength(params.content, 'utf8'),
          }),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "write_file": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
