import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformSupport, probe } from '@microsoft/mxc-sdk/v1';
import { TEST_TOOL_CONTEXT } from '../../../../../core/tools/test-utils.js';
import { bindDirectory } from '../../../../../platform/filesystem/directory-binding.js';
import { createExecTool } from '../exec-tool.js';
import type { CommandRunner } from '../exec-types.js';
import { processTool } from '../process-tool.js';
import { processRegistry } from '../process-registry.js';
import { resolveSandboxConfig } from './config.js';
import { createMxcCommandRunner } from './mxc-runner.js';
import { getSandboxDependencyReads } from './dependencies.js';
import { createFilesystemPlan, withScopedExchangeGrant } from '../../common/filesystem-plan.js';
import { createEnvironmentContribution } from '../../contribution.js';
import {
  finalizeRegistrySnapshot,
  resolveStagedRegistryCandidate,
  stageRegistryUnit,
} from '../../../../../runtime/composition/registry-builder.js';

const supported = process.platform === 'win32' ? probe().tier === 'base-container'
  : process.platform === 'linux' && getPlatformSupport().availableMethods.includes('bubblewrap');

let fixtureLeaseApi: ReturnType<typeof loadFixtureLeaseApi> | undefined;

async function loadFixtureLeaseApi() {
  const { default: ffi } = await import('koffi');
  const kernel = ffi.load('kernel32.dll');
  const nt = ffi.load('ntdll.dll');
  const name = ffi.struct('FixtureLeaseUnicodeString', {
    length: 'uint16_t', maximumLength: 'uint16_t', buffer: 'void *',
  });
  const attributes = ffi.struct('FixtureLeaseObjectAttributes', {
    length: 'uint32_t', root: 'void *', name: ffi.pointer(name), flags: 'uint32_t',
    security: 'void *', qualityOfService: 'void *',
  });
  ffi.struct('FixtureLeaseIoStatus', { status: 'uintptr_t', information: 'uintptr_t' });
  const open = nt.func('int32_t __stdcall NtOpenFile(_Out_ intptr_t *handle, uint32_t access, FixtureLeaseObjectAttributes *attributes, _Out_ FixtureLeaseIoStatus *status, uint32_t share, uint32_t options)');
  return {
    openDrive: kernel.func('intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'),
    driveType: kernel.func('uint32_t __stdcall GetDriveTypeW(str16)'),
    close: kernel.func('int __stdcall CloseHandle(intptr_t)'),
    openDirectory(parent: number | bigint, path: string): number | bigint {
      const buffer = Buffer.from(path, 'utf16le');
      const handle: Array<number | bigint> = [0];
      // OBJ_DONT_REPARSE; list/traverse access, directory only, no delete sharing.
      const status: number = open(handle, 0x1000a1, {
        length: ffi.sizeof(attributes), root: ffi.as(parent, 'void *'),
        name: { length: buffer.length, maximumLength: buffer.length, buffer },
        flags: 0x1040, security: null, qualityOfService: null,
      }, {}, 3, 0x21);
      if (status !== 0) throw new Error(`Fixture directory open rejected: ${path} (NTSTATUS 0x${(status >>> 0).toString(16)})`);
      return handle[0];
    },
  };
}

async function acquireFixtureLease(fixture: string, components: readonly string[]) {
  const api = await (fixtureLeaseApi ??= loadFixtureLeaseApi());
  const drive = win32.parse(fixture).root;
  const relativeFixture = fixture.slice(drive.length);
  if (!/^[a-z]:\\$/iu.test(drive) || api.driveType(drive) !== 3
    || components.some(part => !part || /[\\/:]|[. ]$/u.test(part))) {
    throw new Error('Fixture lease requires a fixed drive and plain child names');
  }
  const anchor: number | bigint = api.openDrive(drive, 0xa0, 7, null, 3, 0x02200000, null);
  if (BigInt(anchor) === -1n) throw new Error('Could not open the fixture drive');
  const handles = [anchor];
  const lease = {
    get released() { return handles.length === 0; },
    release() {
      while (handles.length) {
        if (!api.close(handles[handles.length - 1])) throw new Error('Could not close the fixture directory handle');
        handles.pop();
      }
    },
  };
  try {
    // Do not pin shared ancestors above the disposable fixture.
    for (const component of [relativeFixture, ...components]) {
      handles.push(api.openDirectory(handles[handles.length - 1], component));
    }
    return lease;
  } catch (error) {
    lease.release();
    throw error;
  }
}

