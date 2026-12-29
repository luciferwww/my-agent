import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { Logger } from '../../../../../platform/logger/index.js';
import type { CommandRunOutcome, CommandRunner, OutputChunk, RunCommandOptions } from '../exec-types.js';
import { BOOTSTRAP_FRAME_BYTES, BOOTSTRAP_REQUEST_BYTES, ROOT_VARIABLE, validateCommandEnvironment } from './bootstrap.js';
import type { SandboxConfig } from './config.js';
import {
  assertPlanExecTemp, assertPlanPaths, execTempGrantRoot,
  filesystemPathKey, type FilesystemPlan,
} from '../../common/filesystem-plan.js';
import { canGrantSessionFiles } from '../../common/session-files-grant.js';
import { filesystemPlanForCommand } from '../../common/command-plan.js';
import { canonicalPath, canonicalPathIfInspectable, containsPath } from '../../common/filesystem-policy.js';
import { bootstrapPath, getSandboxDependencyReads } from './dependencies.js';
import { isWindowsVolumeSystemFile } from './platform-policy.js';

interface SandboxProcess {
  readonly id: number;
  readonly standardInput: Writable | null;
  readonly standardOutput: Readable | null;
  readonly standardError: Readable | null;
  wait(): Promise<{ exitCode: number; timedOut: boolean }>;
  kill(): void;
  dispose(): void;
}

interface SandboxSdk {
  getPlatformSupport(): {
    isSupported: boolean;
    reason?: string;
    availableMethods: readonly string[];
    unavailableReasons?: { bubblewrap?: string };
    bubblewrapNetwork?: { proxyEnforcement: 'supported' | 'unsupported'; warnings: readonly string[] };
  };
  probe(request?: ContainerRequest): {
    tier?: string;
    error?: string;
    probes: { baseContainerSupportsDenyPaths: boolean; baseContainerSupportsEnumeratePaths: boolean };
  };
  spawn(request: ContainerRequest): Promise<SandboxProcess>;
}

const log = Logger.get('ExecSandbox');

function contains(root: string, path: string): boolean {
  const target = relative(root, path);
  return !isAbsolute(target) && target !== '..' && !target.startsWith(`..${sep}`);
}

/**
 * The Session files write root is granted by path for one launch. It must be the exact
 * `work/<sessionId>/files` shape under the canonical Agent Home with no link, junction or
 * other reparse point on any component, so a concurrent rename cannot redirect the grant.
 */
async function resolveSessionFilesRoot(
  canonicalHome: string,
  sessionId: string,
): Promise<{ root: string } | { reason: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(sessionId)) {
    return { reason: 'the Session identifier is not a valid directory name' };
  }
  let root = canonicalHome;
  for (const name of ['work', sessionId, 'files']) {
    root = join(root, name);
    const entry = await lstat(root).catch(() => undefined);
    if (!entry) return { reason: 'the Session files directory is absent' };
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      return { reason: 'the Session files path contains a link or is not a directory' };
    }
  }
  return { root };
}

function isHardProtected(root: string, plan: FilesystemPlan): boolean {
  const key = filesystemPathKey(root, plan.platform);
  return plan.hardDenied.some(denied =>
    containsPath(filesystemPathKey(denied, plan.platform), key));
}

async function projectFilesystem(plan: FilesystemPlan): Promise<{
  readonly readonlyRoots: string[];
  readonly readonlyKeys: Set<string>;
  readonly readwriteRoots: string[];
  readonly readwriteKeys: Set<string>;
}> {
  const readonlyKeys = new Set<string>();
  const readonlyRoots: string[] = [];
  for (const grant of plan.grants) {
    if (grant.access !== 'read' || isHardProtected(grant.root, plan)) continue;
    const canonical = await canonicalPath(grant.root);
    const key = filesystemPathKey(canonical, plan.platform);
    if (readonlyKeys.has(key)) continue;
    readonlyKeys.add(key);
    readonlyRoots.push(grant.root);
  }
  const readwriteRoots: string[] = [];
  const readwriteKeys = new Set<string>();
  for (const grant of plan.grants) {
    if (grant.access !== 'write' || isHardProtected(grant.root, plan)) continue;
    const canonical = await canonicalPath(grant.root);
    const key = filesystemPathKey(canonical, plan.platform);
    // MXC rejects a root that is both read-only and read-write; the plan is read-only there.
    if (readonlyKeys.has(key) || readwriteKeys.has(key)) continue;
    readwriteKeys.add(key);
    readwriteRoots.push(grant.root);
  }
  return { readonlyRoots, readonlyKeys, readwriteRoots, readwriteKeys };
}

