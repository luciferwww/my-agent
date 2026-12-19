# Windows MXC Default Policy Shape Spike Results

> Status: Completed — owner accepted immediate-child snapshot expansion
> Executed: 2026-12-19
> Environment: Windows 11 Pro (10.0.26300) x64; Node.js v24.21.0 (fnm); @microsoft/mxc-sdk 1.1.0; Windows BaseContainer
> Owner: Project owner
> Authority: Evidence only

## Question and hypothesis

Question: can MXC 1.1.0 Windows BaseContainer accept and enforce the locked
Sandbox Enabled Defaults policy shapes through `readonlyPaths`,
`readwritePaths`, and `deniedPaths`: fixed-drive broad read with a
more-specific writable child, hard deny carve-outs under read/write roots, a
readable but write-blocked `.git` carve-out, and a writable child beneath a
read-only or denied ancestor?

Hypothesis: `probe().tier === 'base-container'` and each positive/negative pair
is enforced (OS `EPERM` or equivalent), with blocked writes absent on the host.

## Method actually executed

- Ran a disposable Node ESM script from the session workspace against the
  repository's installed `@microsoft/mxc-sdk` v1 (`probe`/`run` from `/v1`).
- Fixture: `mkdtemp` under the host system temporary directory containing
  synthetic marker files/directories (`readable`, writable roots, `.git`
  directory, denied directories, writable-child-under-denied).
- Request shape mirrored the current Exec projection: Node executable command,
  absolute working directory, explicit environment, disabled network,
  ProcessContainer containment with `enumeratePaths` drive roots, and only the
  filesystem lists under test.
- First attempt failed before launch with `MxcError` because the minimal
  environment omitted `LOCALAPPDATA`; added `HOME`, `USERPROFILE`,
  `LOCALAPPDATA`, `TEMP`, and `TMP` (as the current runner does) and reran all
  scenarios.
- Recorded `probe()` result, exit code, captured process JSON report, and
  host-side presence of write targets. Fixture removed and spike scripts
  deleted after capturing evidence below.

## Evidence

All scenarios returned `probe().tier: 'base-container'`, no probe warnings,
`baseContainerSupportsDenyPaths: true`, and
`baseContainerSupportsEnumeratePaths: true`. The platform report listed
`processcontainer`, `isolation_session`, and `hyperlight`.

