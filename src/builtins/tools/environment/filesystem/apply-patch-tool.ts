import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { Tool } from '../../../../core/tools/types.js';
import { ToolAuthorizationError, type FileWriteChange } from '../../../../core/tools/operation-authorization.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import type { FilesystemPolicy } from '../common/filesystem-policy.js';
import { pathIdentity } from '../common/filesystem-policy.js';
import type { ResolveFileAccess, SandboxFsBridge } from '../common/sandbox-fs-bridge.js';
import { applyUpdateHunk, formatFileWriteDiff, type UpdateFileChunk } from './apply-patch-update.js';

const BEGIN_PATCH_MARKER = '*** Begin Patch';
const END_PATCH_MARKER = '*** End Patch';
const ADD_FILE_MARKER = '*** Add File: ';
const DELETE_FILE_MARKER = '*** Delete File: ';
const UPDATE_FILE_MARKER = '*** Update File: ';
const MOVE_TO_MARKER = '*** Move to: ';
const EOF_MARKER = '*** End of File';
const CHANGE_CONTEXT_MARKER = '@@ ';
const EMPTY_CHANGE_CONTEXT_MARKER = '@@';

type AddFileHunk = {
  kind: 'add';
  path: string;
  contents: string;
};

type DeleteFileHunk = {
  kind: 'delete';
  path: string;
};

type UpdateFileHunk = {
  kind: 'update';
  path: string;
  moveTo?: string;
  chunks: UpdateFileChunk[];
};

type Hunk = AddFileHunk | DeleteFileHunk | UpdateFileHunk;

type ApplyPatchSummary = {
  added: string[];
  modified: string[];
  deleted: string[];
};

function parsePatchText(input: string): Hunk[] {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Invalid patch: input is empty.');
  }

  const lines = trimmed.split(/\r?\n/);
  if (lines[0]?.trim() !== BEGIN_PATCH_MARKER) {
    throw new Error(`The first line of the patch must be '${BEGIN_PATCH_MARKER}'`);
  }
  if (lines[lines.length - 1]?.trim() !== END_PATCH_MARKER) {
    throw new Error(`The last line of the patch must be '${END_PATCH_MARKER}'`);
  }

  const hunks: Hunk[] = [];
  let index = 1;

  while (index < lines.length - 1) {
    const current = lines[index]!;
    if (!current.trim()) {
      index += 1;
      continue;
    }

    if (current.startsWith(ADD_FILE_MARKER)) {
      const targetPath = current.slice(ADD_FILE_MARKER.length);
      index += 1;
      const contents: string[] = [];
      while (index < lines.length - 1) {
        const line = lines[index]!;
        if (line.startsWith('*** ')) {
          break;
        }
        if (!line.startsWith('+')) {
          throw new Error(`Invalid add hunk line: '${line}'. Added file contents must start with '+'`);
        }
        contents.push(line.slice(1));
        index += 1;
      }
      hunks.push({ kind: 'add', path: targetPath, contents: `${contents.join('\n')}${contents.length ? '\n' : ''}` });
      continue;
    }

    if (current.startsWith(DELETE_FILE_MARKER)) {
      hunks.push({ kind: 'delete', path: current.slice(DELETE_FILE_MARKER.length) });
      index += 1;
      continue;
    }

    if (current.startsWith(UPDATE_FILE_MARKER)) {
      const targetPath = current.slice(UPDATE_FILE_MARKER.length);
      index += 1;
      let moveTo: string | undefined;
      if (index < lines.length - 1 && lines[index]!.startsWith(MOVE_TO_MARKER)) {
        moveTo = lines[index]!.slice(MOVE_TO_MARKER.length);
        index += 1;
      }

      const chunks: UpdateFileChunk[] = [];
      while (index < lines.length - 1) {
        const line = lines[index]!;
        if (!line.trim()) {
          index += 1;
          continue;
        }
        if (line.startsWith('*** ')) {
          break;
        }
        const parsed = parseUpdateChunk(lines, index);
        chunks.push(parsed.chunk);
        index += parsed.consumed;
      }

      if (chunks.length === 0) {
        throw new Error(`Update hunk for '${targetPath}' does not contain any chunks.`);
      }

      hunks.push({ kind: 'update', path: targetPath, moveTo, chunks });
      continue;
    }

    throw new Error(`Invalid patch hunk header: '${current}'`);
  }

  return hunks;
}

