# Sandbox Mode — Applied Specification Revisions

> Status: Applied 2026-12-20; validated on recorded scope; owner-accepted and archived on 2026-12-20
> Basis: [Design](design.md), [Plan](plan.md), [ADR-039](../../../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md), and completed [Spike Results](spike-results.md)
> Targets: [Sandbox Execution](../../../specifications/sandbox-execution.md), [Configuration](../../../specifications/configuration.md), and [Approval Lifecycle](../../../specifications/approval-lifecycle.md)
> Validation: [Validation Record](validation.md)

This file records the exact contract changes applied to the stable
Specifications when the owner accepted the Plan, ADR-039 and these revisions on
2026-12-20. Relative links in Sandbox
Execution text are written for `docs/specifications/sandbox-execution.md`.

## R1 — Header amendment

Add below the existing `Applied-runtime amendment:` line:

```markdown
> Mode-baseline amendment: Approved by the owner on <acceptance-date> per
> [ADR-039](../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md);
> binary `agents.sandbox.enabled` is replaced by `mode: off | permissive | strict`
> (default `off`). `strict` retains explicit-authorization semantics; opt-in
> `permissive` adds the broad-read/narrow-write baseline, hard protections and
> per-Root-Turn Windows volume-root snapshot. Validation: <recorded scope>.
```

## R2 — Scope and configuration: code shape, migration and mode behavior

Replace the existing `SandboxConfig` code block and the two paragraphs after it
(omission/path semantics and path keys/old keys) with:

````markdown
```typescript
type SandboxMode = 'off' | 'permissive' | 'strict';

interface SandboxConfig {
  readonly mode: SandboxMode;
  readonly network: 'none' | 'outbound' | 'outbound-and-loopback';
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly deny: readonly string[];
}
```

Omission of `mode` resolves to `off`; the three path lists default to empty
and `network` defaults to `none`. Concrete absolute local paths are supported,
not globs, UNC/device policy roots or per-Agent overrides. Invalid recognized
fields or modes fail with configuration field paths.

Canonical configuration stores `mode` only. On read, a legacy boolean
`enabled` field maps `true` to `strict` and `false` to `off`; the next
normalized publication exposes and, after a Settings save, writes `mode`.
Supplying legacy `enabled` together with `mode` is rejected, and no legacy
value resolves to `permissive`. No silent broadening of an existing
configuration is allowed.

Path access keys are `read` (read-only), `write` (read/write, not write-only),
and `deny` (denied content access under native precedence). These are my-agent
configuration and Settings names. The adapter maps them to MXC SDK
`readonlyPaths`, `readwritePaths`, and `deniedPaths`, respectively. Other
retired configuration keys remain rejected, not aliases; existing Agent Home
documents must rename them without changing their path values.
````

Under `## Scope and configuration`, replace the two paragraphs beginning
`agents.sandbox is global` and `Publication is one reference switch` with:

```markdown
`agents.sandbox` is global, file-backed and applied. Builtins Environment owns
the leaf validator/defaults; Platform composes it; Runtime publishes one
`SandboxRuntime` value: the normalized configuration, the native command
runner, the dependency reads and the shared Exec temporary directory. Bootstrap
publishes generation 0 from the startup configuration, and a Settings save
publishes a later generation without a Host restart.

Publication is one reference switch with capture, like Agent policy. A Root
Turn captures the generation at admission; its Child Turns inherit that
capture; an issued Smart evaluation and a delivered approval keep it. The
captured generation owns static mode inputs; Runtime derives the immutable
effective `FilesystemPlan` at Root Turn admission. The effective plan
therefore changes at a Root Turn boundary and never inside an admitted Turn,
because the system prompt already reported the host temporary directory and the
shared Exec temporary grant computed from that plan.
```

In the Settings paragraph, replace `with enabled, network and all three path
lists` with `with mode, network and all three path lists`, and state that the
section reports resolved `mode`, network and path values plus the last applied
generation, host platform, revision and application status.

Replace the paragraph beginning `A save then prepares` with:

