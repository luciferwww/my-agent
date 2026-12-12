# Spike Results: MXC Temporary Directory Control

> Status: Completed (evidence only)
> Executed: 2026-12-12
> Environment: Windows 11; Node 24.21.0; `@microsoft/mxc-sdk` 1.1.0. Windows BaseContainer tier (`probe.tier = base-container`), host temp `C:\Users\blue_\AppData\Local\Temp`. Ubuntu 24.04 WSL (`bubblewrap 0.9.0`, `getPlatformSupport().isSupported = true`, method `bubblewrap`), host temp `/tmp`.
> Owner: Project owner
> Authority: Evidence only

## Process note

These observations were collected before an accepted Spike Specification
existed, so they do not satisfy the Spike gate as written in the Development
Workflow. The owner chose to record the existing observations instead of
re-running them under a Specification. They are evidence for
[ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) and do not authorize production work.

## Question and hypothesis

Question: can a sandboxed command be given a host-visible temporary directory
without moving the per-Exec private root, and what does MXC do to `TEMP`?

Hypotheses under test:

1. A `TEMP` value supplied in the container request reaches the command.
2. A path granted as a writable root outside the owned root accepts writes.
3. The container's read boundary and write boundary behave the same way.

## Method actually executed

Disposable scripts, all deleted afterwards. Each case built a request with
`inheritDefaultEnvironment: false`, `containment: { type: 'processcontainer' }`,
a controlled `environment` (`SystemRoot`, `SystemDrive`, `ComSpec`, `PATHEXT`,
`PATH`, `TEMP`, `TMP`, `LOCALAPPDATA`, `USERPROFILE`, `HOME`, and the reserved
root variable), an owned root created with `mkdtemp` under the host temp base,
and explicit `readwritePaths` / `readonlyPaths`. Probes ran as the container's
direct child, or as a grandchild spawned by a shim that emulates the trusted
bootstrap, and reported environment values plus the outcome of real writes.
`probe()` was called before every run; scripts were placed inside a granted
directory so Node could resolve its own module configuration.

The Linux cases (R11–R14) ran in an Ubuntu 24.04 WSL distribution with
`bubblewrap 0.9.0` and Node 24.21.0, using the same request shape with
`containment: { type: 'bubblewrap' }` and no `ui`/`containment.config`. Each case
granted the interpreter directory read-only, then varied only the grant for the
temporary directory and the supplied `TMPDIR`: the private `/tmp` alone, a
granted directory outside `/tmp`, a granted subdirectory of `/tmp`, and the same
subdirectory without a grant. Writes and host visibility were checked from the
host process after the sandbox exited.

## Evidence

| ID | Observation | Result |
| --- | --- | --- |
| R1 | `TEMP` supplied as the owned root, as a child of host temp, and as an unrelated fixed directory | Child always observed `<inherited LOCALAPPDATA>\Packages\sandbox.{GUID}\AC\Temp`; the supplied value never reached the child |
| R2 | The rewritten directory's existence | Absent. Writes failed with `ENOENT`, so creating it is still required |
| R3 | Rewrite target after supplying a different `LOCALAPPDATA` | Moved with `LOCALAPPDATA`, confirming the redirect anchors on the inherited value |
| R4 | `cmd.exe` spawned by a shim that set `TEMP` to a host-temp child | `TEMPVAL` equalled the shim's value; `> %TEMP%\child.txt` succeeded; the host observed `child.txt` |
| R5 | Same shim with `TEMP` set to an unrelated fixed directory | Identical: value preserved, write succeeded, host observed the file |
| R6 | Write to a granted read-write path outside the owned root | Succeeded; host observed the new file |
| R7 | Write to the same path with no grant | `EPERM: operation not permitted`; host observed nothing |
| R8 | Write to the same path under a read-only grant | `EPERM`; reading was still permitted |
| R9 | Read file contents outside every grant | `EPERM`, while listing the same directory succeeded and returned entry names |
| R10 | Grandchild executable outside every grant | Spawn failed with `ENOENT`, so a child process needs its executable readable |
| R11 | Linux: `TMPDIR=/tmp`, no grant for the program directory | Command failed with `not found` until the executable directory was granted read-only |
| R12 | Linux: `TMPDIR=/tmp` (`R12a`), and `TMPDIR` set to a granted directory outside `/tmp` (`R12b`) | `/tmp` writes succeeded but the host saw nothing; the granted outside directory kept the supplied value, accepted writes, and the host saw the file after exit |
| R13 | Linux: `TMPDIR` set to a granted subdirectory of host `/tmp` | Value preserved, writes succeeded, host saw the file; inside the sandbox `/tmp` listed only that subdirectory, so the rest of `/tmp` stayed namespace-private |
| R14 | Linux: same `/tmp` subdirectory without a grant | Writes failed with `ENOENT` and the directory did not appear in `/tmp`; nothing reached the host |