function networkPolicy(mode: SandboxConfig['network']): NonNullable<ContainerRequest['network']> {
  return {
    egress: { default: mode === 'none' ? 'deny' : 'allow' },
    ingress: { default: 'deny', hostLoopback: mode === 'outbound-and-loopback' ? 'allow' : 'deny' },
  };
}

function environment(root: string, network: SandboxConfig['network'], temp: string) {
  if (process.platform === 'linux') {
    return {
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
      SHELL: '/bin/sh',
      HOME: join(root, 'home'),
      TMPDIR: temp,
      npm_config_cache: join(root, 'npm-cache'),
      npm_config_offline: network === 'none' ? 'true' : 'false',
      npm_config_update_notifier: 'false',
      [ROOT_VARIABLE]: root,
    };
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is unavailable');
  const comSpec = process.env.ComSpec ?? join(systemRoot, 'System32', 'cmd.exe');
  if (!isAbsolute(comSpec)) throw new Error('Windows ComSpec must be absolute');
  // LOCALAPPDATA must stay on the owned root: the backend anchors its TEMP rewrite on it, and the
  // trusted bootstrap replaces the rewritten value with the shared directory for user code.
  return {
    SystemRoot: systemRoot,
    SystemDrive: process.env.SystemDrive ?? 'C:',
    ComSpec: comSpec,
    PATH: `${dirname(process.execPath)};${process.env.PATH ?? join(systemRoot, 'System32')}`,
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    npm_config_offline: network === 'none' ? 'true' : 'false',
    [ROOT_VARIABLE]: root,
  };
}

export async function createMxcCommandRunner(
  config: SandboxConfig,
  agentHome: string,
  loadSdk: () => Promise<SandboxSdk> = async () => import('@microsoft/mxc-sdk/v1'),
  dependencyReads?: readonly string[],
): Promise<CommandRunner> {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    throw new Error('Exec sandbox requires supported Windows BaseContainer or Linux bubblewrap');
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major !== 24 || minor === undefined || minor < 21) {
    throw new Error('Exec sandbox requires Node 24.21 or later within Node 24 LTS');
  }
  if (process.platform === 'linux' && config.network === 'outbound-and-loopback') {
    throw new Error('Linux MXC does not support agents.sandbox.network=outbound-and-loopback');
  }
  const sdk = await loadSdk();
  if (process.platform === 'win32') {
    const support = sdk.probe({
      command: process.execPath, network: networkPolicy(config.network),
      containment: { type: 'processcontainer' },
    });
    if (support.tier !== 'base-container' || !support.probes.baseContainerSupportsEnumeratePaths
      || ((config.deny.length > 0 || config.mode === 'permissive')
        && !support.probes.baseContainerSupportsDenyPaths)) {
      throw new Error(`Exec sandbox is unavailable: ${support.error ?? 'required native capabilities are missing'}`);
    }
  } else {
    const support = sdk.getPlatformSupport();
    if (!support.isSupported || !support.availableMethods.includes('bubblewrap')) {
      throw new Error(`Exec sandbox is unavailable: ${support.unavailableReasons?.bubblewrap
        ?? support.reason ?? 'Linux bubblewrap is unavailable'}`);
    }
    // Direct egress and proxy egress require the same private-namespace network tools in MXC 1.1.0.
    if (config.network === 'outbound' && support.bubblewrapNetwork?.proxyEnforcement !== 'supported') {
      throw new Error(`Linux sandbox outbound networking is unavailable: ${
        support.bubblewrapNetwork?.warnings.join('; ') || 'required private-network tools are unavailable'}`);
    }
    const hostTemp = await realpath('/tmp');
    for (const path of [...config.read, ...config.write, ...config.deny]) {
      let target: string;
      try {
        target = await realpath(path);
      } catch (error) {
        // The SDK still validates missing policy targets; no permission is added here.
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
        throw error;
      }
      // Reject host /tmp and its ancestors only: a granted subdirectory is bound into the
      // namespace-private /tmp, while shadowing the root would expose the whole host temp tree.
      if (contains(target, hostTemp)) {
        throw new Error(`Linux sandbox policy conflicts with private /tmp: ${path}`);
      }
    }
  }
  const reads = [...dependencyReads ?? await getSandboxDependencyReads()];
  const temporaryBase = await realpath(tmpdir());
  const canonicalHome = await realpath(agentHome);
  if (contains(canonicalHome, temporaryBase)) throw new Error('Sandbox temporary base must be outside Agent Home');
  if (config.network === 'outbound-and-loopback') {
    log.warn('Sandbox host loopback access is enabled; commands and dependencies can reach local services that may trust localhost. Host-loopback access is bidirectional.');
  }
  return options => runSandboxCommand(
    sdk, config, reads, temporaryBase, canonicalHome, options,
  );
}

