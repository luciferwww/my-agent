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

## Scope and configuration

`agents.sandbox` is global, file-backed and applied. Builtins Environment owns
the leaf validator/defaults; Platform composes it; Runtime publishes one
`SandboxRuntime` value: the normalized configuration, the filesystem plan, the
native command runner, the dependency reads and the shared Exec temporary
directory. Bootstrap publishes generation 0 from the startup configuration, and
a Settings save publishes a later generation without a Host restart.

Publication is one reference switch with capture, like Agent policy. A Root Turn
captures the generation at admission; its Child Turns inherit that capture; an
issued Smart evaluation and a delivered approval keep it. The filesystem plan
therefore changes at a Root Turn boundary and never inside an admitted Turn,
because the system prompt already reported the host temporary directory and the
shared Exec temporary grant computed from that plan.

```typescript
interface SandboxConfig {
  readonly enabled: boolean;
  readonly network: 'none' | 'outbound' | 'outbound-and-loopback';
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly deny: readonly string[];
}
```

Omission resolves to disabled and empty configured lists. Concrete absolute local
paths are supported, not globs, UNC/device policy roots or per-Agent overrides.
Invalid recognized fields fail with configuration field paths.

Path access keys are `read` (read-only), `write` (read/write, not write-only),
and `deny` (denied content access under native precedence). These are my-agent
configuration and Settings names. The adapter maps them to MXC SDK
`readonlyPaths`, `readwritePaths`, and `deniedPaths`, respectively.
The old my-agent configuration keys are rejected, not aliases; existing Agent
Home documents must rename them without changing their path values.

Runtime Settings exposes the independent `agents:sandbox` section with enabled,
network and all three path lists. It reports the resolved saved values, the last
applied generation's values, Host platform, revision and application status, and
carries no restart marker of its own: a saved difference is either applied or
explicitly failed. Its editor lives under Agents global settings, not per-Agent
configuration. The save pipeline validates through the Builtins-owned leaf and
changes only `agents.sandbox`, preserving unrelated current file data; credentials
are not accepted.

A save then prepares a candidate generation off the current publication:
dependency reads, eligible host `PATH` reads recomputed for the candidate
configuration, the shared Exec temporary directory, the filesystem plan, and the
native runner with its Host capability probe. Publication happens only when every
preparation step succeeds, and the result reports realized warnings, including the
host-loopback risk. A known failure before publication restores the previous saved
value and reports the file state and rollback outcome, exactly as the LLM section
does; an uncertain thrown publication error reports unknown state and does not
attempt rollback. Neither case degrades to host-direct execution, and neither
publishes a weaker network mode. Saving values equal to the applied generation
clears any pending difference without another publication. Native capability is
checked during preparation and revalidated by the backend at launch.

Enabled means Windows MXC BaseContainer, initially public Node SDK 1.1.0 on Node
24.21+ within Node 24 LTS. Off means unchanged host-direct execution without SDK
load/probe. Unavailable or unmet enabled policies fail; no backend, permission or
host-direct fallback. The accepted Linux extension selects bubblewrap through the
same SDK and requires operator-provisioned tools; macOS remains unsupported.
Linux paths and environment keys are case-sensitive. Reject configured mounts,
including resolved aliases, that replace/expose the host `/tmp` or its parent,
and denies that block required temp access. A configured path strictly below host
`/tmp` is permitted: it is bound into the namespace-private `/tmp` view.

The execution directory is the ordinary resolved `cwd`, not a grant. Explicit
read/write/denied paths, necessary runtime/OS reads, owned private temporary data
and execution-volume metadata form the effective request. Host tools never
receive that native baseline. The Exec projection emits plan read grants as
read-only, plan write grants as read-write except where the same canonical root
is also read-only, and the deny overlay unchanged; the private Exec root is
always read-write. The shared temporary directory below is required in addition
to the private Exec root: a deny rule or a read-only grant covering it fails the
command before launch instead of falling back to a private directory. Follow
native path/alias precedence; report baseline OS access rather than claiming
configured lists are the entire filesystem. Do not implicitly write-enable Agent
Home/cwd.

`network` defaults to `none`. With Sandbox enabled:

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
Sandbox-off still means host-direct execution, regardless of the saved network
mode.
Approval remains separate: `manual` still requires Exec approval, `allow_all`
does not remove confinement, and Tool-name deny stays final.

## Ownership and publication

### Host file-tool policy

With Sandbox enabled, Runtime publishes one immutable `FilesystemPlan` per
generation from
dependency reads plus configured read/write/deny, eligible host `PATH`
directories, and one `exec-temp` write grant for the shared Exec
temporary directory on Windows and Linux. The host file-tool
`FilesystemPolicy` and `SandboxFsBridge` are derived from that plan, and the
Exec adapter projects its MXC filesystem request from the same plan, plus at
most one per-run Session files root that is checked against the plan before it
is projected. Host tools perform admitted reads and writes through the bridge; an
authored grant is not re-interpreted by a second allowlist. Explicit System32, Node,
Bootstrap/manifest and selected Linux npm
reads are dependency grants, not persisted user path lists. Native OS access
and the per-Exec private root remain backend runtime facts and are never added
to the host-tool plan; the shared temporary directory is the single native
exception, authored in the plan so host tools and Exec consume one grant, and the
per-run Session files root is the single per-run exception, projected for that
launch only.
Uncovered paths are denied. With Sandbox disabled, these tools
and Exec use host permissions without a plan, policy, or bridge.

