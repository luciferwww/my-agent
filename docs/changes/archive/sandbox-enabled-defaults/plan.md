# Sandbox Enabled Defaults — Implementation Plan

> Status: Implemented and validated on the recorded scope (2026-12-20); owner-accepted and archived on 2026-12-20
> Type: Architecture Slice
> Date: 2026-12-20
> Owner: Project owner
> Design: [Sandbox Enabled Defaults](design.md) (Accepted; implemented and validated)
> Decision: [ADR-039](../../../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md) (Accepted 2026-12-20)
> Authority revisions: [Applied Specification Revisions](spec-revisions.md) (Sandbox Execution, Configuration, Approval Lifecycle)
> Validation: [Validation Record](validation.md)
> Spike evidence: [Spike Results](spike-results.md) (Completed 2026-12-19)

## 1. Entry condition

This Plan is reviewable now. Delivery does not begin until:

1. the owner accepts the design direction;
2. the owner accepts this Plan and ADR-039, moves ADR-039 to
   `docs/decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md`,
   and applies the accepted [specification revisions](spec-revisions.md) to the
   owning Authority documents with accepted-but-not-implemented status;
3. the owner authorizes Delivery.

Until then, no production behavior or stable Authority document changes.

## 2. Evidence and current seams

| Claim | Evidence |
| --- | --- |
| The public contract is binary and the leaf validator/default is the single owner. | `[V]` [`config.ts`](../../../../src/builtins/tools/environment/process/sandbox/config.ts), [Sandbox Execution](../../../specifications/sandbox-execution.md) |
| The Runtime already publishes immutable `SandboxRuntime` generations and captures one per Root Turn; Child Turns inherit that capture. | `[V]` [`sandbox-runtime.ts`](../../../../src/runtime/composition/sandbox-runtime.ts), [`RuntimeApp.ts`](../../../../src/runtime/RuntimeApp.ts), [`runtime-builder.ts`](../../../../src/runtime/composition/runtime-builder.ts) |
| Host file tools, authorization, the bridge and Exec consume the captured plan instead of reading configuration independently. | `[V]` [`filesystem-plan.ts`](../../../../src/builtins/tools/environment/common/filesystem-plan.ts), [`filesystem-policy.ts`](../../../../src/builtins/tools/environment/common/filesystem-policy.ts), [`contribution.ts`](../../../../src/builtins/tools/environment/contribution.ts), [`mxc-runner.ts`](../../../../src/builtins/tools/environment/process/sandbox/mxc-runner.ts) |
| Settings and the client expose boolean `enabled`; the editor saves the resolved leaf and preserves unrelated current file data. | `[V]` [`section-views.ts`](../../../../src/runtime/settings/section-views.ts), [`agent-config-editor.ts`](../../../../src/platform/config/agent-config-editor.ts), [`settings.ts`](../../../../extensions/websocket-channel/client/src/client/settings.ts), [`SettingsPanel.vue`](../../../../extensions/websocket-channel/client/src/components/SettingsPanel.vue) |
| Session files and `exec-temp` are Runtime-authored write roots; existing guards reject child write grants beneath ordinary read or deny ancestors. | `[V]` [`filesystem-plan.ts`](../../../../src/builtins/tools/environment/common/filesystem-plan.ts), [`mxc-runner.ts`](../../../../src/builtins/tools/environment/process/sandbox/mxc-runner.ts) |
| Windows MXC 1.1.0 does not cascade a volume-root grant; explicit immediate-child grants work for reads, writable children and protected carve-outs. Explicit platform/volume-root expansion is required. | `[S]` S1, S3–S6, S8–S11 in [Spike Results](spike-results.md) |
| Existing tests and production call sites construct `resolveSandboxConfig({ enabled: ... })`, including Runtime composition/intake, file tools, config loader/editor and client Settings. | `[V]` repository-wide symbol search; mechanical call-site conversion is part of SEP-1 |

No unresolved architecture question blocks Delivery after owner acceptance.
Two boundary choices in this draft need approval with the Plan:

- Legacy input with boolean `enabled` migrates on read to `strict`/`off` and is
  never accepted alongside `mode`; canonical saves write `mode` only.
