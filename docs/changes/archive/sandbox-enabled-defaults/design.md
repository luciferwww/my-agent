# Sandbox Enabled Defaults

> Status: Completed; validated on 2026-12-20; owner-accepted and archived on 2026-12-20
> Date: 2026-12-19
> Design direction: Locked to a tri-state Sandbox mode (`off` / `permissive` /
> `strict`) on 2026-12-19; `strict` preserves current enabled semantics and
> `permissive` uses the Codex-style broad-read/narrow-write baseline
> Endorsed additions for `permissive`: explicit platform system read roots,
> system/Agent Home protections, and the `~/.ssh` hard deny accepted on
> 2026-12-19; built-in protections are hard/non-overridable and reuse existing
> plan rules. Scope is intentionally kept minimal (see §4.3 and §7)
> Classification: Architecture Slice (candidate)
> Scope: Replace the binary `agents.sandbox.enabled` contract with
> `agents.sandbox.mode` and retain independent `network`, `read`, `write`, and
> `deny`
> Delivery artifacts:
> [implementation Plan](plan.md) (Implemented and validated),
> [ADR-039](../../../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md)
> (Accepted 2026-12-20),
> [applied specification revisions](spec-revisions.md) (Sandbox Execution,
> Configuration and Approval Lifecycle).
> Authority: This Change record is non-authoritative. Current contracts live
> in the owning Specifications and accepted ADRs.

## 1. Problem and confirmed direction

The owner initially kept the binary `agents.sandbox.enabled` control. On
2026-12-19 review the owner changed that decision and accepted a tri-state
mode: `off` / `permissive` (宽松) / `strict` (严格). **Current
`enabled: true` behavior is `strict`**; `permissive` is the new opt-in broad
default discussed here.

Today, strict enabling is closer to an allowlist maintenance mode than to a
usable default:

- Host file tools derive a default-deny policy from the shared `FilesystemPlan`.
  An ordinary local directory is unreadable unless it is covered by dependency
  reads, an eligible host `PATH` entry, a configured `read`/`write` path, the
  shared Exec temporary directory, or the per-run Session files grant.
- Agent Home and the process working directory are not implicit grants. With an
  empty `read`/`write` configuration, most ordinary work is refused.
- Exec receives the same explicit plan grants plus MXC's native OS baseline. Its
  default `cwd` (Agent Home) is not a grant, so a default command can fail until
  a path is added.
- Every new project or one-off directory read requires editing configuration.
  The owner reports frequently turning Sandbox off simply to finish normal work.

The intended direction is therefore to preserve explicit-only behavior as
`strict`, while adding `permissive` as a mode whose default policy is worth
keeping enabled.

On 2026-12-19 the owner selected **Codex's permission model as the `permissive`
baseline**: broad local read, narrow write, built-in protected carve-outs, and
fail-closed enforcement. Built-in denies for sensitive system files, the listed Agent Home state paths,
and `~/.ssh`, plus Smart Reviewer, are accepted as additional layers for
`permissive`; they supplement, not replace, the hard path policy. This draft records the survey, the adapted Codex baseline for
`permissive`, and the remaining decisions before implementation. It does not
approve a security-boundary change.

## 2. External MXC design survey

Several public agents wrap Microsoft MXC directly or map their permission model
onto MXC. Their usability choices differ, but a few patterns recur.

| Project | Default filesystem posture | Protection and escape model | Relevant observation |
| --- | --- | --- | --- |
| **OpenAI Codex** (`codex-rs/mxc-sandbox`) | Canonical Codex permission profile, including protected metadata carve-outs. Default read access includes local volumes but excludes unrelated network shares; writable volume roots expand only to their immediate children. More-specific paths override ancestor grants; MXC BaseContainer enforces same-path `deny > read-only > read-write`, while Codex's in-policy equal-entry precedence is `deny > write > read`. | Native deny paths depend on the host capability probe; unsupported launch fails rather than falling back to another backend or unsandboxed execution. Its README claims read-only volume roots recurse, but MXC documents that a volume-root grant does not cascade; on this host the claim did not hold for `C:\` (see [Spike Results](spike-results.md)). | Shows a workable **broad-read / narrow-write** model with explicit deny carve-outs and strict no-fallback behavior; Windows broad-read needs an immediate-child expansion workaround. |
| **OpenCode MXC plugin** (`universal-opencode-sandbox`) | Defaults to `workspace-write`: the workspace, system temporary directory, and configured `writable_roots` are writable. Reads are allowed by the MXC/native baseline except default-denied credential stores. `read-only` mode removes writes. | Default-denied paths cover identity directories, cloud/CLI credentials, package-manager tokens, and other agent CLI credentials. Config/state live outside the workspace; protected paths (`opencode.json(c)`, `.opencode`, `.claude`, `.agents`) cannot be written by sandboxed commands. An optional `unsandboxed` policy (`deny`/`ask`/`allow`) exposes a separately approved one-command escape tool instead of globally toggling the sandbox. Fails closed when the backend cannot enforce. | Shows **workspace-write**, a curated **credential deny list**, self-config protection, and per-call escalation instead of requiring the whole sandbox to be turned off. On Windows, the plugin notes that ProcessContainer cannot enforce read-only carve-outs beneath a writable root, so protected paths are denied outright. |
| **pi-outpost** | Shell is restricted to an explicit whitelist: project root, temporary directory, tools reachable from `PATH`, selected system installations, and `sandbox.readOnlyPaths`. Its own file tools are separately checked in software against the project root and selected read-only skill paths. | No automatic home directory or whole-drive read; refuses commands when the runner/canary fails; never falls back unconfined. | Shows **workspace-root confinement** on both shell and file tools, but at the cost of requiring explicit toolchain/home grants. |
| **CodeAlta** | Runs commands and file tools in a worker inside the container. Built-in `workspace` and `strict` profiles resolve to explicit read-write workspace roots, read-only tool/attachment/skill directories, protected entries, and denied secret stores. | Protected entries are held on Windows; missing protected entries are denied; secrets are denied wherever a grant would reach them; no unsandboxed fallback. | Confirms that giving **file tools the same enforced policy as shell commands** is a valid design, and that a workspace concept is central to usable defaults. |
| **Apache Maka** (Codex-derived MXC adapter) | Policy can use a `Read` or `Deny` default. With `Read`, reachable local volume roots become read-only grants; with `Deny`, only explicit rules are granted. Longest path wins; same-path `deny > write > read`. | Unsupported policy features fail before launch; no silent downgrade. Windows execution requires a read-default policy without deny globs in its account-backed mode; volume-root grants are expanded into current immediate children as a launch snapshot because MXC volume roots do not cascade. | Shows **volume-root child expansion** as an MXC-compatible implementation pattern for broad drive read. |
| **entrabot** | Planned MXC execution policy is positive-allowlist-only, default-deny/fail-closed; credentials and secrets never enter the sandbox. | Operator ceiling can only be narrowed; unsupported backend capability fails closed. | A strict-allowlist alternative; useful for privileged automation but heavy for everyday coding. |
| **OpenAdminOS** | Script execution must explicitly list read-only/read-write roots; `cwd` is not treated as a grant. | Experimental MXC path is fail-closed and keeps a host broker in front. | Confirms that MXC (`cwd` not a grant) requires an explicit higher-level workspace/default policy. |
| **AXIS / OpenShell / WABOX** | AXIS maps explicit grants while retaining native OS baseline; OpenShell maps policy to MXC read-only/read-write grants; WABOX presets add PATH/tool reads and workspace write roots. | Fail closed or reject unsupported requests; AXIS documents that system locations and registry remain readable under BaseContainer's native baseline. | Reaffirms that MXC itself is a grant/deny mechanism; usability comes from the application's default policy, not from MXC deciding what "ordinary" files are. |