```markdown
For `mode: off`, a save publishes a disabled generation without constructing a
filesystem plan, native runner or capability probe. For `strict` or
`permissive`, a save then prepares a candidate generation off the current
publication: dependency reads, eligible host `PATH` reads recomputed for the
candidate configuration, the shared Exec temporary directory, the static mode
inputs and hard denies, and the native runner with its existing Host capability
probe. Publication happens only when every preparation step succeeds, and the
result reports realized warnings, including the host-loopback risk. A known
failure before publication restores the previous saved value and reports the
file state and rollback outcome, exactly as the LLM section does; an uncertain
thrown publication error reports unknown state and does not attempt rollback.
Neither case degrades to host-direct execution, and neither publishes a weaker
network mode. Saving values equal to the applied generation clears any pending
difference without another publication. Existing preparation checks cover the
supported platform, Node/SDK version, network and static config/deny support;
they do not prove every derived per-Turn plan shape. Native request/launch
validation remains the backend boundary, and no probe of each per-Turn
effective plan is added.
```

Replace the paragraph beginning `Enabled means Windows MXC BaseContainer` with:

```markdown
`strict` and `permissive` are the enabled modes: both use Windows MXC
BaseContainer, initially public Node SDK 1.1.0 on Node 24.21+ within Node 24 LTS.
`off` means unchanged host-direct execution without SDK load, probe, plan,
runner or volume-root scan. Unavailable or unmet enabled policies fail; no
backend, permission or host-direct fallback occurs. The accepted Linux extension
selects bubblewrap through the same SDK and requires operator-provisioned tools;
macOS remains unsupported. Linux paths and environment keys are case-sensitive.
Reject configured mounts, including resolved aliases, that replace/expose the
host `/tmp` or its parent, and denies that block required temp access. A
configured path strictly below host `/tmp` is permitted: it is bound into the
namespace-private `/tmp` view.
```

Immediately before the paragraph beginning `The execution directory`, insert:

