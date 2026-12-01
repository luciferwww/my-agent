import { describe, expect, it } from 'vitest';
import { matchExecFastPath } from './exec-fast-path.js';

function match(command: string, platform: NodeJS.Platform = 'linux') {
  return matchExecFastPath({ command, platform, env: {}, trustedPrograms: true });
}

describe('finite Exec fast paths', () => {
  it('accepts complete POSIX literal, version and metadata forms', async () => {
    for (const command of ["printf '%s\\n' 'hello'", 'node --version', 'git\t--version', 'pwd']) {
      expect(await match(command)).toBeDefined();
    }
    for (const command of [
      'node --version; rm data', 'node --help', 'pwd > file', 'pwd\nnode --version',
      'git\u00a0--version', 'node\u000b--version', "printf\u00a0'%s\\n' 'hello'",
    ]) {
      expect(await match(command)).toBeUndefined();
    }
  });

  it('requires complete PowerShell wrapping and exact property relationships', async () => {
    for (const body of ["Write-Output 'hello'", 'Get-UICulture | Select-Object -Property Name', 'Get-TimeZone']) {
      expect(await match(`pwsh -NoProfile -Command "${body}"`, 'win32')).toBeDefined();
    }
    for (const command of [
      'Get-Location',
      'pwsh -NoProfile -Command "Get-Location" & del data',
      'pwsh -NoProfile -Command "Get-Location | Select-Object Name"',
      'pwsh -NoProfile -Command "Get-Location | Select-Object -ExpandProperty Path"',
      'pwsh -NoProfile -Command "Write-Output \'%TOKEN%\'"',
    ]) expect(await match(command, 'win32')).toBeUndefined();
  });

  it('does not turn unknown trust or env overrides into shortcuts', async () => {
    expect(await matchExecFastPath({ command: 'pwd', platform: 'linux', trustedPrograms: false, env: {} }))
      .toBeUndefined();
    expect(await matchExecFastPath({ command: 'pwd', platform: 'linux', trustedPrograms: true, env: { PATH: 'other' } }))
      .toBeUndefined();
  });
});