- The `.git` protected-metadata carve-out applies only to an existing direct
  `.git` child whose parent is an explicitly configured `write` root, sampled once with the
  Root Turn snapshot. An absent `.git` adds no carve-out for that Turn and is
  protected on the next Root Turn only if present then; nested repositories,
  expanded child grants, Session files and `exec-temp` are not covered.

## 3. Outcome and boundaries

After delivery:

- `agents.sandbox.mode` is `off | permissive | strict`, defaults to `off`, and
  is hot-applied and captured per Root Turn.
- `off` behaves like today's disabled Sandbox: no plan, runner, capability
  probe or volume-root scan, and host-direct execution.
- `strict` preserves today's explicit-authorization behavior, apart from
  expanding explicitly configured Windows volume-root `read`/`write` rules
  into current immediate entries when a Root Turn captures its plan.
- `permissive` adds an explicit opt-in broad local read baseline and narrow
  configured write scope, with non-overridable system, named Agent Home
  state and `~/.ssh` denies and an existing `.git` write-block whose parent is
  an explicitly configured `write` root.
- Windows volume-root expansion happens once per Root Turn snapshot and is
  inherited by Child Turns; the volume root itself is not a plan grant and no
  tool call or Exec launch rescans the root. The captured effective plan is
  passed to the Exec runner for that Turn tree.
- MXC and the host policy consume the same immutable effective plan. Only
  economies already assumed by the implementation are reused: one
  `'permissive-baseline'` grant source value and one separate hard-deny path
  list using ordinary deny semantics. There is no generic provenance or rule
  engine. Unsupported backend/path combinations fail closed without
  host-direct or weaker-policy fallback.

Out of scope:

- a workspace abstraction, automatic project root, or default writable
  workspace;
- new `FilesystemPlan` rule kinds or glob rules; the one implicit grant source
  and hard-deny list above are the only plan-shape additions;
- creating placeholder `.git` entries or protecting `.git` that did not exist
  when the Root Turn snapshot was taken;
- new alias/reparse-point/alternate-stream hardening beyond the existing
  canonical path and directory-binding behavior;
- macOS, network-policy changes, domain allowlists or proxies;
- a built-in home credential-directory denylist beyond `~/.ssh`;
- changing Manual/Smart/Allow All approval semantics. `allow_all` continues to
  require an applied Sandbox, now meaning `mode !== 'off'`;
- keeping `enabled` as a runtime field or adding any fourth behavior.

## 4. Plan Items

### SEP-1 — Mode contract, migration and Settings

**Status:** Completed  
**Depends on:** owner acceptance

Change the leaf contract to `mode: 'off' | 'permissive' | 'strict'` with
omitted default `off`. Move every production consumer from boolean
`config.enabled` to one shared non-off predicate; do not duplicate mode
checks. Implement the read-side legacy mapping (`enabled: true -> strict`,
`enabled: false -> off`, `enabled` with `mode` rejected), and emit `mode` from
normalized Settings and the editor. Update `agents:sandbox` Settings/client
copy to describe and select all three modes, treat `network` as inactive while
`off`, and keep the existing hot-apply/rollback protocol and no-restart
behavior. Convert existing call sites and tests mechanically without changing
their intended strict behavior.

Acceptance:

- omitted and explicit `off` produce the same normalized value; invalid modes,
  invalid field combinations and legacy `enabled` plus `mode` fail with field
  paths;
- legacy true resolves to strict and legacy false/omission to off; no migration
  path resolves to permissive;
- Settings round-trips only `mode`; a mode save applies without restart to later
  Root Turns, while an admitted Turn and its Child Turns keep the captured
  generation; failed preparation preserves existing rollback behavior;
- `off` creates no filesystem plan, no native runner and performs no root scan;
- `allow_all` accepts `permissive`/`strict` and still rejects `off`.

### SEP-2 — Mode-derived static policy and hard protections

**Status:** Completed  
**Depends on:** SEP-1

Keep policy derivation in Builtins Environment. The captured
`SandboxRuntime` generation holds only static mode inputs; the effective plan is
derived at Root Turn snapshot:

- `off` returns no policy or plan.
- `strict` keeps today's explicit-authorization inputs: configured rules,
  dependency reads, eligible host `PATH` reads, `exec-temp` and configured
  denies.