describe.skipIf(!supported)('MXC execution boundary', () => {
  let root: string;
  let home: string;
  let work: string;
  let runner: CommandRunner;
  let calls = 0;
  const sessionId = `mxc-integration-${process.pid}`;
  function context(signal = new AbortController().signal) {
    return { ...TEST_TOOL_CONTEXT, sessionId, executionId: `${sessionId}-${++calls}`, signal };
  }

  beforeAll(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), 'mxc-integration-'));
    home = join(root, 'home');
    work = join(root, 'work');
    await mkdir(home);
    await mkdir(work);
    await mkdir(join(work, 'private'));
    await writeFile(join(work, 'allowed.txt'), 'SYNTHETIC_ALLOWED');
    await writeFile(join(work, 'wait.cjs'), 'console.log("READY");setInterval(()=>{},1000);');
    await writeFile(join(work, 'private', 'secret.txt'), 'SYNTHETIC_DENIED');
    await symlink(join(work, 'private'), join(work, 'private-alias'), process.platform === 'win32' ? 'junction' : 'dir');
    runner = await createMxcCommandRunner(resolveSandboxConfig({
      enabled: true, write: [work], deny: [join(work, 'private')],
    }), home);
  });

  afterAll(async () => {
    await processRegistry.cleanupSession(sessionId);
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'win32')('confines a fixed structured write helper under the same static policy as exec', async () => {
    const helperRoot = join(root, 'helper');
    const owningFiles = join(root, 'sessions', 'owner', 'files');
    const siblingFiles = join(root, 'sessions', 'sibling', 'files');
    const denied = join(owningFiles, 'denied');
    await mkdir(helperRoot);
    await mkdir(siblingFiles, { recursive: true });
    await mkdir(denied, { recursive: true });
    await writeFile(join(helperRoot, 'fixed-write.cjs'), [
      'const { writeFileSync } = require("node:fs");',
      'const { isAbsolute } = require("node:path");',
      'const { path, content } = JSON.parse(process.env.MY_AGENT_TEST_WRITE);',
      'if (typeof path !== "string" || !isAbsolute(path) || typeof content !== "string") throw new Error("Invalid write request");',
      'try { writeFileSync(path, content); console.log("WRITE_OK"); }',
      'catch (error) { console.error(`WRITE_FAILED:${error.code}`); process.exitCode = 1; }',
    ].join('\n'));
    const fixedRunner = await createMxcCommandRunner(resolveSandboxConfig({
      enabled: true, read: [helperRoot], write: [owningFiles], deny: [denied],
    }), home);
    const exec = createExecTool(home, fixedRunner);
    const launch = { command: 'node fixed-write.cjs', cwd: helperRoot };
    const content = 'first line\r\n"quoted" & %PATH% ! ^ \u0000 last line';
    const routes = {
      helper: async (env: Record<string, string>) => {
        const run = fixedRunner({ ...launch, env, timeoutMs: 5_000 });
        const result = await run.completion;
        expect(run.control.released).toBe(true);
        return { success: result.status === 'completed', output: result.output };
      },
      exec: async (env: Record<string, string>) => {
        const result = await exec.execute({ ...launch, env, timeout: 5 }, context());
        return { success: result.outcome === 'success', output: result.content };
      },
    };
    for (const [route, call] of Object.entries(routes)) {
      for (const directory of [owningFiles, siblingFiles, denied]) {
        const path = join(directory, `${route} write & %NAME% ! ^.txt`);
        const allowed = directory === owningFiles;
        if (!allowed) await writeFile(path, 'UNCHANGED');
        const result = await call({ MY_AGENT_TEST_WRITE: JSON.stringify({ path, content }) });
        expect(result.success, `${route} ${directory}: ${result.output}`).toBe(allowed);
        if (allowed) expect(result.output).toContain('WRITE_OK');
        else expect(result.output).toMatch(/WRITE_FAILED:(?:EPERM|EACCES)\b/u);
        expect(await readFile(path, 'utf8')).toBe(allowed ? content : 'UNCHANGED');
      }
    }
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('rejects reparses during fixture lease acquisition and releases earlier handles', async () => {
    const fixture = join(root, 'lease-reparse');
    const agent = join(fixture, 'home');
    const target = join(fixture, 'ordinary');
    await mkdir(agent, { recursive: true });
    await mkdir(join(target, 'files'), { recursive: true });
    await symlink(target, join(agent, 'work'), 'junction');
    await symlink(join(target, 'files'), join(agent, 'leaf'), 'junction');
    for (const [anchorPath, components] of [
      [fixture, ['home', 'work', 'files']],
      [fixture, ['home', 'leaf']],
      [join(agent, 'work', 'files'), []],
    ] as const) {
      await expect(acquireFixtureLease(anchorPath, components)).rejects.toThrow(/NTSTATUS 0xc000050b/u);
      for (const directory of [agent, fixture]) {
        const moved = `${directory}-renamed`;
        await rename(directory, moved);
        await rename(moved, directory);
      }
    }
  });

  it.skipIf(process.platform !== 'win32').each([
    'foreground', 'abort', 'background-kill', 'yield-cleanup', 'background-shutdown',
  ] as const)(
    'keeps fixture directory handles until MXC teardown: %s', async mode => {
      const fixture = join(root, `lease-${mode}`);
      const agent = join(fixture, 'home');
      const workspace = join(agent, 'work');
      const session = join(workspace, 'owner');
      const files = join(session, 'files');
      const directories = [fixture, agent, workspace, session, files];
      await mkdir(files, { recursive: true });
      await writeFile(join(files, 'lease-check.cjs'), [
        'const fs = require("node:fs");',
        'fs.writeFileSync("child.tmp", "inside");',
        'fs.renameSync("child.tmp", "child.txt");',
        'console.log(`READY:${process.pid}`);',
        'const timer = setInterval(() => {',
        '  if (fs.existsSync("finish")) { fs.unlinkSync("child.txt"); clearInterval(timer); }',
        '}, 25);',
      ].join('\n'));

      async function checkRenames(blocked: boolean) {
        for (const directory of directories) {
          const moved = `${directory}-renamed`;
          if (blocked) {
            await expect(rename(directory, moved), directory).rejects.toMatchObject({
              code: expect.stringMatching(/^(EACCES|EBUSY|EPERM)$/u),
            });
          } else {
            await rename(directory, moved);
            await rename(moved, directory);
          }
        }
      }

      const parent = new AbortController();
      const ctx = { ...context(parent.signal), sessionId: `${sessionId}-${mode}` };
      let lease: Awaited<ReturnType<typeof acquireFixtureLease>> | undefined;
      let native: ReturnType<CommandRunner> | undefined;
      let execution: ReturnType<ReturnType<typeof createExecTool>['execute']> | undefined;
      let output = '';
      try {
        lease = await acquireFixtureLease(fixture, ['home', 'work', 'owner', 'files']);
        await checkRenames(true);
        const runMxc = await createMxcCommandRunner(resolveSandboxConfig({ enabled: true, write: [files] }), agent);
        const exec = createExecTool(agent, options => {
          native = runMxc({
            ...options,
            onStdout(chunk) {
              output += chunk.text;
              options.onStdout?.(chunk);
            },
            onExit(result) {
              if (native?.control.released) lease?.release();
              options.onExit?.(result);
            },
          });
          return native;
        });
        const background = mode === 'background-kill' || mode === 'background-shutdown';
        const managed = background || mode === 'yield-cleanup';
        execution = exec.execute({
          command: 'node lease-check.cjs', cwd: files, timeout: 8,
          ...(background ? { background: true } : mode === 'yield-cleanup' ? { yieldMs: 25 } : {}),
        }, ctx);
        const handedOff = managed ? await execution : undefined;
        const runId = handedOff && /runId:\s*(\S+)/u.exec(handedOff.content)?.[1];
        if (managed) {
          expect(handedOff?.outcome, handedOff?.content).toBe('success');
          if (!runId) throw new Error('No managed lease fixture runId');
          parent.abort();
        }

        await expect.poll(() => output).toMatch(/READY:\d+\r?\n/u);
        const childPid = Number(/READY:(\d+)/u.exec(output)?.[1]);
        expect(process.kill(childPid, 0)).toBe(true);
        expect(await readFile(join(files, 'child.txt'), 'utf8')).toBe('inside');
        expect(native?.control.released).toBe(false);
        await checkRenames(true);

        if (mode === 'foreground') await writeFile(join(files, 'finish'), '');
        if (mode === 'abort') parent.abort();
        if (runId) {
          if (mode === 'background-kill') {
            const killed = await processTool.execute({ action: 'kill', runId }, ctx);
            expect(killed.outcome, killed.content).toBe('success');
          } else {
            if (mode === 'yield-cleanup') await processRegistry.cleanupSession(ctx.sessionId);
            else await processRegistry.shutdown();
            expect(processRegistry.get(runId, ctx.sessionId)).toBeUndefined();
          }
        }

        const result = await native?.completion;
        expect(result?.status, result?.output).toBe(mode === 'foreground' ? 'completed' : 'aborted');
        expect((await execution).outcome).toBe(mode === 'abort' ? 'failed' : 'success');
        expect(native?.control.released).toBe(true);
        expect(lease.released).toBe(true);
        expect(() => process.kill(childPid, 0)).toThrow();
        await checkRenames(false);
      } finally {
        parent.abort();
        await processRegistry.cleanupSession(ctx.sessionId);
        await execution;
        if (!native || native.control.released) lease?.release();
      }
    }, 20_000,
  );

  it('shares a scoped exchange between registered file tools and native exec only for the authorized call', async () => {
    const exchange = join(home, 'exchange');
    const sibling = join(home, 'private.txt');
    const input = join(exchange, 'input.txt');
    const output = join(exchange, 'output.txt');
    await mkdir(exchange);
    await writeFile(sibling, 'private');
    const config = resolveSandboxConfig({ enabled: true, write: [work] });
    const reads = await getSandboxDependencyReads();
    const baseline = createFilesystemPlan(config, reads)!;
    const scoped = await withScopedExchangeGrant(baseline, await bindDirectory(exchange));
    const scopedRunner = await createMxcCommandRunner(config, home, undefined, reads, scoped);
    const unit = createEnvironmentContribution({
      agentHome: home, execEnabled: true, processEnabled: false, webFetchEnabled: false,
      filesystemPlan: baseline,
      commandRunner: await createMxcCommandRunner(config, home, undefined, reads, baseline),
      scopedFilesystem: {
        async resolvePlan(ctx) { return ctx.sessionId === sessionId ? scoped : undefined; },
        async createCommandRunner() { return scopedRunner; },
      },
    });
    const candidate = resolveStagedRegistryCandidate({ providers: [], units: [stageRegistryUnit(unit)] });
    const { tools } = finalizeRegistrySnapshot({
      candidate, acceptedUnits: candidate.units, channelBindings: [], generation: 1,
    });
    const write = tools.resolve('write_file')!;
    const read = tools.resolve('read_file')!;
    const exec = tools.resolve('exec')!;
    const unrelated = { ...context(), sessionId: 'unrelated' };
    expect((await write.execute({ path: input, content: 'exchange' }, context())).outcome).toBe('success');
    expect((await read.execute({ path: sibling }, context())).outcome).toBe('failed');
    await writeFile(join(work, 'exchange.cjs'), [
      'const fs = require("node:fs");',
      'const assert = require("node:assert/strict");',
      `assert.throws(() => fs.readFileSync(${JSON.stringify(sibling)}));`,
      `fs.writeFileSync(${JSON.stringify(output)}, fs.readFileSync(${JSON.stringify(input)}));`,
    ].join('\n'));
    const command = { command: 'node exchange.cjs', cwd: work };
    const result = await exec.execute(command, context());
    expect(result.outcome, result.content).toBe('success');
    expect(await readFile(output, 'utf8')).toBe('exchange');
    expect((await read.execute({ path: output }, context())).content).toContain('exchange');
    expect((await read.execute({ path: output }, unrelated)).outcome).toBe('failed');
    expect((await exec.execute(command, unrelated)).outcome).toBe('failed');

    // Reuse the already-constructed runner to exercise the launch-time check.
    await rename(exchange, join(home, 'old-exchange'));
    await symlink(join(work, 'private'), exchange, process.platform === 'win32' ? 'junction' : 'dir');
    const stale = await exec.execute({ command: 'echo SHOULD_NOT_START', cwd: work }, context());
    expect(stale.outcome).toBe('failed');
    expect(stale.content).toContain('Cannot bind sandbox exchange directory');
    expect(stale.content).not.toContain('SHOULD_NOT_START');
  }, 10_000);

  it('preserves original cwd and denies nested data while providing ready private TEMP', async () => {
    await writeFile(join(work, 'check.cjs'), [
      'const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),assert=require("node:assert/strict");',
      'assert.equal(fs.readFileSync("allowed.txt","utf8"),"SYNTHETIC_ALLOWED");',
      `assert.throws(()=>fs.readFileSync("private/secret.txt"),{code:"${process.platform === 'win32' ? 'EPERM' : 'ENOENT'}"});`,
      `assert.throws(()=>fs.readFileSync("private-alias/secret.txt"),{code:"${process.platform === 'win32' ? 'EPERM' : 'ENOENT'}"});`,
      'fs.writeFileSync("generated.txt","SYNTHETIC_GENERATED");',
      'const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"node-data-"));',
      'console.log(JSON.stringify({cwd:process.cwd(),temporary}));',
    ].join('\n'));
    const result = await createExecTool(home, runner).execute({ command: 'node check.cjs', cwd: work }, context());
    expect(result.outcome).toBe('success');
    const output: unknown = JSON.parse(result.content.trim());
    if (typeof output !== 'object' || output === null || !('temporary' in output) || typeof output.temporary !== 'string') {
      throw new Error('Missing private TEMP result');
    }
    expect(output).toHaveProperty('cwd', work);
    await expect(stat(output.temporary)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(work, 'generated.txt'), 'utf8')).toBe('SYNTHETIC_GENERATED');
    expect(await readFile(join(work, 'private', 'secret.txt'), 'utf8')).toBe('SYNTHETIC_DENIED');
  }, 10_000);

  it.skipIf(process.platform !== 'linux')('does not hand off a bwrap launch that cannot reach the cwd', async () => {
    const result = await createExecTool(home, runner).execute({
      command: 'echo MUST_NOT_RUN', cwd: join(work, 'missing'), background: true,
    }, context());
    expect(result.outcome).toBe('failed');
    expect(result.content).not.toContain('runId:');
    expect(processRegistry.listVisible(sessionId)).toEqual([]);
  }, 10_000);

  it.skipIf(process.platform !== 'linux')('runs an ordinary offline npm task with ready private HOME/cache', async () => {
    await writeFile(join(work, 'package.json'), JSON.stringify({
      name: 'linux-mxc-fixture', private: true, scripts: { test: 'node home.cjs' },
    }));
    await writeFile(join(work, 'home.cjs'), [
      'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
      'fs.writeFileSync(path.join(os.homedir(),"marker.txt"),"SYNTHETIC_HOME");',
      'fs.writeFileSync(path.join(process.env.npm_config_cache,"cache-marker.txt"),"SYNTHETIC_CACHE");',
      'console.log("OFFLINE_NPM_PASSED");',
    ].join('\n'));
    const result = await createExecTool(home, runner).execute({
      command: 'npm run test --ignore-scripts --no-audit --no-fund', cwd: work,
    }, context());
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('OFFLINE_NPM_PASSED');
  }, 10_000);

  it('applies caller Node hooks only to the command and leaves fake frames as user output', async () => {
    const hook = join(work, 'hook.cjs');
    await writeFile(hook, [
      'require("node:fs").writeFileSync("hook-observation.json",JSON.stringify({entry:process.argv[1]}));',
      'console.log(JSON.stringify({type:"started",pid:999999}));',
    ].join('\n'));
    const result = await createExecTool(home, runner).execute({
      command: 'node check.cjs', cwd: work,
      env: { NODE_OPTIONS: `--require=${JSON.stringify(hook)}` },
    }, context());
    expect(result.outcome).toBe('success');
    expect(result.content).toContain('"pid":999999');
    const observation: unknown = JSON.parse(await readFile(join(work, 'hook-observation.json'), 'utf8'));
    expect(observation).toEqual({ entry: join(work, 'check.cjs') });
  }, 10_000);

  it('hands off background ownership and kills the native tree through Process Tool', async () => {
    const parent = new AbortController();
    const ctx = context(parent.signal);
    const result = await createExecTool(home, runner).execute({
      command: 'node wait.cjs', cwd: work, background: true,
    }, ctx);
    expect(result.outcome).toBe('success');
    const id = /runId:\s*(\S+)/u.exec(result.content)?.[1];
    if (!id) throw new Error('No managed sandbox runId');
    parent.abort();
    await expect.poll(async () => (await processTool.execute({ action: 'log', runId: id }, ctx)).content).toContain('READY');
    const killed = await processTool.execute({ action: 'kill', runId: id }, ctx);
    expect(killed.outcome).toBe('success');
    expect(killed.content).toContain('status: aborted');
  }, 10_000);

  it('settles timeout without publishing a running foreground resource', async () => {
    const result = await createExecTool(home, runner).execute({
      command: 'node wait.cjs', cwd: work, timeout: 1,
    }, context());
    expect(result.outcome).toBe('failed');
    expect(result.content).toContain('timed out after 1 seconds');
  }, 10_000);

  it('yields an owned sandbox and converges Session cleanup after handoff', async () => {
    const parent = new AbortController();
    const ctx = context(parent.signal);
    const result = await createExecTool(home, runner).execute({
      command: 'node wait.cjs', cwd: work, yieldMs: 25,
    }, ctx);
    expect(result.outcome).toBe('success');
    const id = /runId:\s*(\S+)/u.exec(result.content)?.[1];
    if (!id) throw new Error('No yielded sandbox runId');
    const record = processRegistry.get(id, sessionId);
    if (!record?.pid) throw new Error('No owned Shell PID');
    if (process.platform === 'linux') {
      const command = await readFile(`/proc/${record.pid}/comm`, 'utf8');
      expect(command.trim()).toBe('bwrap');
    }
    parent.abort();
    await processRegistry.cleanupSession(sessionId);
    expect(processRegistry.get(id, sessionId)).toBeUndefined();
    expect(() => process.kill(record.pid!, 0)).toThrow();
  }, 10_000);

  it.each(['none', 'outbound', 'outbound-and-loopback'] as const)('enforces %s host-loopback access with a reachable outside-sandbox control', async network => {
    if (process.platform === 'linux' && (network === 'outbound-and-loopback'
      || (network === 'outbound' && getPlatformSupport().bubblewrapNetwork?.proxyEnforcement !== 'supported'))) {
      await expect(createMxcCommandRunner(resolveSandboxConfig({ enabled: true, network, write: [work] }), home))
        .rejects.toThrow(network === 'outbound-and-loopback' ? 'does not support' : 'networking is unavailable');
      return;
    }
    const networkRunner = await createMxcCommandRunner(resolveSandboxConfig({
      enabled: true, network, write: [work],
    }), home);
    let received = '';
    const server = createServer(socket => socket.on('data', bytes => { received += bytes.toString(); }));
    await new Promise<void>((yes, no) => {
      server.once('error', no);
      server.listen(0, '127.0.0.1', yes);
    });
    try {
      const address = server.address();
      if (typeof address !== 'object' || address === null) throw new Error('No test listener');
      await new Promise<void>((yes, no) => {
        const control = createConnection({ host: '127.0.0.1', port: address.port });
        control.once('error', no);
        control.once('connect', () => control.end('CONTROL', yes));
      });
      await expect.poll(() => received).toContain('CONTROL');
      await writeFile(join(work, 'network.cjs'), [
        `const socket=require("node:net").createConnection({host:"127.0.0.1",port:${address.port}});`,
        'const timer=setTimeout(()=>{socket.destroy();console.log("DENIED_TIMEOUT")},1000);',
        'socket.once("error",()=>{clearTimeout(timer);console.log("DENIED_ERROR")});',
        'socket.once("connect",()=>{clearTimeout(timer);socket.end("SANDBOX_CONNECTED");console.log("CONNECTED")});',
      ].join('\n'));
      const result = await createExecTool(home, networkRunner).execute({ command: 'node network.cjs', cwd: work }, context());
      expect(result.outcome).toBe('success');
      if (network === 'outbound-and-loopback') {
        expect(result.content).toContain('CONNECTED');
        await expect.poll(() => received).toContain('SANDBOX_CONNECTED');
      } else {
        expect(result.content).toContain('DENIED_');
        expect(received).not.toContain('SANDBOX_CONNECTED');
      }
    } finally {
      await new Promise<void>(yes => server.close(() => yes()));
    }
  }, 10_000);

  it.skipIf(process.env.MY_AGENT_TEST_MXC_NETWORK !== '1')(
    'allows public HTTPS and online npm without relaxing denied file access', async () => {
      const networkRunner = await createMxcCommandRunner(resolveSandboxConfig({
        enabled: true, network: 'outbound', write: [work], deny: [join(work, 'private')],
      }), home);
      await writeFile(join(work, 'outbound.cjs'), [
        'const assert=require("node:assert/strict"),fs=require("node:fs");',
        'assert.equal(process.env.npm_config_offline,"false");',
        `assert.throws(()=>fs.readFileSync("private/secret.txt"),{code:"${process.platform === 'win32' ? 'EPERM' : 'ENOENT'}"});`,
        'const request=require("node:https").get("https://example.com/",response=>{',
        'response.resume();response.once("end",()=>{assert.equal(response.statusCode,200);console.log("OUTBOUND_HTTPS_OK")});',
        '});',
        'request.setTimeout(8000,()=>request.destroy(new Error("HTTPS timeout")));',
        'request.once("error",error=>{console.error(error.message);process.exitCode=1});',
      ].join('\n'));
      const result = await createExecTool(home, networkRunner).execute({
        command: 'node outbound.cjs && npm config get offline', cwd: work, timeout: 15,
      }, context());
      expect(result.outcome).toBe('success');
      expect(result.content).toContain('OUTBOUND_HTTPS_OK');
      expect(result.content).toMatch(/\bfalse\b/u);
    }, 20_000,
  );
});