```markdown
### Mode filesystem derivation

`off` derives no plan. `strict` preserves explicit-authorization semantics:
configured `read`, `write` and `deny`, dependency reads, eligible host `PATH`
reads, the shared `exec-temp` grant, and Runtime-authored Session files are the
only sources. It adds no implicit broad local read roots, built-in hard denies
or protected metadata write-block, and retains existing conflict rules. An
explicitly configured Windows volume-root `read` or `write` rule expands as
described below so it is effective under MXC.

`permissive` uses an opt-in broad-read/narrow-write baseline added to the same
explicit configuration:

- Windows grants read-only access to accessible local `DRIVE_FIXED` volumes
  and their resolved system locations. Removable, optical and mapped-network
  volumes and UNC roots are not implicit grants.
- Linux grants read-only access to `/bin`, `/sbin`, `/usr`, `/usr/local`,
  `/etc`, `/lib`, `/lib64`, `/opt`, `/snap`, `/nix/store`,
  `/run/current-system/sw`, and the current user's home resolved from the OS
  account database. `/proc`, `/sys`, `/dev`, `/run` other than
  `/run/current-system/sw`, `/var`, `/root`, other users' homes and external
  mounts are not implicit grants.
- Built-in hard denies cannot be reopened by configured `read` or `write`
  rules or any other grant source in `permissive`: the platform sensitive-path
  set, the named Agent Home state paths, and the current user's `~/.ssh`
  directory for both read and write. Linux sensitive paths inside granted
  roots are `/etc/shadow`, `/etc/gshadow`, `/etc/sudoers`, `/etc/sudoers.d`,
  `/etc/ssh` as a directory, and `/etc/ssl/private`; no wildcard/pattern rule
  is introduced. Windows denies include `pagefile.sys`, `swapfile.sys`,
  `hiberfil.sys`, `%SystemRoot%\MEMORY.DMP`, `System Volume Information` and
  `$Recycle.Bin`. `~/.ssh` is the only built-in home credential-directory
  deny; other home dot-directories remain readable unless configured `deny`.
- Agent Home hard-denies only these named paths: `config.json`, `sessions/`,
  `logs/`, `work/`, `memory.sqlite`, `memory.sqlite-wal`, `memory.sqlite-shm`,
  `memory.sqlite-journal`, `memory-recalls/`, and `.my-agent.pid`. Unlisted
  Agent Home content (including Agent Context Markdown, `agents/` contexts,
  skills, and configuration publication temporary or backup name patterns) is
  not pattern-protected and is not hard-denied by this list.
- A direct `.git` entry whose parent is an explicitly configured `write` root
  and that exists at Root Turn snapshot time is readable but hard write-blocked.
  Absent `.git`, entries created after that snapshot until a later Root Turn,
  nested repositories, expanded volume-root child grants, Session files and
  `exec-temp` receive no carve-out. Configured `write` rules cannot target a
  protected `.git` or its descendants; other metadata names are not implicit
  protections.

Missing platform/baseline read roots are skipped and never created; fixed
hard-deny names stay listed even when absent, without creating or scanning
them. Windows system locations
are resolved through OS APIs and Linux user home through OS account data rather
than an ambient home-path variable; one user-home resolution feeds baseline,
`~/.ssh` and host `PATH` exclusions. Existing `deny > read > write` precedence
for equal canonical paths and ordinary most-specific child rules remain; hard
protections cannot be reopened by configured rules, host `PATH` candidates or
required dependency grants. The only global escape is `mode: off`.

Runtime-authored Session files and shared `exec-temp` write grants remain valid
permissive exceptions only in their exact paths: `exec-temp` beneath an
implicit baseline read ancestor, and `work/<sessionId>/files` beneath implicit
baseline or Agent Home hard-deny ancestors. Configured read/deny ancestors,
equal-path conflicts and other deny conflicts remain rejected. No other Agent
Home rule reopens a protected path.

### Windows volume-root expansion and snapshot

MXC BaseContainer does not cascade a volume-root grant. When a Root Turn
captures its effective plan, each Windows volume-root input is once expanded
into its current immediate entries (files and directories) as ordinary grants
with the same access. This covers default fixed-drive roots in `permissive` and
explicitly configured volume-root `read`/`write` rules in either enabled mode.
The volume root itself is not retained as a grant; Exec's existing
`enumeratePaths` derivation gets the drive root from the expanded child grants.
Unavailable or inaccessible volumes are skipped. In `permissive`, existing
`.git` children of explicitly configured write roots are sampled in the same
snapshot as described above. The resulting immutable effective plan is
shared by host file tools, authorization, the file bridge, Exec launches and
Child Turns in that Turn tree; the Exec runner receives that plan with each
invocation and must not rescan roots per tool call or launch. A new root-level
entry becomes visible to the next Root Turn without a Host restart. All
expanded grants remain subject to the same mode, hard-protection and precedence
rules. The selected platform's accepted hard-deny entries and the resolved
current-user `~/.ssh`/exact Agent Home names are included in the effective plan
even while absent; deriving them neither scans for nor creates those paths.
Baseline and platform read roots still skip missing or inaccessible roots.

The captured `SandboxRuntime` generation owns static mode inputs and the
selected platform's fixed hard-deny list; volume-root child expansion and
existing `.git` presence sampling are applied when each Root Turn captures its
effective plan. `off` performs no scan.
```

Replace the paragraph beginning `The execution directory` through the sentence
ending `falls back to a private directory.` with:

```markdown
The execution directory is the ordinary resolved `cwd`, not a grant. In
`strict`, explicit read/write/denied paths, necessary runtime/OS reads, owned
private temporary data and execution-volume metadata form the effective
request. In `permissive`, the effective `<FilesystemPlan>` additionally
contains the mode baseline, hard denies, per-turn volume-root child grants and
existing direct `.git` carve-outs; host file tools consume that same plan.
Host tools never receive the native OS baseline. Exec projects the effective
plan's read grants as read-only, write grants as read-write except where the
same canonical root is also read-only, and its deny overlay including hard
denies; the private Exec root is always read-write. The volume root itself is
not a plan grant. The shared temporary directory below is required in addition
to the private Exec root: a deny rule or a non-baseline read-only grant covering
it fails the command before launch instead of falling back to a private
directory. A `permissive` implicit baseline read ancestor is allowed only with
the exact Runtime-authored `exec-temp` write grant. Follow native path/alias
precedence; report baseline OS access rather than claiming configured lists are
the entire filesystem. Do not implicitly write-enable Agent Home/cwd.
```