| ID | Scenario (readonly / readwrite / denied) | Observation | Result |
|---|---|---|---|
| S1 | `C:\` + node dir + System32 + script dir / `W1` / none | Read `%TEMP%/fixture/readable/marker.txt` (outside `W1`): **EPERM**. Read `C:\Windows\win.ini`: OK (same as baseline S7). Write outside `W1`: EPERM, absent on host. Write inside `W1`: OK, present on host and readable. | Expected broad read **not observed**; write isolation within `W1` works |
| S2 | `C:\` + node dir + System32 + script dir / none / `D` under `C:\` | Read `D/secret.txt`: EPERM. Write `D`: EPERM, absent. Read adjacent fixture marker: EPERM (broad read unavailable). | Deny itself not isolated from failed baseline read |
| S3 | node dir + System32 + script dir / `W3` / `W3/private` | Read sibling OK; write sibling OK; read `W3/private/secret.txt`: EPERM; write `W3/private`: EPERM, absent. | Deny under writable root **enforced** |
| S4 | node dir + System32 + script dir + `W4/.git` / `W4` / none | Read `W4/.git/config`: OK; write `W4/.git/blocked.txt`: EPERM, absent; read sibling OK; write sibling OK, present. | Readable write-blocked `.git` carve-out **enforced** |
| S5 | node dir + System32 + script dir / `X/child` / `X` | Read `X/secret.txt`: EPERM; write `X`: EPERM, absent; read `X/child/marker.txt`: OK; write `X/child/allowed-new.txt`: OK, present. | More-specific writable child overriding denied ancestor **enforced** |
| S6 | fixture root directory + node dir + System32 / `W6` / none | Read descendant of read-only directory root: OK; write outside `W6`: EPERM, absent; write inside `W6`: OK, present. | Ordinary directory read root + writable child **enforced** |
| S7 | node dir + System32 + script dir / none / none | Read `C:\Windows\win.ini`: OK; read `C:\dev\my-agent\my-agent\package.json`: EPERM; read fixture marker: EPERM. | Baseline: system file readable; workspace/temp files not readable |
| S8 | `C:\` + node dir + System32 + script dir / none / none | `C:\Windows\win.ini`: OK; `C:\dev\my-agent\my-agent\package.json`: EPERM; fixture marker: EPERM. | Adding `C:\` readonly root did **not** change ordinary file readability |
| S9 | node dir + System32 + script dir + `C:\dev\my-agent\my-agent` / none / none | Read workspace `package.json`: OK. | Explicit directory grant **enforced** |
| S10 | fixture root + node dir + System32 / none / `fixture/s10-denied` | Read denied file: EPERM; read sibling OK; write under fixture root: EPERM, absent. | Deny under read-only directory root **enforced** |
| S11 | `C:\Users`, `C:\dev`, `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`, `C:\Windows` + tool dirs (immediate children of `C:\`) | Workspace `package.json` read OK; fixture write outside grants: EPERM, absent. | Explicit immediate-child grants deliver broad-read on this host |

### External implementation research (after the run)

- [MXC schema — Path grants and root directories for Windows BaseContainer](https://github.com/microsoft/mxc/blob/main/docs/schema.md#path-grants-and-root-directories-for-windows-basecontainer)
  states that granting a **volume root** (e.g. `C:\`) does **not** cascade
  to child folders to prevent over-provisioning (`C:\` plus example
  `C:\data`). The same statement is present in the MXC revision pinned by
  Codex (`d666552`). This is an intentional platform constraint, not a
  fixture accident.
- [MXC versioning — PowerShell tool discovery exception](https://github.com/microsoft/mxc/blob/main/docs/development/architecture/versioning.md)
  also disallows implicit recursive read access to the system-drive root.
- **Apache Maka** (`platform/sandbox/src/windows/mxc/policy.rs`) works around
  it: before launch it expands volume-root grants into the volume's current
  immediate children (`expand_volume_roots`) as a launch snapshot, and does this
  for both read-only and read/write roots; a new root-level child added after
  launch is not granted. That matches S11's working shape.
- **OpenAI Codex** (`codex-rs/mxc-sandbox/src/policy.rs`) expands only writable
  volume roots into immediate children and sends read-only volume roots
  directly; its README claims read-only volume-root grants recurse, but its
  policy tests model volumes with temporary directories and the MXC docs plus
  S7/S8 on this host do not confirm that claim for a real `C:\` root.
- **pi-outpost** explicitly avoids drive-root/home-directory grants and uses an
  explicit whitelist (root, temp, PATH/tool directories, `readOnlyPaths`);
  **OpenCode MXC plugin**, **WABOX**, **OpenShell**, **OpenAdminOS**, **Codex's**
  non-MXC shapes and **AXIS** likewise do not grant an implicit whole-drive
  root (OpenCode/AXIS lean on MXC/OS native baseline for system reads).
  Only Maka implements broad-drive read via immediate-child expansion.

## Findings

Observed facts:

- `probe()` accepted every tested filesystem shape as `base-container`; probe
  acceptance did not imply the drive-root grant was effective.
- On this host, `readonlyPaths: ["C:\\"]` did not make ordinary user-profile,
  temp, or workspace files readable (S1, S8); those paths failed with `EPERM`
  both with and without the drive root (S7, S8).
- Explicit directory read roots work and recurse into descendants (S6, S9,
  S10); explicit writable children override read-only ancestors (S1, S6) and
  even denied ancestors (S5).
- `deniedPaths` under explicit read-only or writable directory roots blocks
  both read and write while adjacent paths stay usable (S3, S10).
- A more-specific `readonlyPaths` `.git` child under a `readwritePaths` parent
  is readable but not writable, and sibling writes still succeed (S4).

Inference (bounded to this environment):

- MXC's Windows BaseContainer deliberately does not cascade a volume-root
  grant; the design's single fixed-drive read-root baseline (`readonlyPaths:
  [C:\]`) therefore cannot be delivered as one grant. A feasible mechanism,
  used by Maka and confirmed in S11, is to grant each accessible fixed drive's
  current immediate children (a launch snapshot). That is a broader derivation
  action but reuses ordinary read grants; the alternative is to abandon
  whole-drive read and grant only specific directories.

## Hypothesis assessment

**Not supported as stated.** The S1 drive-root broad-read pair failed, so the
full hypothesis is falsified on this host even though the carve-out and
directory-root shapes (S3–S6, S9, S10) were supported.

## Limitations

- One Windows 11 Pro host, one SDK version (1.1.0), BaseContainer only; Linux
  bubblewrap, MicroVM, removable/network drives, other drive letters, and other
  Windows versions were not tested.
- Requests were issued directly through the SDK, not through the production
  runner; environment variables were supplied explicitly; Node was launched
  directly rather than through the current bootstrap.
- `.git` was a synthetic directory; no real repository or junction/symlink
  cases were tested.
- The ineffective `C:\` grant is explained by MXC's documented no-cascade
  volume-root rule; the native implementation details beyond that documented
  behavior were not inspected.
- Dedicated write-block vs full deny is represented by `readonlyPaths` under a
  writable ancestor; tests did not cover every overlapping path ordering.

## Decision impact

- Directly affects [design.md](design.md) §4.0–§4.3.1 and §8 acceptance
  criteria. The `permissive` fixed-drive read baseline cannot be implemented
  via a single drive-root MXC grant on this host. In `strict`, the same
  volume-root expansion is only required for explicit configured `read`/`write`
  rules targeting a root; `strict` adds no implicit broad-read baseline.
- Owner accepted the Maka-style mechanism on 2026-12-19: expand every
  volume-root rule (`permissive` default fixed drives and explicit configured
  `read`/`write` roots in any enabled mode) into its current immediate entries
  when each Root Turn captures its effective plan, including root-level files,
  with inaccessible volumes skipped. The snapshot is stable for that Root Turn
  and its Child Turns; root-level entries created mid-Turn are covered by the
  next Root Turn. The spike treated the volume root itself as enumeration/metadata
  only; the final Change does not retain it as a plan grant and uses expanded
  child grants (see [Design](design.md) §4.1). `permissive` hard protections
  still win.
- Supports the `permissive` `.git` carve-out, hard-deny projection, and the
  Runtime-authored child write exceptions at the MXC layer; these new
  protections are not added to `strict`.
- No production code, tests, configuration, or authority document was changed.

## Follow-up

- Implement the accepted per-Root-Turn expansion in design/implementation
  notes and tests: snapshot timing (mid-Turn additions visible next Root Turn;
  Child Turns inherit parent snapshot), skipped/inaccessible drive behavior,
  root-level file handling, explicit volume-root `read`/`write` rules in both
  enabled modes, mode gating (`off` performs no scan), and `permissive`
  hard-protection precedence under expanded child grants.
- Cleanup completed for the disposable fixture and session spike scripts.
- Re-test on a second host/drive if drive-root behavior is disputed or MXC is
  upgraded.
