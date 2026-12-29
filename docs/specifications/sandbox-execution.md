# Sandbox Execution

> Status: Stable Authority
> Contract status: Implemented and Validated for the recorded Windows/Linux scope
> Accepted: 2026-11-24
> Linux amendment: Automated WSL/package and recorded Agent manual results accepted by owner on 2026-11-24
> Network amendment: Three network modes (`none`, `outbound`, `outbound-and-loopback`) accepted by owner on 2026-11-24 and applied by publication per [ADR-037](../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md); Linux host loopback remains unsupported
> Authority: Opt-in Builtin Exec containment and private lifecycle contract
> Filesystem amendment: Validated for recorded automated checks and owner-reported Windows manual verification on 2026-11-25; plan/bridge unification validated by automated checks on 2026-12-05 without new native Linux MXC revalidation
> Temporary-directory amendment: The Exec shared temporary directory (`exec-temp` grant, shared `TEMP`/`TMP`/`TMPDIR`, owner-only directory, Linux `/tmp` subdirectory rule) is accepted by the owner on 2026-12-13 per [ADR-033](../decisions/adr-033-exec-shared-temporary-directory.md); implementation and recorded validation cover Windows and Linux checks.
> Host `PATH` amendment: Approved by the owner on 2026-12-13 per [ADR-035](../decisions/adr-035-host-path-parity.md) and implemented the same day; recorded validation covers the Linux derivation, the Linux child value and a real `bubblewrap` name resolution, with the Windows derivation unchanged and its existing assertions retained.
> Session-files amendment: Approved by the owner on 2026-12-13 per [ADR-036](../decisions/adr-036-exec-session-files-write.md); Sandboxed `exec` receives the owning Session's `work/<sessionId>/files` as one additive per-run write root, validated at grant time and withheld when validation fails. Implementation and its live Turns remain with the Change that introduced it.
> Applied-runtime amendment: Approved by the owner on 2026-12-14 per [ADR-037](../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md); `agents.sandbox` becomes an applied setting published by one reference switch, with the filesystem plan captured per Root Turn. Network modes, path lists and native enforcement are unchanged.
> Mode-baseline amendment: Approved by the owner on 2026-12-20 per
> [ADR-039](../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md);
> binary `agents.sandbox.enabled` is replaced by `mode: off | permissive | strict`
> (default `off`). `strict` retains explicit-authorization semantics; opt-in
> `permissive` adds the broad-read/narrow-write baseline, hard protections and
> per-Root-Turn Windows volume-root snapshot. Validation: automated unit checks,
> build/lint, recorded Windows native MXC integration checks and recorded
> native Linux bubblewrap integration checks (Ubuntu 24.04 WSL2).

## Scope and configuration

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

Runtime Settings exposes the independent `agents:sandbox` section with mode,
network and all three path lists. It reports the resolved `mode`, network and
path values plus the last applied generation, host platform, revision and
application status, and carries no restart marker of its own: a saved difference
is either applied or explicitly failed. Its editor lives under Agents global
settings, not per-Agent configuration. The save pipeline validates through the
Builtins-owned leaf and changes only `agents.sandbox`, preserving unrelated
current file data; credentials are not accepted.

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
them. A hard-denied Windows system file that rejects `realpath`/`lstat` (such
as a locked `pagefile.sys`) is skipped while resolving other access, and a
target that cannot be inspected is denied fail-closed; neither may make
unrelated policy checks fail. Windows system locations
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
not a plan grant. Windows MXC can reject explicit denies for `pagefile.sys`,
`swapfile.sys`, and `hiberfil.sys` at fixed volume roots. These built-in rules
remain hard denies in the plan. Exec omits them only from the Windows MXC
request, and only when no final read or write grant covers the excluded path
after checking the declared and canonical grant paths. If that check cannot
confirm the path is ungranted, the deny stays in the request. User-configured
denies are always retained. The shared temporary directory below is required
in addition to the private Exec root: a deny rule or a non-baseline read-only grant covering
it fails the command before launch instead of falling back to a private
directory. A `permissive` implicit baseline read ancestor is allowed only with
the exact Runtime-authored `exec-temp` write grant. Follow native path/alias
precedence; report baseline OS access rather than claiming configured lists are
the entire filesystem. Do not implicitly write-enable Agent Home/cwd.