Replace the network lead-in `With Sandbox enabled:` with `In an enabled mode
(`strict` or `permissive`):`. In the final applied-runtime paragraph, replace
`Sandbox-off still means host-direct execution` with `mode: off still means
host-direct execution`, and state that `allow_all` requires an applied
non-`off` Sandbox while approval semantics otherwise remain separate.

## R3 — Ownership, shared plan, guards and Session/temp exceptions

In `### Host file-tool policy`, replace the opening paragraph and the closing
`Uncovered paths are denied...` sentences with:

```markdown
In `strict` and `permissive`, the captured `SandboxRuntime` generation owns
static mode inputs; at Root Turn admission Runtime derives one immutable
effective `FilesystemPlan` for that Turn tree. `strict` uses configured
read/write/deny, dependency reads, eligible host `PATH` directories and the
shared Exec temporary directory, plus explicit configured volume-root
expansion from R2. `permissive` adds the mode baseline and hard denies and
applies volume-root expansion and existing direct `.git` sampling from R2. The
host file-tool `FilesystemPolicy` and `SandboxFsBridge`, tool authorization and
the Exec adapter consume that same effective plan; at most one per-run Session
files root is checked against the plan before projection. The Exec runner
receives the captured plan with each invocation and does not close over a
publication-time plan. Host tools perform admitted reads and writes through the
bridge; an authored grant is not re-interpreted by a second allowlist.
Explicit System32, Node, Bootstrap/manifest and selected Linux npm reads are
dependency grants, not persisted user path lists. Native OS access and the
per-Exec private root remain backend runtime facts and are never added to the
host-tool plan; the shared temporary directory is the single native exception,
authored in the plan so host tools and Exec consume one grant, and the per-run
Session files root is the single per-run exception, projected for that launch
only.

Paths outside grants in an enabled mode are denied. In `permissive`, the
accepted baseline and hard protections are part of this effective plan, not
only MXC-native facts. With `mode: off`, these tools and Exec use host
permissions without a plan, policy, bridge, runner or scan.
```

Qualify the existing host `PATH` paragraph: it applies to enabled modes, and
configured/expansion rules do not make excluded candidates eligible. Keep its
existing candidate, exclusion, warning and failure behavior unchanged. Add
that in `permissive` every candidate grant origin—including eligible host
`PATH` and required dependencies—is checked against hard denies and protected
metadata; optional candidates that conflict are skipped, required dependency
conflicts fail preparation, and configured attempts fail validation.

In the precedence paragraph, add after the ordinary rule sentence:

```markdown
In `permissive`, a built-in hard deny or existing direct `.git` write-block
cannot be reopened by configured `read`/`write`, host `PATH` candidates,
required dependencies or expanded child grants. Configured rules may still add
more-specific ordinary child grants outside hard protections. The only
Runtime-authored exceptions are the exact Session files and shared `exec-temp`
write grants: the former beneath implicit baseline or Agent Home hard-deny
ancestors and the latter beneath an implicit baseline read ancestor. Equal-path
and other deny conflicts, including configured read/deny ancestors, remain
rejected.
```

In the Session-files paragraph, apply these exact qualifications:

- `in both Sandbox modes` becomes ``in either enabled mode (`strict` or
  `permissive`)``;
- `With Sandbox enabled that directory` becomes ``In `strict` or `permissive`,
  that directory``;
- `if Sandbox is disabled` becomes ``if `mode` is `off` ``;
- `With Sandbox enabled, the file policy` becomes ``In `strict` or
  `permissive`, the file policy``;
- the Exec sentence's `When Sandbox is enabled,` lead-in becomes ``In `strict`
  or `permissive`,``;
- `Sandbox is off` becomes `` `mode` is `off` ``;
- `while Sandbox is enabled` becomes `while an enabled mode applies`.

