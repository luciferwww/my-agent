import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';

function formatDirectoryListing(displayPath: string, entries: Array<{ name: string; type: 'file' | 'dir' }>) {
  if (entries.length === 0) {
    return `path: ${displayPath}\nentries:\n[empty]`;
  }

  return [
    `path: ${displayPath}`,
    'entries:',
    ...entries.map((entry) => (entry.type === 'dir' ? `${entry.name}/` : entry.name)),
  ].join('\n');
}

export function createListDirTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'list_dir',
    description: 'List the direct children of a selected directory.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Agent Home-relative or absolute directory path.',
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
        const isDirectory = bridge
          ? (await bridge.stat(target.resolvedPath))?.type === 'directory'
          : (await stat(target.resolvedPath)).isDirectory();
        if (!isDirectory) {
          return {
            content: `Invalid input for tool "list_dir": path is not a directory: ${target.displayPath}`,
            outcome: 'failed',
          };
        }

        await context.authorize({
          operations: [{
            action: 'read',
            targets: [{ path: target.resolvedPath, type: 'directory', access: 'entries', recursive: false }],
          }],
        });
        context.signal.throwIfAborted();
        await policy?.assert(target.resolvedPath, 'read');
        context.signal.throwIfAborted();
        const entries = bridge
          ? await bridge.readDirectory(target.resolvedPath)
          : (await readdir(target.resolvedPath, { withFileTypes: true })).map(entry => ({
            name: entry.name,
            type: entry.isDirectory() ? 'directory' as const : 'file' as const,
          }));
        const visible = [];
        for (const entry of entries) {
          context.signal.throwIfAborted();
          const allowed = bridge
            ? await bridge.canRead(join(target.resolvedPath, entry.name))
            : !policy || await policy.canRead(join(target.resolvedPath, entry.name));
          if (allowed) visible.push(entry);
        }
        const normalizedEntries = visible
          .map((entry) => ({
            name: entry.name,
            type: entry.type === 'directory' ? ('dir' as const) : ('file' as const),
          }))
          .sort((left, right) => left.name.localeCompare(right.name));

        return {
          outcome: 'success',
          content: formatDirectoryListing(target.displayPath, normalizedEntries),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "list_dir": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