`network` defaults to `none`. In an enabled mode (`strict` or `permissive`):

| Mode | External egress | Host loopback |
| --- | --- | --- |
| `none` | Denied | Denied |
| `outbound` | Allowed | Denied |
| `outbound-and-loopback` | Allowed | Allowed on supported Windows hosts |

The adapter emits directional MXC egress and host-loopback settings while keeping
general ingress denied. Sandbox-internal loopback is not host access. Selecting host loopback is explicit authorization; publication reports the
warning through the Settings result and logs that commands and their
dependencies can reach local services which may trust localhost. Risk alone does
not block the choice. The native host-loopback permission is bidirectional, not
an outbound-only exception. Unsupported host/request capabilities fail without
host-direct or wider-network fallback.

Linux `outbound` requires MXC's private-namespace network helpers (slirp4netns,
iproute2, util-linux, iptables/ip6tables and restore binaries), required kernel
support and `/dev/net/tun`. Availability is checked during preparation, at bootstrap or during an apply, and
revalidated by MXC at launch; no automatic installation or host-network namespace
sharing. SDK 1.1.0 bubblewrap cannot honor host-loopback allow, so that mode fails
publication on Linux. Outbound is not a uniform public-internet-only guarantee:
Linux can reach private-network destinations; Windows with general ingress
denied does not grant the privateNetworkClientServer capability. No domain
allowlist or proxy is introduced.

Edits apply to later Root Turns without a Host restart. An admitted Turn, its
Child Turns, an issued Smart evaluation and a delivered approval keep the
generation they captured, so a running command never loses containment and no
command is aborted to publish. A new Turn uses the published generation.
`mode: off` still means host-direct execution, regardless of the saved network
mode.
Approval remains separate: `manual` still requires Exec approval, `allow_all`
does not remove confinement, requires an applied non-`off` Sandbox, and
Tool-name deny stays final.

## Ownership and publication

### Host file-tool policy

In `strict` and `permissive`, the captured `SandboxRuntime` generation owns
static mode inputs; at Root Turn admission Runtime derives one immutable
effective `FilesystemPlan` for that Turn tree. `strict` uses configured
read/write/deny, dependency reads, eligible host `PATH` directories and the
shared Exec temporary directory, plus explicit configured volume-root
expansion as described above. `permissive` adds the mode baseline and hard
denies and applies volume-root expansion and existing direct `.git` sampling
described above. The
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

In enabled modes on both Hosts, Runtime reads the host `PATH` when composing
the Sandbox policy, and existing resolved directories in it are candidates for
read-only access.
A Windows candidate must be on a fixed local drive and not a drive root; a
Linux candidate must not be host `/tmp`, which is the only term the Linux
predicate adds beyond the shared exclusions below. On both Hosts the user home
and its ancestors, any directory under or containing Agent Home, any path under
or containing host temp, and paths overlapping configured write or deny rules in
either direction are not automatically granted, decided on resolved targets with
the plan's identity rules; a directory inside the user home remains a candidate.
`/` and any ancestor of host `/tmp` or of the temporary directory are excluded by
that rule, not by a Host-specific term. A missing or non-directory candidate is
skipped, an unreadable one is skipped with one warning line for that entry, and
any other error fails publication, whether at bootstrap or during an apply.
A command's own `env.PATH` cannot create filesystem grants. Configure any
additional runtime dependencies under Sandbox Read and output destinations
under Sandbox Write. In `permissive`, every candidate grant origin—including
eligible host `PATH` and required dependencies—is checked against hard denies
and protected metadata; optional candidates that conflict are skipped, required
dependency conflicts fail preparation, and configured attempts fail
validation. Configured or expanded rules do not make excluded candidates
eligible.