Links used for this survey:

- [Codex MXC adapter README](https://github.com/openai/codex/blob/main/codex-rs/mxc-sandbox/README.md)
- [Codex MXC policy preparation](https://github.com/openai/codex/blob/main/codex-rs/mxc-sandbox/src/policy.rs)
- [universal-opencode-sandbox README](https://github.com/benjaminfrombe/universal-opencode-sandbox/blob/main/README.md)
- [universal-opencode-sandbox policy](https://github.com/benjaminfrombe/universal-opencode-sandbox/blob/main/src/policy.ts) and [wire mapping](https://github.com/benjaminfrombe/universal-opencode-sandbox/blob/main/src/wire.ts)
- [pi-outpost sandboxing guide](https://github.com/laurentftech/pi-outpost/blob/main/docs/sandboxing.md)
- [CodeAlta sandbox design](https://github.com/CodeAlta/CodeAlta/blob/main/doc/sandbox.md)
- [Apache Maka sandbox overview](https://github.com/apache/maka/blob/main/platform/sandbox/README.md) and [MXC policy translation](https://github.com/apache/maka/blob/main/platform/sandbox/src/windows/mxc/policy.rs)
- [entrabot MXC design](https://github.com/microsoft/entrabot/blob/main/designs/DESIGN-mxc-sandbox.md)
- [OpenAdminOS sandboxed code](https://github.com/OpenAdminOS/OpenAdminOS/blob/main/docs/gitbook/trust/sandboxed-code.md)
- [AXIS Windows MXC notes](https://github.com/ROCm/axis/blob/main/docs/windows-mxc-1.md) and [OpenShell MXC driver](https://github.com/ai-openshell/openshell/blob/main/crates/openshell-driver-mxc/README.md)
- [WABOX policy builder](https://github.com/Vinayak-RZ/WABOX/blob/main/src/policy/build-policy.ts)

### 2.1 Patterns worth borrowing

1. **Usable defaults normally combine readable scope with narrow writable scope.**
   Codex, Maka, and the OpenCode plugin do not require users to enumerate every
   directory they want to read. They grant a recognizable read base (local
   volumes or the native baseline) and restrict writes to a workspace/temp/
   explicit roots. pi-outpost and CodeAlta are stricter because they define a
   clear project workspace and only need grants outside it.
2. **The application layer must supply the missing default.**
   MXC's `cwd` is not a grant, and native ACL/mount baselines differ by backend.
   A usable agent needs its own workspace/default-read policy.
3. **Credential stores and self-configuration are hard carve-outs.**
   Broad read is paired with a default-denied credential list; writable roots
   must not let a sandboxed command rewrite the sandbox configuration or
   policies. Codex uses protected metadata carve-outs; OpenCode protects its
   config/state and selected workspace control files.
4. **Fail closed and explicit escape, not silent fallback.**
   All surveyed projects fail unsupported launches. OpenCode adds an explicit
   approval-based one-command escape rather than encouraging a global off
   switch; pi-outpost and Codex simply fail closed. Our separate approval mode
   is not a sandbox escape path today.
5. **Existing path precedence is common.**
   Longest/most-specific path wins; same-path `deny` wins; MXC and Codex allow
   more-specific child grants under broader rules. Backend limitations still
   matter: Windows ProcessContainer cannot enforce a read-only child beneath a
   writable parent in the current adapter usage, so protected writes need an
   actual deny or separate design.

## 3. Current my-agent facts and friction points

The current stable contract is in
[Sandbox Execution](../../../specifications/sandbox-execution.md). Relevant
implementation points:

- [Sandbox configuration](../../../../src/builtins/tools/environment/process/sandbox/config.ts)
  is currently `{ enabled, network, read[], write[], deny[] }`; this Change
  replaces boolean `enabled` with `mode: off | permissive | strict`. Omission
  defaults to `off`; `network` defaults to `none`. `agents.sandbox` is global
  and hot-applied.
- [Filesystem plan](../../../../src/builtins/tools/environment/common/filesystem-plan.ts)
  returns no plan when `off`. When `strict` it preserves current `enabled:
  true` behavior: dependency reads, eligible host `PATH` reads, configured
  `read`, configured `write`, one shared `exec-temp` write root, and later the
  per-run Session files write root. `permissive` adds this Change's broad-read
  baseline and protections.
- [Filesystem policy](../../../../src/builtins/tools/environment/common/filesystem-policy.ts)
  resolves the most specific rule; same-path priority is
  `deny > read > write`; unmatched paths are denied for host file tools.
- Exec maps the plan into MXC `readonlyPaths`, `readwritePaths`, and
  `deniedPaths`; its native OS baseline remains for Exec. Host file tools never
  inherit that native baseline.
- Runtime has no project/workspace abstraction. Relative file-tool paths resolve
  against Agent Home, standalone Host rejects `--workspace`, and default Exec
  `cwd` is Agent Home. Agent Home and cwd are explicit non-grants today.
- A Root Turn captures the current Sandbox generation; later Settings changes
  apply to later Root Turns without restarting the Host. A running Turn keeps
  its generation. The Windows volume-root child snapshot is part of the Root
  Turn's captured effective plan, so it is refreshed when a new Root Turn
  starts and stays fixed for that Turn and its Child Turns.

Therefore, with `mode: strict` and empty path lists, ordinary user files are
not readable through host tools, and default-cwd Exec commands lack their own
working files. That is the direct source of the reported friction.

## 4. Locked direction: tri-state mode with Codex baseline in permissive

The owner locked the Codex permission model as the basis for `permissive` and
kept current `enabled: true` behavior as `strict`.

### 4.0 Mode contract

Replace binary `agents.sandbox.enabled` with tri-state
`agents.sandbox.mode: off | permissive | strict`:

- **`off`** (default when omitted): no filesystem plan, no sandbox runner, no
  volume-root scan; host tools and Exec behave as today with Sandbox disabled.
- **`strict`**: exactly current `enabled: true` explicit-authorization
  semantics — dependency reads, eligible host `PATH` reads, configured
  `read`/`write`, configured `deny`, shared `exec-temp`, and Session files
  grants. It has no implicit fixed-drive/platform/home read baseline and no
  new permissive-mode hard denies or `.git` write-block. Existing validation,
  precedence, fail-closed launch behavior, and `network`/approval controls
  remain. When an explicit configured rule targets a Windows volume root,
  per-Root-Turn immediate-child expansion still applies so that explicit rule
  is effective under MXC.
- **`permissive`**: has the explicit controls plus the Codex-style broad-read
  baseline, platform roots, protected carve-outs, and hard denies in §4.1–4.3.
  Configured `deny` narrows this baseline; configured `read`/`write` cannot
  reopen hard protections.
- `network`, `read`, `write`, and `deny` remain independent of mode and retain
  their existing shapes. Mode changes are captured per Root Turn like other
  Sandbox settings without a Host restart.
- Migration must not broaden old configs: legacy `enabled: true` maps/semantics
  to `strict`, and `enabled: false`/omission maps to `off`. Canonical runtime
  configuration uses `mode` only; release notes state the contract change.

### 4.1 Locked `permissive` model

1. **Broad read baseline in `permissive`.**
   - Windows: every accessible **fixed local drive** (`DRIVE_FIXED`) is
     readable. MXC BaseContainer deliberately does not cascade a volume-root
     grant (confirmed by the 2026-12-19 Spike), so a Windows volume-root rule
     is derived into its current immediate children when the Root Turn
     captures its effective plan: each existing child receives the same
     read/write access as the root rule. This applies to the default
     fixed-drive baseline and explicit configured `read`/`write` rules that
     name a volume root. The snapshot covers current children and their
     descendants for that Root Turn and its Child Turns; root-level entries
     created mid-Turn are not covered until the next Root Turn captures a new
     effective plan. Inaccessible volumes are skipped; built-in denies and
     protected metadata still win. Removable drives,
     CD-ROM/optical media, mapped network drives, UNC roots, and unrelated
     shares are not implicitly readable or enumerated; they join the read
     scope only through explicit `read`/`write` rules. This is intentionally
     narrower than Codex's "every non-remote volume" filter: the owner accepted
     fixed-drive-only defaults for my-agent. Current configuration rejects
     UNC/device policy roots, so they remain outside supported policy scope
     rather than gaining a silent exception.
   - Linux grants an explicit ordinary local-filesystem read baseline without
     exposing virtual or process filesystems (`/proc`, `/sys`, `/dev`, `/run`)
     or sensitive system files. The baseline is an explicit platform root list
     plus the current user's home directory, not a recursive read of `/`
     patched with deny rules; the exact list is specified in §4.3.
   - Platform system roots are ordinary read grants in the shared
     `FilesystemPlan`, not merely an Exec backend fact. Host file tools and
     Exec consume the same readable scope; Exec's native OS baseline remains an
     additional backend fact, not the source of the host-tool default.
   - All platform roots are read-only baseline entries. A more-specific
     explicit `write` rule may name a writable child, but system roots
     themselves never grant write access, and the result still passes backend
     capability validation.
2. **Narrow write.**
   - In both enabled modes, writes remain limited to configured `write` roots,
     the per-run Session files root, and the shared Exec temporary directory.
   - No automatic Agent Home or `cwd` write grant. Agent Home owns
     configuration, sessions, memory and logs; it is not Codex's project
     workspace, so it must not become the default project writable root simply
     because relative paths resolve there.
   - my-agent has no workspace/project-root abstraction today. Until a
     deliberate workspace model is accepted, configuring `write` for a project
     remains the way to edit outside Session files and temp. Do not add
     `--workspace` or a hidden launch-directory grant as part of this Sandbox
     default change.
3. **Protected carve-outs in `permissive`.**
   - Adopt Codex's protected metadata concept only for an existing direct `.git`
     entry whose parent is an explicitly configured `write` root: it remains
     readable but is hard write-blocked as specified in §4.3.5, with no extra
     alias/junction-target hardening in this Change. Other metadata names
     (`.agents`, `.codex`, `.aws`) are not built-in protected. This write
     protection is hard: an explicit configured `write` rule cannot reopen
     `.git` or its descendants in `permissive`.
   - Add a short, fixed default deny set for sensitive system files under
     granted roots, my-agent's own control/state files, and the current user's
     `~/.ssh` directory, as specified in §4.3. In `permissive`, built-in
     denies are hard and cannot be reopened by a more-specific configured
     `read`/`write` rule; `mode: off` remains the global escape. `strict`
     deliberately retains old explicit-only semantics and does not add these
     implicit hard protections.
   - Do not extend `~/.ssh` into a curated home credential-directory denylist:
     arbitrary `~/.xxx` directories (including `.aws`, `.gnupg`) are not
     built-in denied. Users can add configured `deny` rules when they need
     stricter home coverage.
   - Smart Reviewer is a complementary semantic check for proposed reads and
     Exec calls. It is not the enforcement boundary: it may fail or misjudge,
     fast paths can bypass it, `allow_all` bypasses it, and a shell command's
     actual file accesses are not all visible from command text. Hard path
     denies and protected metadata remain authoritative.
4. **Path precedence.** Keep most-specific path wins. For equal canonical paths,
   retain my-agent/MXC `deny > read > write`. Codex's own policy entries use
   `deny > write > read`, but its MXC output relies on BaseContainer's stricter
   equal-path precedence; retaining my-agent's stricter existing rule avoids a
   host-tool/MXC mismatch. For ordinary (non-hard-protected) paths, a
   more-specific `write` child under a read-only baseline root is expected to
   win, matching Codex (for example, a read-only volume root with a project
   `write` child).
5. **Fail closed, no fallback.** Both enabled modes rely only on the pinned
   platform/SDK combinations covered by native conformance tests; `probe()`
   acceptance is not proof of plan enforcement. Static preparation rejects
   unsupported platforms, versions or config shapes and retains the existing
   native Host capability probe for static mode inputs, network requirements
   and configured/default deny-path support. A per-Root-Turn derivation
   failure, native request rejection or launch failure fails that Turn or
   command visibly, without host-direct or weaker-policy fallback and without
   pretending to roll back an already published Settings generation.

### 4.2 Deliberate adaptations from Codex

| Codex concept | my-agent adaptation | Reason |
| --- | --- | --- |
| Workspace root is writable by default | Explicit `write` roots remain the narrow write scope; workspace model deferred | my-agent has no project workspace, and Agent Home is configuration/state, not a project |
| Every non-remote volume joins implicit read scope | Only `DRIVE_FIXED` volumes join implicit read scope; removable/optical/network volumes require explicit rules | Reducing accidental exposure of USB media and mapped shares is preferred for everyday use |
| UNC or policy-cwd share can join implicit read scope | No implicit UNC/network-share read; current policy roots are local absolute paths | Existing configuration contract rejects UNC/device roots; explicit support would be a separate change |
| Platform roots are mostly an Exec/native baseline concern | System roots are ordinary shared-plan read grants | Keeps host file tools and Exec readable scope consistent without adding a new rule type |
| Codex config-level equal-path precedence `deny > write > read` | Keep `deny > read > write` for equal paths | Already my-agent's contract and MXC BaseContainer's strictest-access rule |
| Protected workspace metadata names | Keep only `.git`; drop `.agents`/`.codex`/`.aws`; `.git` stays readable but write-blocked | `.git` is the only universal project metadata with direct hook/config write risk; avoids arbitrary metadata names |
| Curated home credential denylists in some surveyed agents | Hard-deny only the current user's `~/.ssh` for read and write; other home dot-directories remain broad-read unless configured `deny` | SSH private keys/config are a high-value, well-defined store; a broader `~/.xxx` denylist is arbitrary and breaks normal home tooling |
| Codex protects `CODEX_HOME` mainly from capability writes | Agent Home configuration/state is deny-read and deny-write by default | Agent Home is both the relative-path base and Exec's default cwd, so read exposure is higher than Codex's project workspace |

The owner's acceptance of this direction applies to opt-in `permissive` mode;
`strict` preserves existing `enabled: true` behavior, so migrating old configs
does not silently broaden them. Explicit `deny` rules narrow `permissive`.
The new mode contract and migration mapping must be stated in the future
authority change.

### 4.3 Platform system roots and built-in protections

On 2026-12-19 the owner endorsed adding Codex-style platform system read roots
and the protections below **for `permissive` mode**, with a **minimal scope**:
all rules reuse the existing `FilesystemPlan` grants/denies pattern. Add only
one `'permissive-baseline'` value to the existing grant `sources` field and one
separate hard-deny path list using ordinary deny semantics; no new rule kinds
or generic provenance/rule engine are introduced, and edge-case hardening
beyond existing canonical path handling is out of scope.

#### 4.3.1 Platform default read roots (`permissive`)

In `permissive`, these roots are ordinary **read-only** grants in the shared
`FilesystemPlan`. Host file tools and Exec see the same readable scope, and
Exec's native OS baseline remains an additional backend fact rather than the
source of the host-tool default. `strict` adds none of these implicit roots.

**Windows**

- Resolve `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, and
  `%ProgramData%` through the corresponding OS APIs rather than hardcoding
  `C:\Windows`.
- The broad-read baseline is every accessible `DRIVE_FIXED` volume. Removable
  drives, CD-ROM/optical media, mapped network drives, and UNC roots require
  explicit `read`/`write` configuration.
- **Volume-root special handling (owner accepted 2026-12-19).** MXC BaseContainer
  documents that a volume-root grant does not cascade. When a Root Turn
  captures its effective `FilesystemPlan`, for every rule whose root is a
  Windows volume root (`permissive` default fixed drives, and explicit
  configured `read`/`write` roots in any enabled mode), enumerate its current
  immediate entries (files and directories) and add each as a grant with the
  same access; do not rely on the root grant to cover descendants. Skip
  inaccessible/unavailable volumes.
  The snapshot is stable for that Root Turn and every Child Turn sharing it;
  a new root-level entry created after capture is covered by the next Root
  Turn without restarting the Host. The volume root itself is not retained as
  a grant; Exec's existing `enumeratePaths` derivation still sees the drive
  root from the expanded child grants. This is the Maka-style snapshot shape
  verified by S11 in [Spike Results](spike-results.md); file entries use the
  same ordinary grant path as dependency reads. Existing most-specific
  precedence and hard protections remain in force for every expanded child;
  expansion never reopens a `permissive` built-in deny or protected metadata
  path.
- In `permissive`, Windows system roots are normally covered by a fixed drive;
  adding them explicitly is optional and changes nothing about the readable
  scope.

**Linux**

- Platform read roots:
  `/bin`, `/sbin`, `/usr`, `/usr/local`, `/etc`, `/lib`, `/lib64`, `/opt`,
  `/snap`, `/nix/store`, and `/run/current-system/sw`.
- User-data read root: the current user's home directory, resolved from the OS
  user account database. Other users' homes and other mounts (`/srv`, `/mnt`,
  `/media`) require explicit `read`/`write` configuration.
- Do not implicitly grant `/proc`, `/sys`, `/dev`, `/run` as a whole, `/var`,
  or `/root`. `/run/current-system/sw` is the sole explicit NixOS exception.
- Do not implement Linux broad read as "grant `/` then deny exceptions".

**macOS**

- Out of scope: the current `FilesystemPlan` platform union is
  `win32 | linux`.

#### 4.3.2 Sensitive system paths (`permissive` default denies)

These denies are built into `permissive` where the corresponding broad root
is granted; `strict` retains only configured `deny`.

**Linux**

- `/proc`, `/sys`, `/dev`, `/run` (except `/run/current-system/sw`), `/var`,
  and `/root` are not part of the read baseline; no extra deny entries are
  needed for them.
- Sensitive paths inside the granted `/etc` root are built-in denies:
  `/etc/shadow`, `/etc/gshadow`, `/etc/sudoers`, `/etc/sudoers.d`,
  `/etc/ssh`, `/etc/ssl/private`. `/etc/ssh` is a directory deny; no wildcard
  or pattern rule is introduced.
- Device access is not modeled as a host-tool plan grant. Exec keeps its
  native MXC baseline for required devices (`/dev/null`, `/dev/urandom`,
  tty/pts, and `/dev/net/tun` where required for `outbound`).

**Windows**

- Files and directories inside the fixed-drive baseline are built-in denies:
  `pagefile.sys`, `swapfile.sys`, `hiberfil.sys`, `%SystemRoot%\MEMORY.DMP`,
  `System Volume Information`, and `$Recycle.Bin`.
- OS ACLs also restrict several of these; the built-in deny is defense in
  depth. Removable/optical/network volumes are already outside the baseline by
  §4.3.1.

#### 4.3.3 Home `.ssh` hard protection (`permissive`)

In `permissive`, the current user's home `~/.ssh` directory is a built-in
**hard read+write deny**, resolved from the OS user profile/account database
rather than an environment variable. It applies to host file tools and Exec
through the shared plan, using existing canonical path handling. Configured
`read`/`write` cannot reopen it in `permissive`; the global escape is
`mode: off`. `strict` retains existing explicit-authorization semantics: it
has no automatic `~/.ssh` deny, so an explicit configured grant can still
authorize it. The resolved `~/.ssh` entry remains a listed hard deny even if
absent, so later-created content at that exact path is denied; derivation never
creates it or scans its contents.

In `permissive`, hard-denying `~/.ssh` means sandboxed SSH clients and
git-over-SSH fail because private keys and SSH config are unreadable. This
trade-off is accepted; there is no built-in per-path override within that
mode.

Do not generalize this into a built-in denylist for other home dot-directories
(`~/.aws`, `~/.gnupg`, etc.): they remain readable under broad local/home read
unless the user configures `deny`. Agent Home's own credential material is
covered separately by §4.3.4.

#### 4.3.4 Agent Home protection (`permissive`)

Agent Home is my-agent's configuration/state root, the relative path base for
file tools, and Exec's default `cwd`. In `permissive`, hard deny read and write
is **non-overridable by configured `read`/`write`** for these exact named paths,
included in the effective plan whether or not each path currently exists (no
content or existence scan is required and nothing is created):

- `config.json`;
- `sessions/`;
- `logs/`;
- `work/` (the Session files exception covers only `work/<sessionId>/files`);
- `memory.sqlite`, `memory.sqlite-wal`, `memory.sqlite-shm`,
  `memory.sqlite-journal`;
- `memory-recalls/`;
- `.my-agent.pid`.

The two Runtime-authored exceptions remain:

- the per-run Session files root (`work/<sessionId>/files`) keeps its
  more-specific write grant beneath the `work/` deny and implicit baseline
  ancestors;
- the shared `exec-temp` temporary directory remains writable beneath an
  implicit permissive baseline read ancestor.

These exceptions are authored by Runtime, not user configuration, and no other
Agent Home `read`/`write` rule reopens the listed paths. No glob, backup-name,
temporary-publication-name or whole-Agent-Home rule is introduced; for example
`config.json.<uuid>.tmp` and other unlisted Agent Home content are not
pattern-protected in this Change. `strict` retains existing
explicit-authorization semantics and does not add this Agent Home deny set.

#### 4.3.5 Protected metadata carve-out (`.git` only, `permissive`)

In `permissive`, protect only a direct `.git` entry that exists when a Root
Turn takes its effective-plan snapshot and whose parent is an explicitly
configured `write` root. The entry is **readable but hard write-blocked**,
preserving normal `git status`/`git diff` while blocking hooks/config/refs
writes:

- an absent `.git` adds no carve-out and is not created as a placeholder; a
  `.git` created later is protected only if a later Root Turn snapshot sees it;
- deeper nested repositories, expanded child grants from a configured volume
  root, Runtime-authored Session files and `exec-temp` receive no carve-out;
- a configured `write` rule targeting a protected `.git` or its descendant
  fails plan validation; existing canonical path handling applies without
  claiming extra alias or short-name hardening.

`strict` retains old explicit behavior and does not add this built-in
write-block; an explicit configured write can authorize `.git` there.

#### 4.3.6 Implementation notes

- Mode gating: `off` returns no plan and performs no root scan; `strict` derives
  the existing explicit-only plan and expands only explicitly configured
  volume-root rules; `permissive` adds its baseline, platform roots and the
  listed protections.
- Missing platform read roots are skipped, never created; fixed hard-deny
  names stay listed even when absent, without creating or scanning them.
  Platform locations and host `PATH` exclusions reuse one per-platform
  user-home resolution.
- Plan shape is intentionally minimal: one `'permissive-baseline'` value in the
  existing grant `sources` field, plus one separate hard-deny path list using
  ordinary deny semantics. No new rule kind, glob, generic provenance/severity
  model or extra alias/short-name/alternate-stream hardening is added.
- The captured `SandboxRuntime` generation owns static configuration and mode
  inputs. When a Root Turn captures its generation, derive the one immutable
  effective plan for that Turn tree: expand Windows volume-root inputs into
  immediate ordinary grants (never retaining the root as a grant), sample
  existing `.git` children of explicitly configured write roots, and
  validate all resulting grants. Host file tools, authorization and Child Turns
  share it. Exec receives that plan with each invocation; the runner must not
  close over a publication-time plan or rescan roots. Settings hot-apply
  semantics do not change.
- Validate every candidate grant source, not only configured rules. Configured
  `read`/`write` attempts to reopen a hard deny or protected metadata fail;
  optional host `PATH` candidates conflicting with one are skipped; required
  dependency conflicts fail preparation. Only the two Runtime-authored
  exceptions may sit beneath a permitted implicit baseline read or Agent Home
  hard-deny ancestor. Host-policy checks and MXC projection use the same source
  tag/hard-deny distinction; configured read/deny ancestors, equal-path
  conflicts and other deny conflicts remain rejected.
- Backend validation is honest: preparation retains existing checks for
  supported platform, Node/SDK version, network, config/shape and static
  configured/default deny-path capability. Native request rejection or an
  unexpected per-Turn snapshot derivation failure fails closed before the
  command or Turn proceeds; it does not roll back an already published
  Settings generation and never falls back to host-direct or weaker policy.

## 5. Constraints and known implementation gaps

- **Tri-state mode is the only mode control.** `off`, `strict`, and
  `permissive` replace boolean `enabled`. Existing `network`, `read`, `write`,
  and `deny` remain independent advanced controls and do not change shape.
- **Consistent host tools and Exec.** A default readable root that host tools
  can read must have a defined Exec projection; gaps between software policy
  and MXC policy are bugs in both enabled modes.
- **Hot application and Turn capture.** The captured mode selects static
  `permissive` baseline rules, hard denies and mode inputs from the
  `SandboxRuntime` generation; Windows volume-root child expansion and
  existing direct `.git` presence are snapshotted when each Root Turn captures
  its effective plan. The mode and plan stay fixed for that Root Turn and its
  Child Turns; Settings changes still apply to later Root Turns without
  restart.
- **Fail closed.** In `strict` and `permissive`, unsupported backends/config
  shapes fail; never fall back to host-direct or weaker policy.
- **Platform root resolution.** `permissive` Windows roots come from OS APIs
  (`GetWindowsDirectoryW`, Known Folders, `GetLogicalDrives` +
  `GetDriveTypeW`), not hardcoded paths; Linux roots are the explicit list in
  §4.3.1 plus the current user's home from the OS account database. Missing
  read roots are skipped, never created; fixed hard-deny names stay listed
  even when absent without creating or scanning them. Reuse ordinary plan
  grants/denies with only the one implicit grant source tag and separate
  hard-deny list; no new rule kinds or generic provenance/rule engine.
- **Pseudo-filesystem scope.** Linux `permissive` broad read must not grant
  `/proc`, `/sys`, `/dev`, `/run`, `/var`, or `/root`; `/dev` needs remain
  Exec's native MXC baseline fact. Reuse existing canonical path and
  symlink/junction handling; no extra alias/short-name/alternate-stream
  hardening in this Change.
- **Path precedence and hard protection.** In `permissive`, built-in system,
  listed Agent Home state and `~/.ssh` denies, and the existing direct `.git`
  write-block are hard. Most-specific rules still apply for ordinary configured
  rules, but configured `read`/`write`, optional host `PATH` candidates and
  required dependency candidates cannot reopen a hard protection; validation or
  filtering rejects/skips them. Only the two Runtime-authored exceptions use
  the implicit-baseline source/hard-deny distinction. Equal canonical paths
  retain `deny > read > write` in both modes. `strict` retains current explicit
  semantics without these new hard protections.
- **Plan helper assumptions.** In `permissive`, with a fixed-drive read
  baseline and Agent Home `work/` deny, the shared Exec temporary directory and
  the per-run Session files directory both live beneath protected/read
  ancestors. Current
  [mxc-runner.ts](../../../../src/builtins/tools/environment/process/sandbox/mxc-runner.ts)
  rejects a read grant that covers `exec-temp`, and
  [filesystem-plan.ts](../../../../src/builtins/tools/environment/common/filesystem-plan.ts)
  rejects a Session files grant under any read or denied ancestor. The
  implementation relaxes exactly these two checks using the
  `'permissive-baseline'` source for an implicit read ancestor and the separate
  hard-deny list for the Agent Home Session exception; configured read/deny
  ancestors, equal-path conflicts and other deny conflicts stay rejected in
  both host policy and MXC projection.
- **Backend enforcement matrix.** Windows BaseContainer must pass native
  conformance checks for the fixed supported SDK/platform set in both enabled
  modes: expanded fixed-drive reads with more-specific write children, deny
  carve-outs, and existing direct `.git` write-blocking where present. Linux
  bubblewrap must pass its corresponding baseline checks. Do not treat
  `probe()` acceptance as enforcement, and do not add a runtime probe of every
  derived plan shape; unsupported platform/SDK versions or config/request
  shapes fail at preparation/launch as above.
- **Network remains independent.** Do not couple `network` to filesystem
  defaults. Permissive broad read plus `outbound` increases exfiltration risk;
  the owner accepts that trade-off with built-in protected denies and Smart
  Reviewer as layers, not as a guarantee. No new proxy or domain allowlist is
  implied.
- **Approval modes remain separate.** Currently only Allow All requires an
  applied Sandbox; "applied" means `mode` is `strict` or `permissive`, not
  `off`. Manual, Smart, and Allow All semantics do not change here. Smart
  Reviewer will see more read operations in `permissive`; `allow_all` bypasses
  Smart, so built-in hard denies must not depend on reviewer behavior.
- **Mode contract and migration.** Boolean `agents.sandbox.enabled` is
  replaced by `agents.sandbox.mode: off | permissive | strict` (default `off`
  when omitted). Proposed read-side migration maps legacy `enabled: true` to
  `strict` and `enabled: false`/omission to `off` (normalized saves write
  `mode` only; `enabled` alongside `mode` is rejected); no existing
  configuration is silently broadened. `permissive` is an explicit opt-in. The
  authority update and release notes must state this contract change and
  migration mapping.
- **Agent Home and credential safety in `permissive`.** Agent Home contains
  my-agent configuration and possibly credentials; permissive broad-read
  defaults must not let a sandboxed process read the listed Agent Home state
  paths or rewrite sandbox-enablement configuration. The current user's
  `~/.ssh` is likewise hard denied for read and write in `permissive`, so
  sandboxed SSH/git-over-SSH deliberately fails there; other user credential
  stores (for example `~/.aws`, `~/.gnupg`) remain readable under broad
  local/home read unless the user configures `deny`. `strict` keeps explicit
  user grants authoritative. The exact Agent Home list and its unlisted-content
  limits are in §4.3.4; expanding that list needs owner review.

## 6. Proposed delivery shape (only after design acceptance)

1. **Replace the mode contract.** Change `agents.sandbox.enabled` to
   `agents.sandbox.mode: off | permissive | strict` (omitted default `off`) in
   config validation, Settings, Runtime types, hot apply, and docs. Migrate
   legacy boolean configs (`true` -> `strict`, `false`/omission -> `off`);
   never map old enabled configs to `permissive`. Keep `network`, `read`,
   `write`, and `deny` unchanged.
2. **Builtins Environment owns mode-specific policy derivation.** `off`
   returns no policy. `strict` preserves current explicit-only derivation.
   `permissive` adds the fixed volume/host read baseline (expanding Windows
   volume-root rules into current immediate-child grants when each Root Turn
   captures its effective plan per §4.3.1, without retaining the root grant),
   explicit platform system roots, the listed built-in system, Agent Home and
   `~/.ssh` denies, and the presence-sampled `.git` write-block. Use only the
   existing grant/deny model with the one baseline source tag and separate
   hard-deny list; the Environment layer owns derivation, not each file tool.
3. **Host file tools continue using the shared plan and policy.** No per-tool
   bypass. In `permissive`, baseline and platform roots become ordinary read
   grants; sensitive paths become built-in denies; protected metadata becomes
   a write-blocked carve-out. Configured `write` roots remain more-specific
   writable children outside built-in hard protections. `strict` keeps old
   explicit behavior.
4. **Update permissive plan/projection conflict rules.** Use the baseline
   source tag and separate hard-deny list to allow exactly the two
   Runtime-authored child write exceptions (`exec-temp`, Session files) beneath
   permitted implicit read/deny ancestors, while still rejecting equal-path
   conflicts, configured read/deny ancestors and user attempts to reopen
   built-in protections. Update both host policy checks and MXC projection
   checks; do not let one layer accept what the other rejects. Preserve
   strict's existing conflict rules.
5. **Exec projects the active mode's plan into MXC and combines native OS
   facts honestly.** Do not pretend configured lists describe the entire
   filesystem or that MXC's native baseline is authored by my-agent. Do not
   use `probe()` as enforcement evidence or add a runtime probe of each derived
   shape. Pin validation to the supported SDK/backend set established by
   native conformance tests; preparation retains existing platform/version/
   config-shape and static Host capability checks, and native launch rejection
   fails closed without fallback.
6. **Runtime carries mode and per-Root-Turn plan capture.** Reuse the current
   Root Turn capture and Settings publish/rollback path. Capture the applied
   mode with the generation; at Root Turn start derive its one effective plan
   (volume-root expansion plus existing `.git` presence sampling) and pass it
   to host tools, authorization, each Exec invocation and Child Turns in that
   tree. No new restart requirement and no rescan per tool call or launch.
7. **Authority updates before implementation.** Amend
   [Sandbox Execution](../../../specifications/sandbox-execution.md) (and add an
   ADR for the tri-state contract and permissive broad-read boundary), because
   the current spec defines boolean enabled plus uncovered paths denied and
   Agent Home/cwd non-grants.
8. **Validation.** Add focused plan/policy/MXC-request tests for all three
   modes, config migration, hot-apply mode changes, permissive default
   baseline, Windows volume-root child expansion (including configured
   `read`/`write` roots, skipped inaccessible volumes, mid-Turn additions
   appearing only in the next Root Turn, and Child Turns sharing the parent
   snapshot), the exact Agent Home/system denies, the two existing-exception
   cases, existing-only `.git` protection, and read-root/write-child overrides;
   add host-file-tool and Exec integration coverage on Windows/Linux where
   supported and build/lint gates. Preserve no-fallback and
   Session-files/temp behavior.

## 7. Remaining items before implementation

Decisions locked on 2026-12-19 (recorded in §4–§4.3):

- Replace binary `agents.sandbox.enabled` with
  `agents.sandbox.mode: off | permissive | strict`; omitted defaults to `off`.
  Legacy `enabled: true` migrates to `strict`, and legacy false/omission to
  `off`; `permissive` is explicit opt-in, so existing configs are not silently
  broadened.
- `strict` preserves current `enabled: true` explicit authorization semantics:
  no implicit fixed-drive/platform/home read baseline, no new built-in hard
  denies or `.git` write-block, and existing conflict/backed policy rules. It
  differs only where an explicit configured volume-root `read`/`write` rule
  must expand to be effective under MXC.
- `permissive` is the Codex-style broad-read/narrow-write baseline:
  - Windows uses `DRIVE_FIXED`-only implicit read scope, excluding
    removable/optical/network/UNC volumes. Because MXC volume-root grants do
    not cascade, volume-root rules (default fixed drives and explicit
    configured `read`/`write` roots) expand when each Root Turn captures its
    effective plan into current immediate entries as normal grants
    (per-Root-Turn snapshot; inaccessible volumes skipped; mid-Turn root-level
    entries appear on the next Root Turn; Child Turns share the parent
    snapshot). The volume root itself is not retained as a plan grant; Exec's
    existing enumeration derivation uses the expanded child grants.
  - Explicit platform system read roots resolve through OS APIs/user account
    data; Linux pseudo-filesystems are not granted and `/dev` remains only an
    Exec native-baseline fact.
  - Built-in system, Agent Home, and `~/.ssh` protections are hard and cannot
    be reopened by configured `read`/`write`; the escape is `mode: off`.
  - Only `~/.ssh` is a built-in home hard deny; no general home
    credential-directory denylist, so other home dot-directories remain
    readable unless the user configures `deny`.
  - The exact Agent Home state paths listed in §4.3.4 are hard-denied; only
    Runtime-authored Session files and `exec-temp` exceptions apply. Unlisted
    Agent Home content and temporary/backup name patterns are not protected.
  - A `.git` child whose parent is an explicitly configured `write` root and
    that exists at Root Turn snapshot time is readable but hard write-blocked;
    absent `.git` entries, later-created entries until the next snapshot,
    expanded child grants, deeper nested repositories and `.agents`, `.codex`,
    and `.aws` are not built-in protected metadata.
- `off` creates no plan, sandbox runner, or volume-root scan. `network`,
  `read`, `write`, `deny`, same-path `deny > read > write`, and approval
  requirements remain shared across enabled modes (`allow_all` requires a
  non-`off` applied mode).

Implementation verification (no new scope; unsupported combinations fail
closed):

1. **Mode contract and migration.** Verify validation/settings/config loading
   for `off`/`permissive`/`strict`, omitted default `off`, migration of legacy
   boolean `enabled` to `strict`/`off`, rejection of invalid combinations, and
   hot-apply retained by running Turns and applied to later Root Turns.
   Confirm `off` returns no plan and does not scan; `strict` does not acquire
   permissive defaults or implicit hard protections.
2. **Windows MXC enforcement matrix.** Verify with native checks that the
   pinned BaseContainer/SDK enforces expanded fixed-drive read grants with
   more-specific write children, deny carve-outs, and existing direct `.git`
   write-blocks where present in `permissive`; unsupported platform/version or
   config shapes fail preparation/launch closed. Verify explicit volume-root
   expansion in `strict` too. Add plan derivation tests for volume-root
   immediate-child snapshots, skipped inaccessible volumes, configured
   `read`/`write` roots, mid-Turn additions appearing next Root Turn, direct
   `.git` presence/absence and Child Turns sharing the parent snapshot.
3. **Plan helper updates.** Verify only the two existing guards are relaxed in
   `permissive` using the baseline source tag and separate hard-deny list for
   the Runtime-authored `exec-temp` and Session files child write exceptions;
   configured read/deny ancestors, equal-path conflicts and other deny
   conflicts remain rejected, and strict retains existing guards.
4. **Path resolution.** Confirm the §4.3 fixed hard-deny list resolves on the
   selected platform even when a named path is absent and stays listed without
   creating or scanning it; missing baseline/platform read roots are skipped
   and nothing is created. `/etc/ssh` is a directory deny with no pattern rule.
   Additions beyond §4.3 require owner review; unlisted Agent Home content is
   explicitly out of scope.

## 8. Acceptance sketch

Acceptance should demonstrate the tri-state contract and the permissive
baseline:

- `mode: off` (and omitted default) generates no plan, launches no sandbox,
  performs no volume-root scan, and matches today's disabled behavior.
  `mode: strict` preserves current `enabled: true` explicit authorization,
  conflict rules, no implicit fixed-drive/platform/home read baseline, and no
  new built-in hard denies/.git write-block. Legacy boolean migration maps
  true only to `strict`; no existing config becomes permissive automatically.
- With `mode: permissive` and no path overrides, ordinary local reads such as
  `C:\dev\...` on Windows and the current user's home on Linux succeed through
  both host file tools and Exec in the same supported environment, while writes
  there remain denied.
- The permissive default read baseline covers only `DRIVE_FIXED` Windows
  volumes plus the explicit platform roots; removable/optical drives, mapped
  network drives, network shares, and UNC roots are not implicitly readable.
  Volume-root rules are expanded into current immediate-child grants when each
  Root Turn captures its plan, and the root is not itself a plan grant; a
  root-level entry added mid-Turn becomes readable on the next Root Turn,
  while Child Turns share the parent Turn's snapshot. Explicit volume-root
  rules expand similarly in `strict`.
- Platform system roots are readable and read-only through host file tools and
  Exec in `permissive`. On Linux, `/proc`, `/sys`, `/dev`, `/run` (except
  `/run/current-system/sw`), `/var`, and `/root` are not part of the shared
  read baseline or readable through host file tools, and sensitive `/etc`
  files are denied; Exec retains only MXC's native baseline facts. Windows
  pagefile/crash/volume-metadata paths are denied.
- A configured `write` child under a read-only permissive baseline is writable
  through host file tools and Exec; Runtime-authored Session files and
  `exec-temp` remain writable beneath permissive Agent Home/read ancestors.
- In `permissive`, built-in system, listed Agent Home state and `~/.ssh`
  denies are effective through host file tools and Exec and cannot be reopened
  by configured `read`/`write` or other grant origins; other home
  dot-directories have no built-in denylist. A direct `.git` entry whose parent
  is an explicitly configured `write` root that exists at Root Turn capture is
  readable but not writable; absent or later-created `.git` is not protected
  until a later snapshot sees it.
- Explicit `read`, `write`, `deny`, same-path precedence, network modes,
  approval requirements, hot-apply mode changes, and Root Turn mode/plan
  capture keep their stated behavior; mode changes apply to later Root Turns
  without restart, while running Turns and Child Turns retain their snapshot.
- Unsupported platforms, SDK/config shapes and native launch rejection fail
  closed with actionable diagnostics; no implicit fallback to host-direct
  execution.
- Documentation and Settings describe all three modes accurately without
  implying that MXC's native OS baseline and my-agent's authored plan are the
  same thing, and without presenting Smart Reviewer as the enforcement boundary.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
