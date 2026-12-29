import { mkdir, mkdtemp, realpath, stat, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { ContainerRequest, PlatformSupport } from '@microsoft/mxc-sdk/v1';
import { createFilesystemPlan } from '../../common/filesystem-plan.js';
import { bindCommandFilesystemPlan } from '../../common/command-plan.js';
import { resolveExecTempDirectory } from '../../common/exec-temp.js';
import { createMxcCommandRunner } from './mxc-runner.js';
import type { CommandRunner } from '../exec-types.js';
import { resolveSandboxConfig, type SandboxConfig } from './config.js';
import { getSandboxDependencyReads } from './dependencies.js';

type SandboxSdk = Parameters<typeof createMxcCommandRunner>[2] extends (() => Promise<infer T>) | undefined ? T : never;

async function runnerFor(
  config: SandboxConfig,
  home: string,
  loadSdk: () => Promise<SandboxSdk>,
  dependencyReads?: readonly string[],
): Promise<CommandRunner> {
  const reads = [...dependencyReads ?? await getSandboxDependencyReads()];
  const plan = createFilesystemPlan(config, reads, [], await resolveExecTempDirectory())!;
  const runner = await createMxcCommandRunner(config, home, loadSdk, dependencyReads);
  return bindCommandFilesystemPlan(runner, plan);
}

function fixture() {
  let resolveWait!: (result: { exitCode: number; timedOut: boolean }) => void;
  let rejectWait!: (error: Error) => void;
  const waiting = new Promise<{ exitCode: number; timedOut: boolean }>((yes, no) => {
    resolveWait = yes;
    rejectWait = no;
  });
  const native = {
    id: 321,
    standardInput: new PassThrough(),
    standardOutput: new PassThrough(),
    standardError: new PassThrough(),
    wait: vi.fn(() => waiting),
    kill: vi.fn(() => {
      native.standardOutput.end();
      native.standardError.end();
      resolveWait({ exitCode: -1, timedOut: false });
    }),
    dispose: vi.fn(),
  };
  let request: ContainerRequest | undefined;
  let envelope = '';
  native.standardInput.on('data', chunk => { envelope += chunk.toString(); });
  const sdk = {
    getPlatformSupport: vi.fn((): Pick<PlatformSupport, 'isSupported' | 'availableMethods' | 'bubblewrapNetwork'> => ({
      isSupported: true, availableMethods: ['bubblewrap'],
      bubblewrapNetwork: { proxyEnforcement: 'supported', warnings: [] },
    })),
    probe: vi.fn(() => ({
      tier: 'base-container',
      probes: { baseContainerSupportsDenyPaths: true, baseContainerSupportsEnumeratePaths: true },
    })),
    spawn: vi.fn(async (value: ContainerRequest) => { request = value; return native; }),
  };
  return {
    sdk, native, resolveWait, rejectWait,
    request: () => request,
    envelope: () => envelope,
    finish(code = 0) {
      native.standardOutput.end();
      native.standardError.end();
      resolveWait({ exitCode: code, timedOut: false });
    },
  };
}

describe.skipIf(process.platform !== 'win32' && process.platform !== 'linux')('MXC command control', () => {
  it.skipIf(process.platform !== 'linux')('rejects an alias that exposes the host /tmp root', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mxc-tmp-alias-'));
    const alias = join(directory, 'alias');
    await symlink('/tmp', alias, 'dir');
    try {
      const test = fixture();
      await expect(runnerFor(resolveSandboxConfig({ mode: 'strict', read: [alias] }),
        process.cwd(), async () => test.sdk)).rejects.toThrow('conflicts with private /tmp');
      expect(test.sdk.spawn).not.toHaveBeenCalled();
    } finally {
      await rm(alias);
      await rm(directory, { recursive: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('requires bubblewrap rather than accepting another available backend', async () => {
    const test = fixture();
    test.sdk.getPlatformSupport.mockReturnValue({
      isSupported: true, availableMethods: ['lxc'],
      bubblewrapNetwork: { proxyEnforcement: 'supported', warnings: [] },
    });
    await expect(runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk))
      .rejects.toThrow('Linux bubblewrap is unavailable');
    expect(test.sdk.spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('inherits the host PATH after the Node directory', async () => {
    const test = fixture();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    expect(test.request()?.environment?.PATH).toBe(`${dirname(process.execPath)}:${process.env.PATH}`);
    test.native.standardOutput.write('{"type":"started","pid":123}\n');
    await running.started;
    test.finish();
    expect((await running.completion).status).toBe('completed');
  });

  it.skipIf(process.platform !== 'linux')('falls back to the fixed PATH only when the host PATH is absent', async () => {
    const original = process.env.PATH;
    delete process.env.PATH;
    try {
      const test = fixture();
      const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
      const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.environment?.PATH).toBe(`${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`);
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
    }
  });

  it.each(['none', 'outbound', 'outbound-and-loopback'] as const)(
    'maps %s to native policy and trusted npm behavior without expanding file grants', async network => {
      const test = fixture();
      const config = resolveSandboxConfig({ mode: 'strict', network, read: [process.cwd()] });
      if (process.platform === 'linux' && network === 'outbound-and-loopback') {
        await expect(runnerFor(config, process.cwd(), async () => test.sdk))
          .rejects.toThrow('does not support agents.sandbox.network');
        expect(test.sdk.spawn).not.toHaveBeenCalled();
        return;
      }
      const runner = await runnerFor(config, process.cwd(), async () => test.sdk);
      const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.network).toEqual({
        egress: { default: network === 'none' ? 'deny' : 'allow' },
        ingress: { default: 'deny', hostLoopback: network === 'outbound-and-loopback' ? 'allow' : 'deny' },
      });
      expect(test.request()?.environment?.npm_config_offline).toBe(network === 'none' ? 'true' : 'false');
      expect(test.request()?.filesystem?.readonlyPaths).toContain(process.cwd());
      expect(test.request()?.filesystem?.readwritePaths).not.toContain(process.cwd());
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    },
  );

  it.skipIf(process.platform !== 'win32')('projects equal read/write roots once as read-only and keeps backend enumeration roots', async () => {
    const test = fixture();
    const denied = join(process.cwd(), 'denied');
    const config = resolveSandboxConfig({
      mode: 'strict',
      read: [process.cwd()],
      write: [process.cwd()],
      deny: [denied],
    });
    const runner = await runnerFor(config, process.cwd(), async () => test.sdk);
    const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    expect(test.request()?.filesystem?.readonlyPaths).toContain(process.cwd());
    expect(test.request()?.filesystem?.readwritePaths).not.toContain(process.cwd());
    expect(test.request()?.filesystem?.deniedPaths).toContain(denied);
    expect(test.request()?.containment).toMatchObject({
      config: { filesystem: { enumeratePaths: expect.arrayContaining([process.cwd().slice(0, 3)]) } },
    });
    test.native.standardOutput.write('{"type":"started","pid":123}\n');
    await running.started;
    test.finish();
    expect((await running.completion).status).toBe('completed');
  });

  it.skipIf(process.platform !== 'win32').each([false, true])(
    'omits only ungranted built-in volume system file denies (volume junction granted: %s)', async withJunction => {
      const home = await mkdtemp(join(tmpdir(), 'mxc-volume-deny-'));
      try {
        const test = fixture();
        const volume = parse(home).root;
        const junction = join(home, 'volume');
        if (withJunction) await symlink(volume, junction, 'junction');
        const builtinDeny = join(volume, 'pagefile.sys');
        const explicitDeny = join(volume, 'swapfile.sys');
        const nestedDeny = join(home, 'hiberfil.sys');
        const config = resolveSandboxConfig({ mode: 'permissive', deny: [explicitDeny] });
        const plan = createFilesystemPlan(config, [], [], await resolveExecTempDirectory(), {
          platform: 'win32',
          baselineReads: withJunction ? [junction] : [],
          hardDenied: [builtinDeny, explicitDeny, nestedDeny],
        })!;
        const raw = await createMxcCommandRunner(config, home, async () => test.sdk, []);
        const running = bindCommandFilesystemPlan(raw, plan)({ command: 'x', cwd: home, env: {} });
        await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
        test.native.standardOutput.write('{"type":"started","pid":123}\n');
        test.finish();
        expect((await running.completion).status).toBe('completed');
        expect(test.request()?.filesystem?.deniedPaths).toEqual([
          explicitDeny, ...(withJunction ? [builtinDeny] : []), nestedDeny,
        ]);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it('rejects unavailable network capability before starting user code', async () => {
    const test = fixture();
    if (process.platform === 'linux') {
      test.sdk.getPlatformSupport.mockReturnValue({
        isSupported: true, availableMethods: ['bubblewrap'],
        bubblewrapNetwork: { proxyEnforcement: 'unsupported', warnings: ['missing slirp4netns'] },
      });
    } else {
      test.sdk.probe.mockReturnValue({
        tier: 'unsupported',
        probes: { baseContainerSupportsDenyPaths: true, baseContainerSupportsEnumeratePaths: true },
      });
    }
    await expect(runnerFor(resolveSandboxConfig({ mode: 'strict', network: 'outbound' }),
      process.cwd(), async () => test.sdk)).rejects.toThrow('unavailable');
    expect(test.sdk.spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('rejects a namespace startup frame without a meaningful host ID', async () => {
    const test = fixture();
    test.native.id = 0;
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    test.native.standardOutput.write('{"type":"started","pid":123}\n');
    await expect(running.started).rejects.toThrow('host process ID is unavailable');
    expect((await running.completion).status).toBe('failed');
    expect(running.control.released).toBe(true);
  });

  it.each(['start', 'terminal'])('settles a $0 callback failure without stranding its owner', async stage => {
    const test = fixture();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const fail = () => { throw new Error('observer failed'); };
    const running = runner({
      command: 'x', cwd: process.cwd(), env: {},
      ...(stage === 'start' ? { onSpawn: fail } : { onExit: fail }),
    });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    test.native.standardOutput.write('{"type":"started","pid":123}\n');
    if (stage === 'start') await expect(running.started).rejects.toThrow('observer failed');
    else {
      await expect(running.started).resolves.toBe(process.platform === 'linux' ? 321 : 123);
      test.finish();
    }
    expect((await running.completion).status).toBe('failed');
    expect(running.control.released).toBe(true);
  });

  it('delivers the shared temporary directory through the trusted bootstrap', async () => {
    const test = fixture();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const shared = await resolveExecTempDirectory();
    const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    const parsed: unknown = JSON.parse(test.envelope());
    expect(parsed).toMatchObject({ temp: shared });
    expect(test.request()?.filesystem?.readwritePaths).toContain(shared);
    if (process.platform === 'linux') expect(test.request()?.environment?.TMPDIR).toBe(shared);
    else expect(test.request()?.environment?.LOCALAPPDATA).toMatch(/my-agent-exec-/u);
    test.native.standardOutput.write('{"type":"started","pid":123}\n');
    await running.started;
    test.finish();
    expect((await running.completion).status).toBe('completed');
  });

  it('fails before launch when policy denies or does not authorize the shared temporary directory', async () => {
    const shared = await resolveExecTempDirectory();
    const deniedConfig = resolveSandboxConfig({ mode: 'strict', deny: [shared] });
    const denied = fixture();
    const deniedRunner = await createMxcCommandRunner(deniedConfig, process.cwd(), async () => denied.sdk);
    const deniedRunning = bindCommandFilesystemPlan(
      deniedRunner, createFilesystemPlan(deniedConfig, [], [], shared)!,
    )({ command: 'x', cwd: process.cwd(), env: {} });
    await expect(deniedRunning.started).rejects.toThrow('denied');
    expect(denied.sdk.spawn).not.toHaveBeenCalled();

    const unauthorizedConfig = resolveSandboxConfig({ mode: 'strict' });
    const unauthorized = fixture();
    const unauthorizedRunner = await createMxcCommandRunner(unauthorizedConfig, process.cwd(), async () => unauthorized.sdk);
    const unauthorizedRunning = bindCommandFilesystemPlan(
      unauthorizedRunner, createFilesystemPlan(unauthorizedConfig)!,
    )({ command: 'x', cwd: process.cwd(), env: {} });
    await expect(unauthorizedRunning.started).rejects.toThrow('not authorized');
    expect(unauthorized.sdk.spawn).not.toHaveBeenCalled();

    const readOnlyConfig = resolveSandboxConfig({ mode: 'strict', read: [shared] });
    const readOnly = fixture();
    const readOnlyRunner = await createMxcCommandRunner(readOnlyConfig, process.cwd(), async () => readOnly.sdk);
    const readOnlyRunning = bindCommandFilesystemPlan(
      readOnlyRunner, createFilesystemPlan(readOnlyConfig, [], [], shared)!,
    )({ command: 'x', cwd: process.cwd(), env: {} });
    await expect(readOnlyRunning.started).rejects.toThrow('read-only grant');
    expect(readOnly.sdk.spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('grants a subdirectory of host /tmp without shadowing the private view', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mxc-tmp-sub-'));
    try {
      const test = fixture();
      const runner = await runnerFor(
        resolveSandboxConfig({ mode: 'strict', read: [directory] }), process.cwd(), async () => test.sdk);
      const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.filesystem?.readonlyPaths).toContain(directory);
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps caller hooks out of bootstrap env and consumes only the first frame', async () => {
    const test = fixture();
    const reads = await getSandboxDependencyReads();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk, reads);
    let output = '';
    const running = runner({
      command: 'node test.cjs', cwd: process.cwd(), env: { NODE_OPTIONS: '--require ./hook.cjs' },
      onStdout: chunk => { output += chunk.text; },
    });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    expect(test.request()?.environment?.NODE_OPTIONS).toBeUndefined();
    expect(test.request()?.filesystem?.readonlyPaths).toEqual(reads);
    expect(test.envelope()).toContain('NODE_OPTIONS');
    test.native.standardOutput.write('{"type":"star');
    test.native.standardOutput.write('ted","pid":123}\n{"type":"started","pid":999}\n' + 'x'.repeat(10000));
    await expect(running.started).resolves.toBe(process.platform === 'linux' ? 321 : 123);
    if (process.platform === 'linux') {
      expect(test.sdk.probe).not.toHaveBeenCalled();
      expect(test.request()?.containment).toEqual({ type: 'bubblewrap' });
      expect(test.request()?.environment).not.toHaveProperty('ComSpec');
      expect(test.request()?.environment).not.toHaveProperty('LOCALAPPDATA');
    }
    const root: unknown = JSON.parse(test.envelope());
    expect(root).toHaveProperty('root');
    test.finish();
    const result = await running.completion;
    expect(result.status).toBe('completed');
    expect(output).toContain('{"type":"started","pid":999}');
    expect(output).not.toContain('"pid":123');
    expect(running.control.released).toBe(true);
  });

  it('terminates a late native spawn after Abort without sending user code or publishing readiness', async () => {
    const test = fixture();
    let resolveSpawn!: (native: typeof test.native) => void;
    test.sdk.spawn.mockImplementation(() => new Promise(resolve => { resolveSpawn = resolve; }));
    const controller = new AbortController();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const running = runner({ command: 'user-code', cwd: process.cwd(), env: {}, signal: controller.signal });
    await vi.waitFor(() => expect(test.sdk.spawn).toHaveBeenCalled());
    controller.abort();
    resolveSpawn(test.native);
    await expect(running.started).rejects.toThrow('canceled');
    expect((await running.completion).status).toBe('aborted');
    expect(test.envelope()).toBe('');
    expect(test.native.kill).toHaveBeenCalled();
    expect(running.control.released).toBe(true);
  });

  it('retains TEMP and the control after native cleanup cannot be confirmed', async () => {
    const test = fixture();
    const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), process.cwd(), async () => test.sdk);
    const running = runner({ command: 'x', cwd: process.cwd(), env: {} });
    await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
    const parsed: unknown = JSON.parse(test.envelope());
    if (typeof parsed !== 'object' || parsed === null || !('root' in parsed) || typeof parsed.root !== 'string') {
      throw new Error('Missing owned fixture root');
    }
    const root = parsed.root;
    test.native.kill.mockImplementation(() => {});
    test.native.standardOutput.end();
    test.native.standardError.end();
    const completed = vi.fn();
    void running.completion.then(completed);
    test.rejectWait(new Error('native release failed'));
    try {
      await expect(running.control.terminate('abort')).rejects.toThrow('unconfirmed');
      expect(completed).not.toHaveBeenCalled();
      expect(running.control.released).toBe(false);
      expect((await stat(root)).isDirectory()).toBe(true);
    } finally {
      // This is a fake native driver, so no workload owns the retained fixture.
      await rm(root, { recursive: true, force: true });
    }
  });

  it('projects the Session files directory for one run only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mxc-session-files-'));
    const files = join(home, 'work', 'session', 'files');
    const test = fixture();
    let temp: string | undefined;
    try {
      await mkdir(files, { recursive: true });
      const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), home, async () => test.sdk);
      const running = runner({ command: 'x', cwd: home, env: {}, sessionFilesSessionId: 'session' });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      const writes = test.request()?.filesystem?.readwritePaths;
      temp = writes?.[0];
      expect(writes).toContain(await resolveExecTempDirectory());
      expect(writes?.at(-1)).toBe(join(await realpath(home), 'work', 'session', 'files'));
      expect(writes).toHaveLength(3);
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
      expect(running.control.released).toBe(true);
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it('runs without the Session files grant when a configured read-only ancestor restricts it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mxc-restricted-session-files-'));
    try {
      await mkdir(join(home, 'work', 'session', 'files'), { recursive: true });
      const test = fixture();
      const withheld = vi.fn();
      const runner = await runnerFor(
        resolveSandboxConfig({ mode: 'strict', read: [home] }), home, async () => test.sdk,
      );
      const running = runner({
        command: 'x', cwd: home, env: {}, sessionFilesSessionId: 'session', onSessionFilesWithheld: withheld,
      });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.filesystem?.readwritePaths?.some(path => path.endsWith('files'))).toBe(false);
      expect(withheld).toHaveBeenCalledWith(expect.stringContaining('restricts'));
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'darwin')('withholds the Session files grant when a component is a link', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mxc-linked-session-files-'));
    const away = await mkdtemp(join(tmpdir(), 'mxc-linked-target-'));
    try {
      await mkdir(join(home, 'work'), { recursive: true });
      await mkdir(join(away, 'files'), { recursive: true });
      await symlink(away, join(home, 'work', 'session'), process.platform === 'win32' ? 'junction' : 'dir');
      const test = fixture();
      const withheld = vi.fn();
      const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), home, async () => test.sdk);
      const running = runner({
        command: 'x', cwd: home, env: {}, sessionFilesSessionId: 'session', onSessionFilesWithheld: withheld,
      });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.filesystem?.readwritePaths?.some(path => path.endsWith('files'))).toBe(false);
      expect(withheld).toHaveBeenCalledWith(expect.stringContaining('link'));
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(away, { recursive: true, force: true });
    }
  });

  it('withholds the Session files grant when the directory is absent', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mxc-missing-session-files-'));
    try {
      const test = fixture();
      const withheld = vi.fn();
      const runner = await runnerFor(resolveSandboxConfig({ mode: 'strict' }), home, async () => test.sdk);
      const running = runner({
        command: 'x', cwd: home, env: {}, sessionFilesSessionId: 'session', onSessionFilesWithheld: withheld,
      });
      await vi.waitFor(() => expect(test.native.wait).toHaveBeenCalled());
      expect(test.request()?.filesystem?.readwritePaths?.some(path => path.endsWith('files'))).toBe(false);
      expect(withheld).toHaveBeenCalledWith(expect.stringContaining('absent'));
      test.native.standardOutput.write('{"type":"started","pid":123}\n');
      await running.started;
      test.finish();
      expect((await running.completion).status).toBe('completed');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