function runSandboxCommand(
  sdk: SandboxSdk,
  config: SandboxConfig,
  reads: readonly string[],
  temporaryBase: string,
  canonicalHome: string,
  options: RunCommandOptions,
) {
  let native: SandboxProcess | undefined;
  let nativeWait: ReturnType<SandboxProcess['wait']> | undefined;
  let outputWaits: Promise<void>[] = [];
  const streams: Readable[] = [];
  let root: string | undefined;
  let released = false;
  let nativeExitObserved = false;
  let stopRequested = false;
  let commandStarted = false;
  let failure: Error | undefined;
  const canceled = new Error('Sandbox startup was canceled');
  let startedSettled = false;
  let resolveStarted!: (pid: number) => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<number>((yes, no) => { resolveStarted = yes; rejectStarted = no; });
  // Callers observing completion do not need to consume the separate readiness rejection.
  void started.catch(() => undefined);
  let resolveCompletion!: (value: CommandRunOutcome) => void;
  const completion = new Promise<CommandRunOutcome>(yes => { resolveCompletion = yes; });

  function stop(): void {
    if (nativeExitObserved || released) return;
    stopRequested = true;
    native?.kill();
  }
  const onAbort = () => {
    try {
      stop();
    } catch {
      failure = new Error('Sandbox process termination failed');
      log.error('Sandbox process termination failed');
    }
  };
  if (options.signal?.aborted) stopRequested = true;
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  function rejectStart(error: Error) {
    if (startedSettled) return;
    startedSettled = true;
    rejectStarted(error);
  }
  function push(stream: 'stdout' | 'stderr', text: string) {
    if (!text) return;
    const chunk: OutputChunk = { stream, text, timestamp: Date.now() };
    (stream === 'stdout' ? options.onStdout : options.onStderr)?.(chunk);
  }
  function watch(stream: Readable | null, kind: 'stdout' | 'stderr'): Promise<void> {
    if (!stream) return Promise.reject(new Error(`Sandbox ${kind} is unavailable`));
    streams.push(stream);
    const decoder = new StringDecoder('utf8');
    let header = Buffer.alloc(0);
    let parsed = kind === 'stderr';
    return new Promise<void>((yes, no) => {
      let finished = false;
      const failed = (error: Error) => {
        if (finished) return;
        finished = true;
        failure = error;
        rejectStart(error);
        try { native?.kill(); } catch { log.error('Sandbox stream failure cleanup remains unconfirmed'); }
        no(error);
      };
      stream.on('data', (chunk: unknown) => {
        if (finished) return;
        try {
          if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') throw new Error('Invalid sandbox output chunk');
          let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!parsed) {
            header = Buffer.concat([header, bytes]);
            const newline = header.indexOf(10);
            if (newline < 0) {
              if (header.length > BOOTSTRAP_FRAME_BYTES) throw new Error('Sandbox startup frame exceeds 4 KiB');
              return;
            }
            if (newline > BOOTSTRAP_FRAME_BYTES) throw new Error('Sandbox startup frame exceeds 4 KiB');
            let frame: unknown;
            try { frame = JSON.parse(header.subarray(0, newline).toString('utf8')); }
            catch { throw new Error('Invalid sandbox startup frame'); }
            if (typeof frame !== 'object' || frame === null || !('type' in frame)) throw new Error('Invalid sandbox startup frame');
            if (frame.type === 'failed') {
              if (stopRequested) {
                parsed = true;
                rejectStart(canceled);
                return;
              }
              throw new Error('message' in frame && typeof frame.message === 'string'
                ? frame.message : 'Sandbox command could not start');
            }
            if (frame.type !== 'started' || !('pid' in frame) || typeof frame.pid !== 'number'
              || !Number.isSafeInteger(frame.pid) || frame.pid <= 0) throw new Error('Invalid sandbox startup PID');
            parsed = true;
            // A native chunk can contain both the frame and large user output; cap only the frame.
            bytes = header.subarray(newline + 1);
            header = Buffer.alloc(0);
            if (stopRequested) rejectStart(canceled);
            else {
              // Linux reports namespace PIDs; only the SDK root is a meaningful host process ID.
              const pid = process.platform === 'linux' ? native?.id : frame.pid;
              if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
                throw new Error('Sandbox host process ID is unavailable');
              }
              options.onSpawn?.(pid);
              commandStarted = true;
              startedSettled = true;
              resolveStarted(pid);
            }
          }
          push(kind, decoder.write(bytes));
        } catch (error) {
          failed(error instanceof Error ? error : new Error('Sandbox output failed'));
        }
      });
      stream.once('error', error => {
        failed(error);
      });
      stream.once('end', () => {
        if (finished) return;
        if (!parsed && stopRequested) {
          rejectStart(canceled);
          finished = true;
          yes();
        } else if (!parsed) {
          const error = new Error('Sandbox ended without command readiness');
          rejectStart(error);
          finished = true;
          no(error);
        } else {
          try {
            push(kind, decoder.end());
            finished = true;
            yes();
          } catch (error) {
            failed(error instanceof Error ? error : new Error('Sandbox output failed'));
          }
        }
      });
      stream.once('close', () => {
        if (finished) return;
        if (stopRequested || failure) {
          finished = true;
          yes();
        } else failed(new Error(`Sandbox ${kind} closed before output completion`));
      });
    });
  }

  // The Tool installs the control in its lifecycle owner before native work begins.
  const attempt = Promise.resolve().then(async () => {
      let exitCode: number | undefined;
      try {
        if (stopRequested) {
          released = true;
          throw canceled;
        }
        if (!isAbsolute(options.cwd) || options.cwd.includes('\0')
          || (process.platform === 'win32' && !/^[a-z]:\\/iu.test(options.cwd))) {
          throw new Error('Sandbox cwd must be an absolute path in the execution OS');
        }
        const plan = filesystemPlanForCommand(options);
        if (!plan) throw new Error('Sandbox command requires an effective filesystem plan');
        assertPlanPaths(plan, reads);
        const execTemp = execTempGrantRoot(plan);
        if (!execTemp) throw new Error('Shared exec temporary directory is not authorized');
        assertPlanExecTemp(plan, execTemp);
        const { readonlyRoots, readonlyKeys, readwriteRoots, readwriteKeys } = await projectFilesystem(plan);
        const userEnvironment = validateCommandEnvironment(options.env);
        let sessionFilesRoot: string | undefined;
        if (options.sessionFilesSessionId) {
          const grant = await resolveSessionFilesRoot(canonicalHome, options.sessionFilesSessionId);
          if (stopRequested) throw canceled;
          if ('reason' in grant) {
            options.onSessionFilesWithheld?.(grant.reason);
          } else if (!await canGrantSessionFiles(plan, grant.root, canonicalHome)) {
            options.onSessionFilesWithheld?.('Sandbox policy restricts the Session files path');
          } else if (!readwriteKeys.has(filesystemPathKey(grant.root, plan.platform))) {
            sessionFilesRoot = grant.root;
          }
        }
        root = await mkdtemp(join(temporaryBase, 'my-agent-exec-'));
        assertPlanPaths(plan, [root]);
        if (process.platform === 'linux') {
          await Promise.all([mkdir(join(root, 'home')), mkdir(join(root, 'npm-cache'))]);
        }
        const readwritePaths = [root, ...readwriteRoots, ...(sessionFilesRoot ? [sessionFilesRoot] : [])];
        const deniedPaths = new Set(plan.denied);
        const grantPaths = [...readonlyRoots, ...readwritePaths, ...readonlyKeys, ...readwriteKeys];
        for (const path of plan.hardDenied) {
          if (process.platform === 'win32' && isWindowsVolumeSystemFile(path)) {
            // MXC can reject these locked files as deny targets. Resolve the volume, not the file.
            const canonical = await canonicalPathIfInspectable(path, false);
            if (canonical && !grantPaths.some(grant => containsPath(grant, path) || containsPath(grant, canonical))) continue;
          }
          deniedPaths.add(path);
        }
        const envelope = JSON.stringify({ command: options.command, root, temp: execTemp, environment: userEnvironment });
        if (Buffer.byteLength(envelope) > BOOTSTRAP_REQUEST_BYTES) throw new Error('Sandbox request exceeds 64 KiB');
        const linuxQuote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
        const request: ContainerRequest = {
          command: process.platform === 'win32'
            ? `"${process.execPath}" "${bootstrapPath}"`
            : `${linuxQuote(process.execPath)} ${linuxQuote(bootstrapPath)}`,
          workingDirectory: options.cwd,
          environment: environment(root, config.network, execTemp),
          inheritDefaultEnvironment: false,
          filesystem: {
            readonlyPaths: [...readonlyRoots],
            readwritePaths,
            deniedPaths: [...deniedPaths],
          },
          network: networkPolicy(config.network),
          ...(process.platform === 'win32' ? {
            ui: { disable: false, clipboard: 'none' as const, allowInputInjection: false },
            containment: { type: 'processcontainer' as const, config: {
              filesystem: { enumeratePaths: [...new Set([
                process.execPath, bootstrapPath, options.cwd, root,
                ...plan.grants.map(grant => grant.root),
              ].map(path => resolve(path).slice(0, 3)))] },
              ui: { isolation: 'container' as const, desktopSystemControl: false, systemSettings: 'none', ime: false },
            } },
          } : { containment: { type: 'bubblewrap' as const } }),
        };
        if (process.platform === 'win32') {
          const probe = sdk.probe(request);
          if (probe.tier !== 'base-container') throw new Error(`Sandbox request is unsupported: ${probe.error ?? 'native policy unavailable'}`);
        }
        if (stopRequested) throw canceled;
        native = await sdk.spawn(request);
        const input = native.standardInput;
        if (!input) throw new Error('Sandbox stdin is unavailable');
        const stdout = watch(native.standardOutput, 'stdout');
        const stderr = watch(native.standardError, 'stderr');
        outputWaits = [stdout, stderr];
        nativeWait = native.wait().then(result => {
          nativeExitObserved = true;
          return result;
        });
        input.once('error', error => {
          if (!released && !stopRequested) {
            failure = error;
            rejectStart(error);
            try { native?.kill(); } catch { log.error('Sandbox stdin failure cleanup remains unconfirmed'); }
          }
        });
        if (stopRequested) {
          rejectStart(canceled);
          native.kill();
          input.end();
        } else input.end(envelope);
        const [result] = await Promise.all([nativeWait, stdout, stderr]);
        exitCode = result.exitCode;
      } catch (error) {
        if (error !== canceled) failure ??= error instanceof Error ? error : new Error('Sandbox execution failed');
        rejectStart(failure ?? canceled);
        if (native) {
          try {
            if (!nativeExitObserved) native.kill();
            nativeWait ??= native.wait();
            const result = await nativeWait;
            exitCode = result.exitCode;
            nativeExitObserved = true;
          } catch {
            log.error('Sandbox native cleanup remains unconfirmed');
          }
        }
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
        if (failure) {
          for (const stream of streams) stream.destroy();
          await Promise.allSettled(outputWaits);
        }
        // A failed wait/free leaves the private root in place for shutdown.
        if (!native || nativeExitObserved) {
          try {
            native?.dispose();
            if (root) await rm(root, { recursive: true, force: true });
            released = true;
          } catch {
            log.error('Sandbox resource cleanup remains unconfirmed');
          }
        }
      }
      // Leave completion pending when native exit is unknown; Host grace and Registry cleanup still own it.
      if (!native || nativeExitObserved) {
        let status: CommandRunOutcome['status'] = failure ? 'failed'
          : commandStarted && exitCode === 0 ? 'completed'
          : stopRequested ? 'aborted'
          : exitCode !== 0 ? 'failed' : 'completed';
        let errorMessage = failure?.message;
        rejectStart(new Error(errorMessage ?? 'Sandbox ended before command readiness'));
        try {
          options.onExit?.({ status, exitCode, errorMessage });
        } catch {
          status = 'failed';
          errorMessage = 'Sandbox terminal observer failed';
          log.error(errorMessage);
        }
        resolveCompletion({ status, exitCode, errorMessage });
      }
  });
  return {
    started, completion,
    control: {
      get released() { return released; },
      async terminate() {
        stop();
        await attempt;
        if (!released) throw new Error('Sandbox cleanup remains unconfirmed');
      },
    },
  };
}
