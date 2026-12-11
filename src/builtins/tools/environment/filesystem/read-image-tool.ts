import { ATTACHMENT_RAW_MAX_BYTES, type SupportedImageMime } from '../../../../core/media/constants.js';
import { sniffImage } from '../../../../core/media/image-metadata.js';
import { prepareModelImage } from '../../../../core/media/model-image.js';
import type { Tool, ToolExecutionContext } from '../../../../core/tools/types.js';
import { resolveEnvironmentPath } from '../common/path-policy.js';
import { readBoundedRegularFile, type ResolveFileAccess, type SandboxFsBridge } from '../common/sandbox-fs-bridge.js';

const name = 'read_image';
const inputSchema = {
  type: 'object',
  properties: { path: { type: 'string', description: 'Agent Home-relative or absolute file path.' } },
  required: ['path'],
  additionalProperties: false,
};

interface ImageResult {
  readonly content: readonly [{
    readonly type: 'image';
    readonly data: string;
    readonly mimeType: SupportedImageMime;
  }];
}

/** Direct-call form preserves the original image bytes. */
export function createReadImageTool(agentHome: string, bridge: SandboxFsBridge) {
  return {
    name,
    description: 'Read one authorized local image as an MCP image block.',
    inputSchema,
    async execute(
      input: Readonly<Record<string, unknown>>,
      context: Pick<ToolExecutionContext, 'authorize' | 'signal'>,
    ): Promise<ImageResult> {
      const { bytes, metadata } = await readAuthorizedImage(agentHome, bridge, input.path, context);
      return { content: [{ type: 'image', data: bytes.toString('base64'), mimeType: metadata.mediaType }] };
    },
  };
}

export function createModelReadImageTool(
  agentHome: string, bridge?: SandboxFsBridge, resolveAccess?: ResolveFileAccess,
): Tool {
  return {
    name,
    inputSchema,
    description: 'View one authorized local image by path. Call separately for each image the user wants you to inspect or use as a visual reference.',
    async execute(input, context) {
      const effective = (await resolveAccess?.(context))?.bridge ?? bridge;
      const { bytes, metadata, displayPath } = await readAuthorizedImage(agentHome, effective, input.path, context);
      const modelImage = await prepareModelImage(bytes, { mediaType: metadata.mediaType, dimensions: metadata });
      context.signal.throwIfAborted();
      return { outcome: 'success', content: `Read local image: ${JSON.stringify(displayPath)}`, modelImage };
    },
  };
}

async function readAuthorizedImage(
  agentHome: string,
  bridge: SandboxFsBridge | undefined,
  path: unknown,
  context: Pick<ToolExecutionContext, 'authorize' | 'signal'>,
) {
  context.signal.throwIfAborted();
  const { resolvedPath, displayPath } = resolveEnvironmentPath(path, agentHome);
  const hostPath = bridge ? (await bridge.resolve(resolvedPath, 'read')).hostPath : resolvedPath;
  const isFile = bridge ? (await bridge.stat(hostPath))?.type === 'file' : (await stat(hostPath)).isFile();
  if (!isFile) throw new Error('Image source must be a file.');
  await context.authorize({ operations: [{ action: 'read', targets: [{ path: hostPath, type: 'file' }] }] });
  context.signal.throwIfAborted();
  const maxBytes = ATTACHMENT_RAW_MAX_BYTES + 1;
  const bytes = bridge
    ? await bridge.readFile(hostPath, { maxBytes })
    : await readBoundedRegularFile(hostPath, maxBytes);
  context.signal.throwIfAborted();
  if (bytes.length > ATTACHMENT_RAW_MAX_BYTES) throw new Error('Image exceeds the byte limit.');
  const inspected = sniffImage(bytes);
  if (!inspected.ok) throw new Error(`Unsupported or unreadable image: ${inspected.reason}.`);
  return { bytes, metadata: inspected.metadata, displayPath };
}
import { stat } from 'node:fs/promises';
