import { join } from 'node:path';
import { prepareStoredImage } from '../../core/media/attachment-pipeline.js';
import { sniffImage } from '../../core/media/image-metadata.js';
import type { SessionManager } from '../../core/session/index.js';
import { getToolTurnAuthority, toolArtifactOutput } from '../../core/tools/execution.js';
import type { Tool } from '../../core/tools/types.js';
import type { ActiveParentTurn } from '../subagent-orchestration.js';

export const PUBLISH_IMAGE = 'publish_image';

export function createPublishImageTool(
  sessions: SessionManager, activeTurns: ReadonlyMap<string, ActiveParentTurn>,
): Tool {
  return {
    name: PUBLISH_IMAGE,
    description: 'Publish one finished image from this Session work directory for browser preview and download.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path of the finished image in the Session work directory; use forward slashes unless this Host is Windows.' } },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const { path } = input;
      const turn = activeTurns.get(context.turnId);
      const directory = turn?.artifactWorkDirectory;
      if (!directory || !turn || turn.sessionId !== context.sessionId || turn.signal !== getToolTurnAuthority(context)) {
        throw new Error('Image publication requires a prepared work directory in the current Session.');
      }
      if (typeof path !== 'string' || !isPlainRelativePath(path)) {
        throw new Error('Image publication requires a plain relative path.');
      }
      const target = join(directory, path);
      await context.authorize({ operations: [
        { action: 'read', targets: [{ path: target, type: 'file' }] },
        { action: 'tool_call', input },
      ] });
      const bytes = await sessions.readSessionWorkFile(context.sessionId, path, context.signal);
      const inspected = sniffImage(bytes);
      if (!inspected.ok) throw new Error(`Unsupported or unreadable image: ${inspected.reason}.`);
      const stored = await prepareStoredImage({ type: 'image', bytes, metadata: inspected.metadata });
      context.signal.throwIfAborted();
      const { mediaType, width, height } = stored.metadata;
      return toolArtifactOutput(`Published image: ${JSON.stringify(path)}`, {
        bytes: stored.bytes, mediaType, dimensions: { width, height },
      });
    },
  };
}

// The shape rule follows the Host filesystem: Windows adds its reserved characters
// and its trailing-dot rule, while a POSIX Host refuses only an empty, `.` or `..`
// component and a NUL byte, so a backslash is an ordinary character there.
function isPlainRelativePath(path: string): boolean {
  const parts = path.split(process.platform === 'win32' ? /[\\/]/u : /\//u);
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..'
    && !part.includes('\0')
    && (process.platform !== 'win32'
      || (!/[. ]$/u.test(part) && !/[<>:"|?*\x00-\x1f]/u.test(part))));
}