function parseUpdateChunk(lines: string[], startIndex: number): { chunk: UpdateFileChunk; consumed: number } {
  let index = startIndex;
  let changeContext: string | undefined;

  if (lines[index] === EMPTY_CHANGE_CONTEXT_MARKER) {
    index += 1;
  } else if (lines[index]?.startsWith(CHANGE_CONTEXT_MARKER)) {
    changeContext = lines[index]!.slice(CHANGE_CONTEXT_MARKER.length);
    index += 1;
  }

  const chunk: UpdateFileChunk = {
    changeContext,
    oldLines: [],
    newLines: [],
    isEndOfFile: false,
  };

  while (index < lines.length) {
    const line = lines[index]!;
    if (line === EOF_MARKER) {
      chunk.isEndOfFile = true;
      index += 1;
      break;
    }
    if (line.startsWith('*** ') || line === END_PATCH_MARKER) {
      break;
    }
    if (line === EMPTY_CHANGE_CONTEXT_MARKER || line.startsWith(CHANGE_CONTEXT_MARKER)) {
      break;
    }

    const marker = line[0];
    if (!marker) {
      chunk.oldLines.push('');
      chunk.newLines.push('');
      index += 1;
      continue;
    }

    if (marker === ' ') {
      const content = line.slice(1);
      chunk.oldLines.push(content);
      chunk.newLines.push(content);
      index += 1;
      continue;
    }
    if (marker === '+') {
      chunk.newLines.push(line.slice(1));
      index += 1;
      continue;
    }
    if (marker === '-') {
      chunk.oldLines.push(line.slice(1));
      index += 1;
      continue;
    }

    throw new Error(`Unexpected line found in update hunk: '${line}'`);
  }

  if (chunk.oldLines.length === 0 && chunk.newLines.length === 0) {
    throw new Error('Update hunk does not contain any lines.');
  }

  return {
    chunk,
    consumed: index - startIndex,
  };
}

function recordSummary(summary: ApplyPatchSummary, bucket: keyof ApplyPatchSummary, value: string): void {
  if (!summary[bucket].includes(value)) {
    summary[bucket].push(value);
  }
}

function formatSummary(summary: ApplyPatchSummary): string {
  const lines = ['Success. Updated the following files:'];
  for (const file of summary.added) {
    lines.push(`A ${file}`);
  }
  for (const file of summary.modified) {
    lines.push(`M ${file}`);
  }
  for (const file of summary.deleted) {
    lines.push(`D ${file}`);
  }
  return lines.join('\n');
}

async function ensureParentDir(filePath: string, bridge?: SandboxFsBridge): Promise<void> {
  const parentDir = dirname(filePath);
  if (bridge) {
    await bridge.mkdir(parentDir);
    return;
  }
  await mkdir(parentDir, { recursive: true });
}

