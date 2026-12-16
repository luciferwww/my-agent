import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError } from '../../../../core/tools/operation-authorization.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';
import { buildPathMatcher, listDirectoryFiles } from '../common/directory-walk.js';

function parseMaxResults(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new Error('"maxResults" must be a positive integer');
  }

  return value;
}

function formatResults(query: string, matches: string[]): string {
  if (matches.length === 0) {
    return `query: ${query}\nmatches:\n[no matches]`;
  }

  return [`query: ${query}`, 'matches:', ...matches].join('\n');
}

export function createFileSearchTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'file_search',
    description: 'Search for files below a selected directory by filename or glob-like path pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Substring or glob-like pattern to match file paths.',
        },
        path: {
          type: 'string',
          description: 'Directory to search. Defaults to Agent Home; relative paths resolve from Agent Home.',
        },
        maxResults: {
          type: 'number',
          description: 'Maximum number of matches to return.',
        },
      },
      required: ['query'],
    },
    execute: async (params, context) => {
      try {
        const access = await resolveAccess?.(context);
        const policy = access === undefined ? basePolicy : access.policy;
        const bridge = access === undefined ? baseBridge : access.bridge;
        if (typeof params.query !== 'string' || !params.query.trim()) {
          return {
            content: 'Invalid input for tool "file_search": "query" must be a non-empty string',
            outcome: 'failed',
          };
        }

        const root = resolveEnvironmentPath(params.path ?? '.', agentHome);
        await policy?.assert(root.resolvedPath, 'read');
        const matcher = buildPathMatcher(params.query);
        const maxResults = parseMaxResults(params.maxResults);
        await context.authorize({
          operations: [{
            action: 'read',
            targets: [{ path: root.resolvedPath, type: 'directory', access: 'entries', recursive: true }],
          }],
        });
        context.signal.throwIfAborted();
        await policy?.assert(root.resolvedPath, 'read');
        const files = await listDirectoryFiles(
          root.resolvedPath,
          bridge ? bridge.canRead : policy?.canRead,
          context.signal,
          bridge,
        );
        const matches = files
          .map((entry) => entry.relativePath)
          .filter((candidate) => matcher(candidate))
          .slice(0, maxResults);

        return {
          outcome: 'success',
          content: formatResults(params.query, matches),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "file_search": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
