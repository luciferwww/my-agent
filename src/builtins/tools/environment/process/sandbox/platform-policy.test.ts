import { describe, expect, it } from 'vitest';

import {
  AGENT_HOME_STATE_NAMES,
  buildPermissivePlatformPolicy,
  LINUX_PLATFORM_READ_ROOTS,
  LINUX_SENSITIVE_DENIES,
} from './platform-policy.js';

describe('permissive platform policy', () => {
  it('builds the Linux baseline, account home and fixed hard denies', () => {
    const policy = buildPermissivePlatformPolicy({
      platform: 'linux',
      agentHome: '/home/me/agent-home',
      userHome: '/home/me',
      platformReadRoots: [...LINUX_PLATFORM_READ_ROOTS, '/usr', '/snap'],
    });

    expect(policy.baselineReads).toEqual([...new Set([...LINUX_PLATFORM_READ_ROOTS, '/usr', '/snap', '/home/me'])]);
    expect(policy.hardDenied).toEqual([
      ...LINUX_SENSITIVE_DENIES,
      ...AGENT_HOME_STATE_NAMES.map(name => `/home/me/agent-home/${name}`),
      '/home/me/.ssh',
    ]);
  });

  it('builds the Windows fixed-drive baseline, dump and Agent Home hard denies', () => {
    const policy = buildPermissivePlatformPolicy({
      platform: 'win32',
      agentHome: 'C:\\Users\\me\\agent-home',
      userHome: 'C:\\Users\\me',
      volumeRoots: ['C:\\', 'D:\\', 'c:\\'],
      platformReadRoots: ['C:\\Windows', 'C:\\Program Files'],
      windowsSystemRoot: 'C:\\Windows\\',
    });

    expect(policy.baselineReads).toEqual(['C:\\', 'D:\\', 'C:\\Windows', 'C:\\Program Files']);
    expect(policy.hardDenied).toContain('C:\\pagefile.sys');
    expect(policy.hardDenied).toContain('D:\\System Volume Information');
    expect(policy.hardDenied).toContain('C:\\Windows\\MEMORY.DMP');
    expect(policy.hardDenied).toContain('C:\\Users\\me\\agent-home\\work');
    expect(policy.hardDenied).toContain('C:\\Users\\me\\.ssh');
    expect(policy.hardDenied).not.toContain('C:\\Users\\me\\agent-home');
  });
});