export function createApplyPatchTool(
  agentHome: string, basePolicy?: FilesystemPolicy, baseBridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name: 'apply_patch',
    description:
      'Preferred for localized changes across one or more existing files while preserving untouched content. '
      + 'Also supports adding, deleting, and moving files. Use write_file only for new files or intentional full replacement.',
    inputSchema: {
      type: 'object',
      properties: {
        input: {
          type: 'string',
          description:
            'Full patch text. Wrap hunks in *** Begin Patch and *** End Patch. '
            + 'Use *** Update File: <path> followed by @@ chunks whose lines begin with space (context), - (remove), '
            + 'or + (add). Also supports *** Add File:, *** Delete File:, and *** Move to: markers.',
        },
      },
      required: ['input'],
    },
    execute: async (params, context) => {
      try {
        const input = typeof params.input === 'string' ? params.input : '';
        if (!input.trim()) {
          return {
            content: 'Invalid input for tool "apply_patch": "input" must be a non-empty string',
            outcome: 'failed',
          };
        }

        const hunks = parsePatchText(input);
        if (hunks.length === 0) {
          return {
            content: 'Error executing tool "apply_patch": No files were modified.',
            outcome: 'failed',
          };
        }

        const access = await resolveAccess?.(context);
        const policy = access === undefined ? basePolicy : access.policy;
        const bridge = access === undefined ? baseBridge : access.bridge;
        if (policy) {
          const removedPaths = new Set<string>();
          const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
          const preflightTarget = (path: string) => removedPaths.has(pathKey(path)) ? 'entry' as const : 'follow' as const;
          for (const hunk of hunks) {
            const path = resolveEnvironmentPath(hunk.path, agentHome).resolvedPath;
            // After an earlier deletion, a later add replaces the entry, not its old link target.
            if (hunk.kind === 'add') {
              const target = preflightTarget(path);
              await policy.assertWrite(path, target);
              await bridge?.resolve(path, 'write', target);
            } else if (hunk.kind === 'delete') {
              await policy.assert(path, 'write', 'entry');
              await bridge?.resolve(path, 'write', 'entry');
              removedPaths.add(pathKey(path));
            } else {
              const target = preflightTarget(path);
              await policy.assert(path, hunk.moveTo ? 'read' : 'write', target);
              if (hunk.moveTo) {
                await bridge?.resolve(path, 'read');
                await bridge?.resolve(path, 'write', 'entry');
                const destination = resolveEnvironmentPath(hunk.moveTo, agentHome).resolvedPath;
                await policy.assertWrite(destination, preflightTarget(destination));
                if (bridge) {
                  const source = await bridge.resolve(path, 'write', 'entry');
                  const moveTarget = await bridge.resolve(destination, 'write');
                  if (pathIdentity(source.grant.root) !== pathIdentity(moveTarget.grant.root)) {
                    throw new Error(`Sandbox filesystem policy rejects move across grant roots: ${path}`);
                  }
                }
                await policy.assert(path, 'write', 'entry');
                removedPaths.add(pathKey(path));
              } else {
                await bridge?.resolve(path, 'read', target);
              }
            }
          }
        }
        const summary: ApplyPatchSummary = { added: [], modified: [], deleted: [] };
        const plans: Array<{ change: FileWriteChange; commit: () => Promise<void> }> = [];
        const projected = new Map<string, string | null>();
        const replacedEntries = new Set<string>();
        const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
        const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
        const entryKey = async (path: string): Promise<string> => {
          try { return pathKey(join(await realpath(dirname(path)), basename(path))); }
          catch (error) { if (!missing(error)) throw error; return pathKey(path); }
        };
        const contentKey = async (path: string): Promise<string> => {
          if (replacedEntries.has(pathKey(path))) return entryKey(path);
          try { return pathKey(await realpath(path)); }
          catch (error) { if (!missing(error)) throw error; return entryKey(path); }
        };
        const removeProjectedEntry = async (path: string) => {
          let link = false;
          if (!replacedEntries.has(pathKey(path))) {
            try { link = (await lstat(path)).isSymbolicLink(); }
            catch (error) { if (!missing(error)) throw error; }
          }
          if (!link) projected.set(await contentKey(path), null);
          replacedEntries.add(pathKey(path));
          projected.set(await entryKey(path), null);
        };

        for (const hunk of hunks) {
          context.signal.throwIfAborted();
          const target = resolveEnvironmentPath(hunk.path, agentHome);
          const path = target.resolvedPath;
          const policyTarget = replacedEntries.has(pathKey(path)) ? 'entry' : 'follow';
          if (hunk.kind === 'delete') {
            await policy?.assert(path, 'write', 'entry');
            await removeProjectedEntry(path);
            plans.push({
              change: { operation: 'delete', path },
              commit: async () => {
                await policy?.assert(path, 'write', 'entry');
                context.signal.throwIfAborted();
                if (bridge) await bridge.remove(path, { recursive: false });
                else await rm(path);
                recordSummary(summary, 'deleted', target.displayPath);
              },
            });
            continue;
          }
          if (hunk.kind === 'add') {
            await policy?.assertWrite(path, policyTarget);
            const key = await contentKey(path);
            let exists = projected.has(key) && projected.get(key) !== null;
            if (!projected.has(key)) {
              try {
                const current = bridge ? await bridge.stat(path) : await stat(path);
                exists = current !== null;
              }
              catch (error) { if (!missing(error)) throw error; }
            }
            if (!exists) replacedEntries.add(pathKey(path));
            projected.set(await contentKey(path), hunk.contents);
            plans.push({
              change: {
                operation: exists ? 'edit' : 'create', path,
                ...(!exists ? { diff: formatFileWriteDiff(path, '', hunk.contents) } : {}),
              },
              commit: async () => {
                await policy?.assertWrite(path);
                context.signal.throwIfAborted();
                await ensureParentDir(path, bridge);
                await policy?.assert(path, 'write');
                if (bridge) await bridge.writeFile(path, hunk.contents);
                else await writeFile(path, hunk.contents, { encoding: 'utf8', signal: context.signal });
                recordSummary(summary, 'added', target.displayPath);
              },
            });
            continue;
          }

          await policy?.assert(path, hunk.moveTo ? 'read' : 'write', policyTarget);
          const key = await contentKey(path);
          let before = projected.get(key);
          if (before === null) throw new Error(`File was removed by an earlier patch hunk: ${path}`);
          const original = before ?? (bridge
            ? (await bridge.readFile(path)).toString('utf8')
            : await readFile(path, { encoding: 'utf8', signal: context.signal }));
          const updatedContent = await applyUpdateHunk(path, hunk.chunks, { readFile: async () => original });
          const destination = hunk.moveTo ? resolveEnvironmentPath(hunk.moveTo, agentHome) : target;
          if (hunk.moveTo) {
            await policy?.assertWrite(destination.resolvedPath,
              replacedEntries.has(pathKey(destination.resolvedPath)) ? 'entry' : 'follow');
            projected.set(await contentKey(destination.resolvedPath), updatedContent);
            await removeProjectedEntry(path);
          } else {
            projected.set(key, updatedContent);
          }
          plans.push({
            change: {
              operation: 'edit', path,
              ...(hunk.moveTo ? { moveTo: destination.resolvedPath }
                : { diff: formatFileWriteDiff(path, original, updatedContent) }),
            },
            commit: async () => {
              if (hunk.moveTo) {
                await policy?.assertWrite(destination.resolvedPath);
                await policy?.assert(path, 'write', 'entry');
                context.signal.throwIfAborted();
                await ensureParentDir(destination.resolvedPath, bridge);
              }
              await policy?.assert(destination.resolvedPath, 'write');
              if (bridge) await bridge.writeFile(destination.resolvedPath, updatedContent);
              else await writeFile(destination.resolvedPath, updatedContent, { encoding: 'utf8', signal: context.signal });
              if (hunk.moveTo) {
                await policy?.assert(path, 'write', 'entry');
                context.signal.throwIfAborted();
                if (bridge) await bridge.remove(path, { recursive: false });
                else await rm(path);
              }
              recordSummary(summary, 'modified', destination.displayPath);
            },
          });
        }

        await context.authorize({ operations: [{ action: 'write', files: plans.map(plan => plan.change) }] });
        for (const plan of plans) {
          context.signal.throwIfAborted();
          await plan.commit();
        }

        return {
          outcome: 'success',
          content: formatSummary(summary),
        };
      } catch (error) {
        if (error instanceof ToolAuthorizationError || context.signal.aborted) throw error;
        return {
          content: `Error executing tool "apply_patch": ${error instanceof Error ? error.message : String(error)}`,
          outcome: 'failed',
        };
      }
    },
  };
}