- `permissive` adds only the accepted baseline: accessible Windows
  `DRIVE_FIXED` volumes; the defined Linux platform roots plus the current
  user's home from the OS account database; the stated Windows/Linux built-in
  denies; Agent Home state denies for `config.json`, `sessions/`, `logs/`,
  `work/`, `memory.sqlite` with SQLite sidecars (`-wal`, `-shm`, `-journal`),
  `memory-recalls/` and `.my-agent.pid`; current-user `~/.ssh` read+write deny.
  No glob, backup-name pattern or whole-Agent-Home rule is introduced. Resolve
  platform locations through OS APIs/account data, reuse that one resolution
  for baseline, `~/.ssh` and host `PATH` exclusions, and never create missing
  paths. Skip missing baseline/platform read roots; keep the fixed hard-deny
  names in the effective plan even when absent, without creating or scanning
  their contents.

Use the smallest plan-shape additions capable of expressing the above: one
`'permissive-baseline'` value in the existing grant `sources` field, and one
separate hard-deny path list consumed with existing ordinary deny semantics.
Configured denies remain separate. No generic provenance, severity or rule
engine is added.

Validate every candidate grant source, not only configured rules: a configured
`read`/`write` that would reopen a hard deny or protected metadata fails plan
validation; an eligible host `PATH` candidate conflicting with one is skipped;
a required dependency conflicting with one fails preparation. Keep configured
`read`/`write`/`deny`, equal-path precedence and most-specific ordinary child
rules unchanged. In `strict`, add none of the implicit baseline or hard
protections; an explicit configured grant remains authoritative as today.

Acceptance:

- tests prove the exact Windows fixed-drive scope, mount exclusions, platform
  and sensitive-path matrices (including `/etc/ssh` as a directory, not a glob),
  Linux home derivation and pseudo-filesystem exclusions, the exact Agent Home
  state set and `~/.ssh` behavior;
- configured `read`/`write`, host `PATH` and dependency candidates cannot reopen
  hard protections in `permissive`, and equal canonical `deny > read > write`
  remains unchanged for ordinary rules;
- `strict` contains none of the implicit baseline/hard protections, including
  no implicit fixed-drive or platform root read grants;
- missing baseline/platform read roots are skipped; fixed hard-deny entries
  stay listed even when absent, and no directory is created during derivation;
- existing direct `.git` entries are handled as SEP-3 specifies; nested
  repositories and `.agents`/`.codex`/`.aws` are not implicit protections.

### SEP-3 — Per-Root-Turn effective plan and volume-root snapshot

**Status:** Completed  
**Depends on:** SEP-2

From the captured generation, derive the immutable effective plan once when a
Root Turn is admitted:

- expand each Windows volume-root input (`permissive` fixed-drive baseline and
  explicit configured `read`/`write` volume-root rules) into its current
  immediate entries as ordinary grants with the same access;
- do not retain the volume root as a grant. Exec's existing `enumeratePaths`
  derivation still sees the drive root from the expanded child grants; no new
  plan field or rule kind stores it;
- in `strict`, expand only explicit configured volume-root rules; in
  `permissive`, expand only accessible fixed drives plus those explicit rules,
  skipping unavailable/inaccessible volumes and deduplicating;
- in `permissive`, for each explicitly configured `write` root, if its direct
  `.git` entry exists at snapshot time, add only that entry as a read-only
  carve-out under the write parent. An absent `.git` adds nothing; a `.git`
  created later is protected only by a later Root Turn snapshot. Expanded
  child write grants, Session files and `exec-temp` receive no such carve-out;
- validate the complete effective plan and share that one snapshot with all
  host-tool authorization, bridge calls, Exec launches and Child Turns. The
  Exec runner receives this plan with each invocation; it must not close over
  a publication-time plan or rescan roots itself.

Derive the per-Run Session files grant from that captured snapshot. Settings
changes affect later Root Turns only. Root-level entries created after capture
appear in the next Root Turn, not the running Turn tree.

Acceptance:

- deterministic tests prove expansion, deduplication, access preservation,
  skipped volumes and absence of volume-root grants from the effective plan;
- strict expands explicit volume roots but retains no implicit roots;
- a mid-Turn root-level addition is absent from the current snapshot and
  present in the next Root Turn; Child Turns inherit the parent snapshot;
- `.git` carve-out tests cover existing directory, absent then created later,
  nested repository, expanded child root and Runtime write roots;
- Exec projection receives the captured per-Turn plan; no root scan occurs for
  `off`, per tool call or per launch.

