# Windows MXC Default Policy Shape Spike

> Status: Completed — bounded evidence collected; owner accepted immediate-child snapshot expansion
> Date: 2026-12-19
> Owner: Project owner
> Decision unlocked: Whether MXC 1.1.0 Windows BaseContainer can enforce the policy shapes required by [Sandbox Enabled Defaults](design.md)
> Authority: Non-authoritative experiment specification; authorizes evidence collection only

The owner approved starting the minimal Windows path/MXC capability spike on
2026-12-19. This draft design remains non-authoritative and no production
implementation is authorized by this Spike. Evidence was collected and
recorded in [Spike Results](spike-results.md); the hypothesis was not supported
for the drive-root read baseline, and the owner accepted immediate-child
snapshot expansion as the Windows volume-root mechanism.

## Decision question

Can the public MXC Node SDK 1.1.0 `ContainerRequest.filesystem`
(`readonlyPaths`, `readwritePaths`, `deniedPaths`) on Windows
BaseContainer accept and enforce the shapes assumed by the locked Sandbox
Enabled Defaults design: a fixed-drive read root with more-specific writable
children, hard deny carve-outs under read or writable roots, a readable but
write-blocked `.git` carve-out under a writable root, and a Runtime-authored
writable child beneath an otherwise read-only or denied ancestor?

## Falsifiable hypothesis

On the test Windows host, BaseContainer accepts (`probe().tier ===
'base-container'`) and enforces each positive/negative pair below with
effective reads/writes failing via OS denial rather than silently succeeding.

## Scope and non-goals

- Test only local Windows BaseContainer behavior through the public SDK; no
  Linux/WSL, bubblewrap, MicroVM, or network scenarios.
- Use a disposable synthetic fixture directory with inert marker files. Do
  not read or write real credentials, real `.git` repositories, system files,
  or Agent Home production state.
- Do not modify production source, tests, configuration, or authority
  documents. Spike scripts live outside the repository and are removed after
  the run.

## Method

- Environment: recorded Windows version, Node 24.21.0 from the installed fnm
  toolchain, `@microsoft/mxc-sdk` 1.1.0 from the repository dependencies.
- Create a disposable fixture root under the system temporary directory with
  subdirectories for writable roots, `.git`-named metadata, deny targets and
  nested write-child cases. Use unique marker contents.
- Build requests mirroring the current Exec projection: Node executable as the
  command, explicit minimal environment, disabled network, ProcessContainer
  containment, and only the filesystem lists under test.
- For each scenario, record `probe()` tier/error, spawn result, and a small
  marker report from the sandboxed process (read success/failure, write
  success/failure with error codes). Verify externally that blocked writes
  left no host file.
- Bound command time and output; clean the fixture root after evidence is
  captured.

## Required evidence

| ID | Scenario | Required observation |
|---|---|---|
| S1 | `readonlyPaths: [C:\]` plus `readwritePaths: [W]` | Read succeeds outside `W`; write outside `W` fails; write inside `W` succeeds |
| S2 | `readonlyPaths: [C:\]` plus `deniedPaths: [D]` | Read and write under `D` fail while an adjacent fixture remains readable |
| S3 | `readwritePaths: [W]` plus `deniedPaths: [W\private]` | Read and write under `W\private` fail; sibling read/write in `W` succeed |
| S4 | `readwritePaths: [W]` plus `readonlyPaths: [W\.git]` | Read under `W\.git` succeeds; write under `W\.git` fails; sibling writes in `W` succeed |
| S5 | `deniedPaths: [X]` plus `readwritePaths: [X\child]` | Read/write under `X` outside `child` fail; behavior inside `X\child` recorded |
| S6 | `probe()` and `spawn()` for each shape | Whether the request is accepted, tier/error, and any warning |

## Success, failure, and stop conditions

- Hypothesis is supported only if every required positive/negative pair above
  is observed on the effective enforcement path.
- Any shape accepted by `probe()` but not enforced, or rejected, is recorded
  as not supported for that shape instead of retried with broader grants.
- Stop if the host lacks BaseContainer, the SDK cannot be loaded with Node
  24.21, or a fixture would require touching real user/system data.

## Constraints and safety

- No credentials, production Agent Home content, real `.git` directories,
  network egress, or system configuration changes.
- Synthetic fixtures only; clean up all created files and processes.
- Evidence only: Results do not authorize implementation or replace owner
  acceptance of the design/authority updates.

## Deliverables

- [Spike Results](spike-results.md) with exact observations and limits.
- Disposable fixtures/scripts cleaned up.
- Decision input for the `.git` carve-out representation, hard-deny projection,
  and Windows BaseContainer verification gate in [design.md](design.md).
