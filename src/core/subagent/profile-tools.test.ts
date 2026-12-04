import { describe, it, expect } from 'vitest';
import { resolveSubagentTools } from './profile-tools.js';
import type { SubagentProfile } from './types.js';

function profile(overrides: Partial<SubagentProfile> = {}): SubagentProfile {
  return {
    id: 'reviewer',
    description: 'reviews code',
    agentDir: 'C:\\home\\agents\\reviewer',
    model: 'inherit',
    ...overrides,
  };
}

describe('resolveSubagentTools', () => {
  it.each([undefined, { deny: [] }])('preserves shared deny with local tools=%j', tools => {
    expect(resolveSubagentTools(profile({ tools }), ['exec'])).toEqual({ deny: ['exec'] });
  });

  it('appends local restrictions without filtering duplicates or glob patterns', () => {
    expect(resolveSubagentTools(profile({ tools: { deny: ['exec', '*_dangerous'] } }), ['exec']))
      .toEqual({ deny: ['exec', 'exec', '*_dangerous'] });
  });

  it('does not alias shared or local configuration arrays', () => {
    const shared = ['exec'];
    const local = ['write_file'];
    const { deny } = resolveSubagentTools(profile({ tools: { deny: local } }), shared);
    deny.push('mutated');
    expect(shared).toEqual(['exec']);
    expect(local).toEqual(['write_file']);
  });
});