Directory rules cover descendants and new files; same canonical path uses
deny > read > write, with most-specific child rules taking precedence.
In `permissive`, a built-in hard deny or existing direct `.git` write-block
cannot be reopened by configured `read`/`write`, host `PATH` candidates,
required dependencies or expanded child grants. Configured rules may still add
more-specific ordinary child grants outside hard protections. The only
Runtime-authored exceptions are the exact Session files and shared `exec-temp`
write grants: the former beneath implicit baseline or Agent Home hard-deny
ancestors and the latter beneath an implicit baseline read ancestor. Equal-path
and other deny conflicts, including configured read/deny ancestors, remain
rejected.
No new trusted-resource write-conflict refusal is introduced. Existing Exec
required-deny checks and private-root ownership are unchanged.
Denied traversal subtrees are skipped; allowed children remain directly
addressable. Reads/overwrites follow targets; link removal checks the link entry.
A multiply-linked file is conservatively rejected for content operations because
the portable host API cannot prove every other link name stays inside the plan.
Missing parents actually created must be writable; an existing parent needs no
write grant. Multi-file patch permission and bridge admission are checked before
mutations but are not a transaction or rollback. Realpath checks do not eliminate
races or provide OS-level containment.

On Windows and Linux, root Chat Turns use `work/<sessionId>/files` as the default
destination for deliverables and files that need to be kept in either enabled
mode (`strict` or `permissive`).
Scratch files belong in the command's temporary directory, not in Session files.
In `strict` or `permissive`, that directory is the shared `exec-temp` grant, not a
directory inside the private root: it survives the command and host file tools
can read what a command wrote there, so a generated file can be handed over in a
later call. The prompt reports its absolute path and keeps Session files as the
deliverable destination. The framework does not clean it up and the prompt asks
the model to remove what it created. When tools are visible, the prompt also
reports the host system temp path if `mode` is `off` or the existing
filesystem policy allows writing there. It is the default for temporary files
that do not need to be kept, even across multiple tool calls, but only for
tools that can write to the same host filesystem. Remote or separately
sandboxed tools may use different paths. The prompt asks the model to clean
up its own temporary files. This adds neither a sandbox grant nor automatic cleanup to
Session files. Runtime prepares the
Session directory before building
the system prompt. The prompt recommends an absolute path inside that directory
only when preparation succeeds and a built-in writer is visible. In `strict` or
`permissive`, the file policy must also allow the Session grant. For each
file-tool
call, Runtime resolves the effective plan from the trusted Turn; the file-tool
contribution and bridge consume that plan. Dynamic Approval checks declared read
and write operations against the same effective policy regardless of tool origin,
before asking for consent. Approval does not replace enforcement by the I/O
backend. The grant does not override configured read-only or denied paths, while
the exact `work/<sessionId>/files` write grant is allowed beneath implicit
baseline read or Agent Home hard-deny ancestors in `permissive`; equal-path or
other deny conflicts remain rejected. Host-policy checks and MXC projection must
accept or reject the same shapes; `strict` retains existing guards. The grant
does not apply to delegated Turns. In `strict` or `permissive`, `exec` for a
root Chat Turn also receives that Session's `work/<sessionId>/files` as one
additive write root for that run. Runtime resolves the root from Agent Home,
requires that exact shape, and rejects a link, junction or other reparse point at
any component. The rule applies for the launch only: nothing is recorded on the
directory, and no handle or lease is held. If the root fails validation the grant
is not applied, the command still runs under baseline policy, and the result
reports that Session files were unavailable.
The default `exec` working directory and existing permissions are unchanged.

Tool approval no longer treats Home-external paths specially, including when
`mode` is `off`. Normal allow/deny, mandatory manual Exec approval and absence
of bypass remain. This intentionally widens off-mode allowed host file access;
it is not an implicit resource grant while an enabled mode applies.
Recorded Windows and Linux-software checks passed; the owner confirmed Windows
manual verification on 2026-11-25. This is not Linux manual verification and
does not claim native Linux MXC revalidation.

Core has no SDK dependency. Runtime's Builtin factory may return an array or
Promise; Builder awaits it in its existing startup cleanup boundary before
publication. Tool registration stays synchronous.

