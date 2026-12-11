import type { ExtensionRegistrationApi, RuntimeContributionUnit } from '../../../core/registry/index.js';
import type { Tool, ToolExecutionContext } from '../../../core/tools/types.js';
import { createApplyPatchTool } from './filesystem/apply-patch-tool.js';
import { createEditFileTool } from './filesystem/edit-file-tool.js';
import { createListDirTool } from './filesystem/list-dir-tool.js';
import { createReadFileTool } from './filesystem/read-file-tool.js';
import { createModelReadImageTool } from './filesystem/read-image-tool.js';
import { createWriteFileTool } from './filesystem/write-file-tool.js';
import { createFileSearchTool } from './search/file-search-tool.js';
import { createGrepSearchTool } from './search/grep-search-tool.js';
import { webFetchTool } from './web/web-fetch-tool.js';
import { createExecTool } from './process/exec-tool.js';
import { processTool } from './process/process-tool.js';
import type { CommandRunner } from './process/exec-types.js';
import type { SandboxConfig } from './process/sandbox/config.js';
import { bindDirectory } from '../../../platform/filesystem/directory-binding.js';
import { createFilesystemPlan, withSessionFilesGrant } from './common/filesystem-plan.js';
import type { FilesystemPlan } from './common/filesystem-plan.js';
import { createFilesystemPolicy } from './common/filesystem-policy.js';
import { createSandboxFsBridge, type ResolveFileAccess } from './common/sandbox-fs-bridge.js';

export interface EnvironmentContributionOptions {
  readonly publishImage?: Tool;
  readonly agentHome: string;
  readonly webFetchEnabled: boolean;
  readonly execEnabled: boolean;
  readonly processEnabled: boolean;
  readonly commandRunner?: CommandRunner;
  readonly sandbox?: SandboxConfig;
  readonly filesystemPlan?: FilesystemPlan;
  readonly dependencyReads?: readonly string[];
  readonly resolveSessionFilesDirectory?: (context: ToolExecutionContext) => Promise<string | undefined>;
  readonly scopedFilesystem?: {
    resolvePlan(context: ToolExecutionContext): Promise<FilesystemPlan | undefined>;
    createCommandRunner(plan: FilesystemPlan): Promise<CommandRunner>;
  };
}

export function createEnvironmentContribution(
  options: EnvironmentContributionOptions,
): RuntimeContributionUnit {
  const plan = options.filesystemPlan ?? createFilesystemPlan(options.sandbox, options.dependencyReads);
  const policy = createFilesystemPolicy(plan);
  const bridge = plan && policy ? createSandboxFsBridge(plan, policy) : undefined;
  const scope = plan ? options.scopedFilesystem : undefined;

  async function resolvePlan(context: ToolExecutionContext): Promise<FilesystemPlan | undefined> {
    context.signal.throwIfAborted();
    const effective = await scope?.resolvePlan(context);
    context.signal.throwIfAborted();
    return effective;
  }

  const resolveAccess: ResolveFileAccess | undefined = plan && (scope || options.resolveSessionFilesDirectory)
    ? async context => {
      const scoped = await resolvePlan(context);
      const directory = await options.resolveSessionFilesDirectory?.(context);
      const sessionPlan = directory
        ? await withSessionFilesGrant(scoped ?? plan, await bindDirectory(directory))
        : undefined;
      context.signal.throwIfAborted();
      const effective = sessionPlan ?? scoped;
      if (!effective) return undefined;
      const scopedPolicy = createFilesystemPolicy(effective)!;
      return { policy: scopedPolicy, bridge: createSandboxFsBridge(effective, scopedPolicy) };
    } : undefined;
  const resolveRunner = scope && (async (context: ToolExecutionContext) => {
    const effective = await resolvePlan(context);
    return effective ? scope.createCommandRunner(effective) : undefined;
  });

  return Object.freeze({
    id: 'builtin-environment',
    source: 'builtin' as const,
    register(api: ExtensionRegistrationApi) {
      api.registerTool(createListDirTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createReadFileTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createModelReadImageTool(options.agentHome, bridge, resolveAccess));
      if (options.publishImage) api.registerTool(options.publishImage);
      api.registerTool(createFileSearchTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createGrepSearchTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createApplyPatchTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createWriteFileTool(options.agentHome, policy, bridge, resolveAccess));
      api.registerTool(createEditFileTool(options.agentHome, policy, bridge, resolveAccess));
      if (options.webFetchEnabled) api.registerTool(webFetchTool);
      if (options.execEnabled) api.registerTool(createExecTool(options.agentHome, options.commandRunner, resolveRunner));
      if (options.processEnabled) api.registerTool(processTool);
    },
  });
}