## Findings

Observed facts:

- The container's inherited `TEMP`/`TMP` are unconditionally rewritten, and the
  rewritten directory is not created.
- The rewrite is anchored on the inherited `LOCALAPPDATA`.
- Values set by the trusted bootstrap for its own child are preserved; MXC does
  not rewrite descendants.
- Granted paths outside the owned root are enforced as granted: read-write
  permits writes, read-only denies them, ungranted denies them.
- Content reads outside grants are denied, but directory enumeration is not.
- On Linux, granted paths inside host `/tmp` are bound into the private `/tmp`
  view and written through to the host, while the rest of `/tmp` stays private.
- An ungranted path fails with `EPERM` on Windows but simply does not exist on
  Linux.

Inference, not directly observed:

- Therefore a host-visible temporary directory must be delivered by the
  bootstrap, not by the container request environment, and it must be present in
  the writable-root list to be usable.
- The same `<host temp>/my-agent-tmp` location is usable on both platforms. The
  existing "policy must not overlap host `/tmp`" guard already refuses only the
  host `/tmp` root and its ancestors, so it does not block the granted
  subdirectory and needs no behavior change. Granting `/tmp` itself stays
  rejected and was not attempted.

## Hypothesis assessment

1. Supported, with the correction that the container request cannot set it: only
   the bootstrap can.
2. Supported.
3. Not supported. Read and write boundaries differ; file contents are protected,
   directory entry names are not.

## Limitations

- Bounded to Windows BaseContainer and Linux bubblewrap 0.9.0 under WSL, Node
  24.21.0 and SDK 1.1.0. The repository's own Linux validation images were not
  used.
- The bootstrap was emulated in-process, not by running the production
  `bootstrap.ts` and the production runner end to end.
- On Linux the program itself had to be readable, so the observation required a
  read-only grant for the executable directory; the production launcher passes
  bootstrap and dependency reads instead.
- No observation covers concurrency between two live sandboxes sharing the same
  grant, or repeated command execution within one grant.
- No observation covers deny rules, aliasing, or reparse points for the shared
  directory.
- Granting host `/tmp` itself on Linux was not attempted, so the recorded
  subdirectory results do not extend to replacing the `/tmp` root.
- Directory enumeration outside grants was observed once and is recorded as a
  limitation, not as a designed property.

## Decision impact

Informs [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) (fixed shared temporary directory on
both platforms, delivered by the bootstrap, plan grant with an `exec-temp`
source) and the contract revision in [specification.md](specification.md). The implementation is
validated, but the revision stays pending until the owner accepts this
decision; it is not accepted architecture before that.

## Follow-up

- Confirm the recorded evidence is accepted in place of a Spike Specification.
- Completed during implementation: the production bootstrap and runner were
  re-verified instead of a shim, and deny precedence for the shared directory is
  covered by a focused test.
- Remaining gap: granting host `/tmp` itself on Linux stays untested, so the
  `/tmp` root remains rejected by the guard.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