A private control exists before asynchronous native launch. SDK spawn establishes
the sandbox root; the actual Shell-start confirmation establishes command
readiness. A canceled pending spawn is retained until rejection or termination
of its late returned handle. Do not report a canceled startup as a successful command.

Both Sandbox and host-direct `exec` use managed records registered before
startup. The ProcessRegistry owns controls and captured output independently
of the Host's Tool execution records. Terminal status alone does not release
control ownership.
Pending managed cleanup keeps its resource reservation and cannot be evicted.
Session and Host cleanup visit unreleased controls even after terminal settlement.
Failure remains visible and prevents claiming cleanup/lock release succeeded.

On Linux SDK root spawn can precede mount/cwd setup failure. Confirm the trusted
initial Shell-start frame before command publication. The frame's PID is private
namespace data; the managed host PID is the SDK's positive root ID. Termination
uses the retained SDK handle and never signals a namespace PID on the host.

Yield releases only the initiating Turn's wait. It does not hand off the OS
process or disconnect cancellation from the initiating active Turn. Sandbox
root cleanup removes descendants; no detached descendant lifetime outside its
managed root is promised.

## Trusted bootstrap and environment

The fixed Node bootstrap runs inside MXC, not as a native helper/service. Host
creates one unique temp root outside Agent Home and grants the installed bootstrap
and its necessary package manifest read-only access. The bootstrap receives only Host-selected environment values,
not ambient or caller Node startup hooks.

One private stdin JSON envelope contains unchanged command, owned root, the shared
temporary directory and validated caller environment. Limit the UTF-8 envelope to
64 KiB and the initial stdout control frame to 4 KiB. Oversize/invalid inputs fail
explicitly.

Bind the root to a reserved Host-generated environment value; reject another root
even when writable. Verify existing-parent and final realpaths before using
directories; do not present lexical checks as a complete TOCTOU solution. Prepare
Windows-rewritten directories and stable private home/appdata/cache within the
owned root before user code. Set the child temporary directory to the shared
directory instead of a path inside the owned root: require an absolute value,
reject one equal to, inside, or an ancestor of the owned root, create it, and
reject a realpath that overlaps the owned root. Create it owner-only: a path that
is not a plain directory, is a symbolic link or reparse point, or is owned by
another user fails instead of being trusted, and on POSIX its mode is restricted
to the owner. The owned-root containment check
continues to apply to every other prepared directory. Windows keeps
`LOCALAPPDATA`/`USERPROFILE` on the root and sets `TEMP`/`TMP` to the shared
directory; Linux sets `TMPDIR` to it instead of `/tmp`.

Reserved path/bootstrap/offline/cache names cannot be overridden by caller env;
Windows matching is case-insensitive and duplicate case variants fail. Permitted
caller values, including intentional Node options, apply only to the user Shell.
Enforce offline npm for `none`; enabled network modes set the trusted npm offline
value to `false`. npm configuration names are reserved case-insensitively on
both platforms. Keep a private cache and disabled update notification. Never merge
or log the entire Host environment or caller values.

`PATH` is Host-selected on both Hosts: the Runtime Node directory followed by the
host `PATH`, joined with the Host delimiter, falling back only when the host
`PATH` is absent — to the `System32` directory under `SystemRoot` on Windows and
to `/usr/local/bin:/usr/bin:/bin` on Linux. The value is read when the Exec
environment is built, not from the policy snapshot, so the two reads may differ.
The plan supplies read grants and never this value. `PATH` remains a reserved
caller environment name, so parity follows the Host value and never a caller
override.

Launch original `cmd.exe /d /s /c` args with verbatim Windows arguments, without
concatenating setup commands or rewriting original paths/command text.
The private stdin envelope is not interactive command input; the user Shell has
stdin closed. Interactive-input support is not part of the Exec contract.

The Linux entry uses `/bin/sh -c`, prepares mounted owned HOME/cache and sets
`TMPDIR` to the shared temporary directory, without ComSpec/LOCALAPPDATA or
Windows directory rewriting. Root matching is case-sensitive. Everything else in
the namespace-private `/tmp` is discarded with the command. Bootstrap environment
remains Host- only; caller Node/preload variables apply only after preparation to
the actual Shell. Do not mount host HOME/Windows drives implicitly or auto-install
tools.

