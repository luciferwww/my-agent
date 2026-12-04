import type { SubagentProfile } from './types.js';

/**
 * Result of resolving a subagent's effective tool policy against its
 * latest applied shared Tool defaults.
 *
 * - `deny`: when the child sets `tools.deny`, entries are APPENDED to the
 *   shared deny. Parent-specific denies do not participate.
 *
 * The Application Tool Policy owns Provider-definition visibility.
 */
export interface ResolvedSubagentTools {
  deny: string[];
}

/**
 * Merge a subagent profile's own override with current shared Tool defaults.
 *
 * Returned arrays are fresh copies — never shared with parent references —
 * so callers can mutate them safely.
 */
export function resolveSubagentTools(
  profile: SubagentProfile,
  sharedDeny: readonly string[],
): ResolvedSubagentTools {
  const deny =
    profile.tools?.deny !== undefined
      ? [...sharedDeny, ...profile.tools.deny]
      : [...sharedDeny];

  return { deny };
}
