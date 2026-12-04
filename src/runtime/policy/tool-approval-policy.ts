import type { ToolPolicyConfig } from '../../core/tools/index.js';
import type { ApplicationToolPolicy } from '../../core/tools/types.js';
import { matchesAny } from './glob-match.js';
import { validateToolPolicyConfig } from '../../core/tools/config.js';

export function createApplicationToolPolicy(
  tools: ToolPolicyConfig,
): ApplicationToolPolicy {
  validateToolPolicyConfig(tools);
  const deny = Object.freeze([...(tools.deny ?? [])]);

  return Object.freeze({
    isDenied(toolName: string): boolean {
      return matchesAny(toolName, deny);
    },
  });
}
