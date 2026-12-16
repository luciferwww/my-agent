import { readFile, writeFile } from 'node:fs/promises';

import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';
import { formatFileWriteDiff } from './apply-patch-update.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }

  let count = 0;
  let offset = 0;
  while (true) {
    const index = haystack.indexOf(needle, offset);
    if (index === -1) {
      return count;
    }
    count += 1;
    offset = index + needle.length;
  }
}

function formatEditResult(path: string, replacements: number): string {
  return [`path: ${path}`, `replacements: ${replacements}`].join('\n');
}

export function createEditFileTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'edit_file',
    description:
      'Preferred for one localized change to an existing file: replace one exact, uniquely matching text occurrence '
      + 'while preserving all other content. Use apply_patch when several regions must change.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Agent Home-relative or absolute file path.',
        },
        oldText: {
          type: 'string',
          description: 'Exact existing text to replace. It must appear exactly once in the file.',
        },
        newText: {
          type: 'string',
          description: 'Replacement text.',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
    execute: async (params, context) => {
      try {
        const access = await resolveAccess?.(context);
        const policy = access === undefined ? basePolicy : access.policy;
        const bridge = access === undefined ? baseBridge : access.bridge;
        if (typeof params.oldText !== 'string' || params.oldText.length === 0) {
          return {
            content: 'Invalid input for tool "edit_file": "oldText" must be a non-empty string',
            outcome: 'failed',
          };
        }

        if (typeof params.newText !== 'string') {
          return {
            content: 'Invalid input for tool "edit_file": "newText" must be a string',
            outcome: 'failed',
          };
        }

        const target = resolveEnvironmentPath(params.path, agentHome);
        await policy?.assert(target.resolvedPath, 'write');
        const original = bridge
          ? (await bridge.readFile(target.resolvedPath)).toString('utf8')
          : await readFile(target.resolvedPath, { encoding: 'utf8', signal: context.signal });
        const occurrences = countOccurrences(original, params.oldText);

        if (occurrences === 0) {
          return {
            content: `Error executing tool "edit_file": oldText not found in ${target.displayPath}`,
            outcome: 'failed',
          };
        }

        if (occurrences > 1) {
          return {
            content: `Error executing tool "edit_file": oldText matched ${occurrences} times in ${target.displayPath}`,
            outcome: 'failed',
          };
        }

        const updated = original.replace(params.oldText, params.newText);
        await context.authorize({
          operations: [{
            action: 'write',
            files: [{ operation: 'edit', path: target.resolvedPath, diff: formatFileWriteDiff(target.resolvedPath, original, updated) }],
          }],
        });
        context.signal.throwIfAborted();
        await policy?.assert(target.resolvedPath, 'write');
        if (bridge) {
          await bridge.writeFile(target.resolvedPath, updated);
        } else {
          await writeFile(target.resolvedPath, updated, { encoding: 'utf8', signal: context.signal });
        }

        return {
          outcome: 'success',
          content: formatEditResult(target.displayPath, 1),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "edit_file": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
