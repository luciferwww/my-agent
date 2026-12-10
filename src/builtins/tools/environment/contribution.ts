import type { ExtensionRegistrationApi, RuntimeContributionUnit } from '../../../core/registry/index.js';
import type { Tool } from '../../../core/tools/types.js';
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
import { createFilesystemPlan } from './common/filesystem-plan.js';
import type { FilesystemPlan } from './common/filesystem-plan.js';
import { createFilesystemPolicy } from './common/filesystem-policy.js';
import { createSandboxFsBridge } from './common/sandbox-fs-bridge.js';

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
}

export function createEnvironmentContribution(
  options: EnvironmentContributionOptions,
): RuntimeContributionUnit {
  const plan = options.filesystemPlan ?? createFilesystemPlan(options.sandbox, options.dependencyReads);
  const policy = createFilesystemPolicy(plan);
  const bridge = plan && policy ? createSandboxFsBridge(plan, policy) : undefined;
  return Object.freeze({
    id: 'builtin-environment',
    source: 'builtin' as const,
    register(api: ExtensionRegistrationApi) {
      api.registerTool(createListDirTool(options.agentHome, policy, bridge));
      api.registerTool(createReadFileTool(options.agentHome, policy, bridge));
      api.registerTool(createModelReadImageTool(options.agentHome, bridge));
      if (options.publishImage) api.registerTool(options.publishImage);
      api.registerTool(createFileSearchTool(options.agentHome, policy, bridge));
      api.registerTool(createGrepSearchTool(options.agentHome, policy, bridge));
      api.registerTool(createApplyPatchTool(options.agentHome, policy, bridge));
      api.registerTool(createWriteFileTool(options.agentHome, policy, bridge));
      api.registerTool(createEditFileTool(options.agentHome, policy, bridge));
      if (options.webFetchEnabled) api.registerTool(webFetchTool);
      if (options.execEnabled) api.registerTool(createExecTool(options.agentHome, options.commandRunner));
      if (options.processEnabled) api.registerTool(processTool);
    },
  });
}