The R2 execution-directory paragraph already replaces the shared-temporary
requirement. In this Session-files paragraph, state that the grant does not
override configured read-only or denied paths, while the exact
`work/<sessionId>/files` write grant is allowed beneath implicit baseline read
or Agent Home hard-deny ancestors in `permissive`; equal-path or other deny
conflicts remain rejected. Host-policy checks and MXC projection must accept or
reject the same shapes; `strict` retains existing guards. Preserve the
Session-files validation, no-handle/lease and failure-withholding rules
unchanged.

## R4 — Limits and validation requirements

After the existing required focused-check paragraph in `## Limits and
validation`, add:

```markdown
Mode amendments require focused checks for mode validation and legacy boolean
migration, Settings round-trip and preservation, hot-apply capture (running
Root/Child Turns retain a generation; later Root Turns observe the new one),
and the absence of a plan/runner/scan in `off`. Policy checks cover the Windows
fixed-drive and Linux platform/home matrices, excluded pseudo-filesystems and
mounts, `/etc/ssh` directory denial with no glob, the exact named Agent Home
state list and `~/.ssh`, existing-only direct `.git` read/write behavior,
configured/`PATH`/dependency reopen rejection, and both Runtime-authored write
exceptions. Native checks cover `permissive` fixed-drive reads, writable child
overrides, deny carve-outs and existing direct `.git` protection, plus expanded
explicit volume-root rules in both enabled modes. Derived-plan checks cover
immediate-child snapshots, skipped/unavailable volumes, mid-Turn root-level
additions appearing in the next Root Turn only, absent/later-created `.git`
behavior, Exec receiving the captured per-Turn plan, and Child Turns sharing
the parent snapshot. Native rejection or snapshot derivation errors fail
closed without fallback.
```

Record actual automated and native validation scope in the Specification's
status header only after implementation, replacing `<recorded scope>` in R1.
Fill `<acceptance-date>` with the acceptance date when applying R1 as
accepted-but-not-implemented.

## R5 — Configuration Specification revision

Target: [Configuration](../../../specifications/configuration.md), the
`agents.sandbox` bullet in the global configuration contract. Replace the
sentence from `Omission is disabled;` through `field paths.`:

```text
  Omission is disabled; `read`/`write`/`deny` absolute local path lists and
  enabled state and the `none`/`outbound`/`outbound-and-loopback` network mode
  (default `none`) are validated with exact composed field paths.
```

with:

```text
  Omission is `mode: off`; `mode` (`off`/`permissive`/`strict`),
  `read`/`write`/`deny` absolute local path lists and the
  `none`/`outbound`/`outbound-and-loopback` network mode (default `none`) are
  validated with exact composed field paths. Legacy boolean `enabled` on read
  maps `true` to `strict` and `false` to `off`; canonical saves write `mode` only
  and reject `enabled` alongside `mode`.
```

The bullet's existing statement that the Settings section saves all five
fields still holds (`mode`, `network`, `read`, `write`, `deny`).

## R6 — Approval Lifecycle Specification revision

Target: [Approval Lifecycle](../../../specifications/approval-lifecycle.md),
the Allow All prerequisites and effective-mode paragraphs. Replace:

```text
Allow All requires containment to be published for the generation the reader is
acting under. Manual and Smart do not. Use the published generation, not saved
Settings, a startup snapshot or a UI checkbox. An Allow All declaration is refused
while the prerequisite is unmet, so a declared mode is always one the user could
select at the time.
```

with:

```text
Allow All requires a published generation whose `agents.sandbox.mode` is
`strict` or `permissive` for the generation the reader is acting under. Manual
and Smart do not. Use the generation's captured mode, not saved Settings, a
startup snapshot or a UI checkbox. An Allow All declaration is refused while
the prerequisite is unmet, so a declared mode is always one the user could
select at the time.
```

In the effective-mode paragraph, state that `sandboxEnabled` means the
captured/published generation's `agents.sandbox.mode !== 'off'`; a declared
`allow_all` remains effective only when that prerequisite holds, and changing
between `strict` and `permissive` does not change approval semantics. Replace
`captured Sandbox enabled` with `captured mode strict or permissive`, replace
`Sandbox-off Turns` with `Turns captured under mode off`, and replace
`Re-enabling Sandbox` with `Changing from off to an enabled mode`; preserve the
rest of the declaration, notification, live-mode and persistence rules
unchanged.