On both Hosts, Runtime reads the host `PATH` when composing the Sandbox policy,
and existing resolved directories in it are candidates for read-only access.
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
under Sandbox Write.

Directory rules cover descendants and new files; same canonical path uses
deny > read > write, with most-specific child rules taking precedence.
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
destination for deliverables and files that need to be kept in both Sandbox modes.
Scratch files belong in the command's temporary directory, not in Session files.
With Sandbox enabled that directory is the shared `exec-temp` grant, not a
directory inside the private root: it survives the command and host file tools
can read what a command wrote there, so a generated file can be handed over in a
later call. The prompt reports its absolute path and keeps Session files as the
deliverable destination. The framework does not clean it up and the prompt asks
the model to remove what it created. When tools are visible, the prompt also
reports the host system temp path if Sandbox is disabled or the existing
filesystem policy allows writing there. It is the default for temporary files
that do not need to be kept, even across multiple tool calls, but only for
tools that can write to the same host filesystem. Remote or separately
sandboxed tools may use different paths. The prompt asks the model to clean
up its own temporary files. This adds neither a sandbox grant nor automatic cleanup to
Session files. Runtime prepares the
Session directory before building
the system prompt. The prompt recommends an absolute path inside that directory
only when preparation succeeds and a built-in writer is visible. With Sandbox
enabled, the file policy must also allow the Session grant. For each file-tool
call, Runtime resolves the effective plan from the trusted Turn; the file-tool
contribution and bridge consume that plan. Dynamic Approval checks declared read
and write operations against the same effective policy regardless of tool origin,
before asking for consent. Approval does not replace enforcement by the I/O
backend. The grant does not override configured read-only or denied paths and
does not apply to delegated Turns. When Sandbox is enabled, `exec` for a
root Chat Turn also receives that Session's `work/<sessionId>/files` as one
additive write root for that run. Runtime resolves the root from Agent Home,
requires that exact shape, and rejects a link, junction or other reparse point at
any component. The rule applies for the launch only: nothing is recorded on the
directory, and no handle or lease is held. If the root fails validation the grant
is not applied, the command still runs under baseline policy, and the result
reports that Session files were unavailable.
The default `exec` working directory and existing permissions are unchanged.

Tool approval no longer treats Home-external paths specially, including when
Sandbox is off. Normal allow/deny, mandatory manual Exec approval and absence
of bypass remain. This intentionally widens off-mode allowed host file access;
it is not an implicit resource grant while Sandbox is enabled.
Recorded Windows and Linux-software checks passed; the owner confirmed Windows
manual verification on 2026-11-25. This is not Linux manual verification and
does not claim native Linux MXC revalidation.

Core has no SDK dependency. Runtime's Builtin factory may return an array or
Promise; Builder awaits it in its existing startup cleanup boundary before
publication. Tool registration stays synchronous.

A private control exists before asynchronous native launch. SDK spawn establishes
the sandbox root; the actual Shell-start confirmation establishes command
readiness. A canceled pending spawn is retained until rejection or termination
of its late returned handle. Do not publish a successful background ID after Abort.

The existing ProcessRegistry owns managed controls and private foreground-sandbox
controls. Foreground entries are invisible and do not count against managed
capacity/history. Terminal status alone does not release control ownership.
Pending managed cleanup keeps its resource reservation and cannot be evicted.
Session and Host cleanup visit unreleased controls even after terminal settlement.
Failure remains visible and prevents claiming cleanup/lock release succeeded.

On Linux SDK root spawn can precede mount/cwd setup failure. Confirm the trusted
initial Shell-start frame before command publication. The frame's PID is private
namespace data; the managed host PID is the SDK's positive root ID. Termination
uses the retained SDK handle and never signals a namespace PID on the host.

Pure host-direct foreground behavior and normal Tool/Process presentation remain
unchanged. Immediate-background startup now retains Parent Abort until handoff;
yield retains it until promotion. Parent Abort cannot terminate a handed-off
process. Root completion removes descendants; no detached descendant lifetime
outside its managed root is promised.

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

Use a single adapter command deadline with existing foreground default and
explicit/no-timeout managed rules; do not let SDK and adapter independently
settle results. Deadline/Abort/manual kill use the retained SDK control; native
wait, stream closure and owned-root cleanup precede confirmed release. The
shared temporary directory is not removed. The
Framework keeps its existing outer deadlines and terminal precedence.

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
threshold/failure, original output/cwd, pending-start Abort, handoff, terminal and
foreground retained cleanup, Session/shutdown and installed bootstrap/native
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