### SEP-4 — Shared guards and MXC projection

**Status:** Completed  
**Depends on:** SEP-2, SEP-3

Use the `'permissive-baseline'` grant source and separate hard-deny list only
where needed by the two existing guards: allow `exec-temp` beneath an implicit
permissive read ancestor, and Session files beneath implicit read or Agent Home
hard-deny ancestors. Configured read/deny ancestors, equal-path conflicts and
all existing `strict` guard behavior stay rejected. Host policy and MXC
projection consume the same decisions.

Project the effective plan to MXC as ordinary `readonlyPaths`, `readwritePaths`
and `deniedPaths`; never send a volume root or an expanded hard-protected path
as a grant. Retain today's static preparation checks for supported platform,
Node/SDK version, network, configuration shape and static configured/default
deny-path capability through the existing Host probe. Do not add a probe for
derived per-Turn shapes: `probe()` does not prove plan enforcement, so rely on
the validated SDK/backend version and native conformance shape set. A native
request rejection or Root Turn snapshot derivation failure fails closed before
that command or Turn runs, without host-direct or weaker-policy fallback. It
does not roll back an already published Settings generation. No Session files
or temporary-directory behavior changes in `off`/`strict`.

Acceptance:

- focused plan, policy and MXC-request tests cover all three modes and prove
  host-side and Exec-side conflict decisions agree;
- tests cover the two Runtime exceptions only under the permitted sources,
  configured conflict rejection, a configured `write` child under a read
  baseline, hard denies under read/write roots, existing `.git` read/write
  denial, and alias behavior using existing canonical handling;
- native Windows MXC checks cover expanded fixed-drive reads, writable child
  overrides, deny carve-outs and existing `.git` protection; supported Linux
  checks cover the baseline, write child and `/tmp` isolation;
- preparation rejects unsupported backend/config shapes; native launch
  rejection or per-Turn snapshot failure produces a visible failure with no
  fallback.

### SEP-5 — Focused and regression validation

**Status:** Completed (native Linux permissive checks not run; scoped omission recorded)  
**Depends on:** SEP-1, SEP-2, SEP-3, SEP-4

Add or update focused unit tests beside each owner and integration/native cases
where the host supports them. Cover the complete design acceptance sketch:
three modes, legacy migration, static vs snapshot boundaries, path precedence,
hard protections, Session/temp exceptions, explicit volume roots, hot apply,
approval prerequisite, network independence and no-fallback diagnostics.
Retain existing Session-files, shared-temp, host `PATH`, bootstrap and approval
coverage. Run the focused suites, applicable architecture fitness checks,
lint and build; record native-platform omissions and evidence limits honestly.

Acceptance:

- the recorded validation maps every design acceptance bullet (§8) to a test
  or explicitly scoped native/manual check;
- no pre-existing Session files, Exec temp, PATH, network, approval or Runtime
  capture regression;
- lint, build and focused suites pass, with evidence limitations recorded in
  `validation.md`.

### SEP-6 — Validation status sync and closeout

**Status:** Completed; owner-accepted and archived on 2026-12-20  
**Depends on:** SEP-5

Record implementation/validation status in the already accepted ADR-039,
Sandbox Execution and other Authority revisions applied at Delivery entry;
update Current Architecture topics that currently state the binary contract,
including configuration, Runtime, Builtin Tools and Channel approval wording.
Update user-facing Settings/release guidance for the breaking config change and
migration. Archive this Change only after owner acceptance.

Acceptance:

- no Authority or Current Architecture document still describes binary
  `agents.sandbox.enabled` as current;
- ADR-039, Sandbox Execution, Current Architecture, README index and this
  Change's validation/archive statuses agree;
- unrelated worktree changes are excluded from any scoped commit, and no
  commit is created without owner authorization.

## 5. Delivery gates

1. **Authority ready:** owner accepts Plan and ADR-039, moves ADR-039 into
   `docs/decisions/`, and applies the [specification revisions](spec-revisions.md)
   to the owning Authority documents as accepted-but-not-implemented; no
   Delivery Item starts before this.
2. **Implementation ready:** SEP-1 through SEP-4 complete with focused checks.
3. **Acceptance ready:** SEP-5 native/focused evidence complete and recorded.
4. **Closeout ready:** SEP-6 status synchronization complete and owner approves
   archival.
