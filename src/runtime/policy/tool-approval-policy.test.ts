import { describe, expect, it } from 'vitest';
import { createApplicationToolPolicy } from './tool-approval-policy.js';

describe('Tool availability policy', () => {
  it('only excludes matching Tool names and treats group names literally', () => {
    const policy = createApplicationToolPolicy({ deny: ['memory_*', 'exec?', 'group:fs'] });
    expect(policy.isDenied('memory_search')).toBe(true);
    expect(policy.isDenied('execX')).toBe(true);
    expect(policy.isDenied('exec')).toBe(false);
    expect(policy.isDenied('execXY')).toBe(false);
    expect(policy.isDenied('group:fs')).toBe(true);
    expect(policy.isDenied('read_file')).toBe(false);
  });

  it('captures deny without retaining a mutable configuration array', () => {
    const deny = ['exec'];
    const policy = createApplicationToolPolicy({ deny });
    deny.push('read_file');
    expect(policy.isDenied('exec')).toBe(true);
    expect(policy.isDenied('read_file')).toBe(false);
  });

  it.each([[], ['*']].map(allow => ({ allow })))('rejects retired allow configuration $allow instead of granting authority', ({ allow }) => {
    const config = { allow, deny: [] };
    expect(() => createApplicationToolPolicy(config)).toThrow(/allow.*no longer supported/i);
  });
});