## Output and terminal semantics

Buffer child output until one startup frame reports actual Shell spawn. Host
validates and consumes that first frame only; later bytes are ordinary output,
including text resembling control messages. Native/entry failure before
readiness is not a successful start.

Normal EOF preserves Shell code and forwarded bytes. The internal post-exit
drain deadline is 1,000 ms, not a configurable command timeout. At cutoff or
read/forwarding failure, exit nonzero and emit an explicit incomplete-output
diagnostic including original Shell code. The adapter returns existing failed
outcome with available partial output, never success plus a warning. This differs
from the existing managed-output history truncation marker.

The Framework owns the total execution deadline and cancellation grace. The
adapter has no command-local deadline. Its cancellation uses the retained SDK
control; native exit must be confirmed before reporting canceled completion.
Native wait, stream closure and owned-root cleanup precede confirmed resource
release. A Host `outcome_unknown` does not establish exit or release. The
shared temporary directory is not removed.

Cleanup failure retains its owner and diagnostic. Retry only supported control
operations through existing bounded lifecycle hooks, not indefinite background
retries or invented recovery of a failed native handle.

## Limits and validation

No automatic project copy/rollback, resource-quota framework, Smart Approval,
MCP/Extension isolation or OS confinement of host file tools. Writable data can be
destroyed. Metadata visibility, tool compatibility and implicit OS access must
be described honestly. Directory entry names outside grants remain observable
even where content reads are denied; that is an observed native property, not a
designed permission. Shared software file/search checks do not reproduce all
OS access or eliminate concurrent path-replacement races. Policy/check errors
propagate explicitly; dangling links encountered by listing are not silently
treated as policy-denied entries.

Required focused checks cover configuration/preservation, SDK startup failure
without publication, caller-hook separation, startup frames, precise drain
threshold/failure, original output/cwd, pending-start Abort, live snapshots,
confirmed exit and retained cleanup, Session/shutdown and installed bootstrap/native
assets. Real Windows tests verify allowed/denied content, metadata, aliases,
network denial, the private root and its cleanup, the shared temporary directory
surviving a command, being readable by a later host tool and being owner-only,
deny precedence for that directory, and process-tree termination. Real Linux tests verify the same
shared-directory behavior through `TMPDIR` and confirm that the remainder of
`/tmp` stays namespace-private. An ungranted path is refused with an access-denied
error on Windows and is simply absent under the private `/tmp` view on Linux;
diagnostics must not describe one behavior as the other. Real Linux tests also
verify that a command installed in an eligible host `PATH` directory resolves by
name inside `bubblewrap`, that the child `PATH` is the Node directory followed by
the host value with the fixed list as the absent-`PATH` fallback, and that host
`/tmp`, the host temporary directory and every shared exclusion stay ungranted;
the Host-neutral derivation retains the existing Windows fixed-drive and
exclusion assertions.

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

Network-mode checks cover native policy mapping, reserved npm environment
variants, configuration projection/preservation and unavailable capabilities.
Windows native checks verified public HTTPS, `npm config get offline` returning
`false`, preserved denied-file access, host-loopback denial in `none`/`outbound`,
and successful host-loopback access in the third mode. The public HTTPS case is
opt-in with `MY_AGENT_TEST_MXC_NETWORK=1`; ordinary runs do not require internet.
WSL checks verified default isolation and startup rejection for missing outbound
helpers and unsupported host-loopback allow. Live Linux outbound networking is
not claimed by those checks.

Native ABI migration, lint/build/package and existing approval/Exec regressions
must pass. No other-platform or absolute escape-proof guarantee follows from
Windows fixture results. Diagnostics disclose SDK behavior without storing secrets.

## Related decisions and contracts

[ADR-028](../decisions/adr-028-mxc-windows-exec.md),
[Tools and Hooks](tools-and-hooks.md), [Approval Lifecycle](approval-lifecycle.md)
and [Configuration](configuration.md) retain their separate authorities.
