# Sandbox Runtime Hot Toggle

> Status: Completed; Architecture Slice delivered, closed, and archived on 2026-12-16. [ADR-037](../../../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md) was accepted on 2026-12-14 and its four contract revisions are applied.
> Type: Architecture Slice
> Origin: [Sandbox Runtime Hot Toggle Spike](spike-results.md) (Completed 2026-12-14)
> Owner: Project owner
> Acceptance: The owner accepted revision 2 on 2026-12-14, authorizing Delivery; confirmed SHT-1 complete and approved SHT-2, then confirmed SHT-2 complete and approved SHT-3 on 2026-12-15. Owner approved closeout and archival on 2026-12-16, with the remaining evidence caveats recorded below.
> Revision 2 (2026-12-14): independent review addressed. Each load-bearing claim now states how it is known, both High findings are closed with evidence rather than prose, and the items that remain unresolved are listed with the exact disposition instead of being folded into prose.
> Revision 3 (2026-12-15): Owner approved passing `turnId` through the internal Exec runner options so composition can select the Sandbox generation captured by that Root or Child Turn; the per-tool-call abort signal remains unchanged.

## Evidence discipline

Every claim below carries one of these tags. A claim without a tag is not a
requirement of this Change.

- `[V]` verified by inspection of the named site.
- `[S]` verified by [Spike](spike-results.md) probe P1 to P5.
- `[D]` a decision the owner has to confirm before Delivery.
- `[O]` genuinely open; cannot be settled before Delivery, with the evidence
  that will settle it named.

## Problem

`agents.sandbox` is startup-only `[V: docs/specifications/sandbox-execution.md:16-18,
docs/architecture/configuration.md:72]`. Enabling or disabling it needs a Host
restart, so an operator trying containment must stop the Runtime, and one who
finds a broken mount rule cannot withdraw it without the same interruption.
Other operator switches (`agents.<id>.enabled`, shared Tool deny, Skills, global
execution policy) already publish to later Turns `[V: src/runtime/policy/,
settings-manager.ts:263-305]`.

The obstacle is not a flag. At bootstrap one `SandboxConfig`, one immutable
`FilesystemPlan`, one native `CommandRunner`, the dependency reads and the shared
Exec temporary directory are created and spread by value `[V:
src/runtime/composition/runtime-builder.ts:376-388, :953-967,
src/builtins/tools/environment/contribution.ts:36-47]`.

The [Spike](spike-results.md) showed the layer is fully parameterized: one
process ran a contained command, switched to host-direct, built a second
contained runtime and kept the first usable `[S: P1, P4]`. The remaining work is
publication semantics, not containment.

## Decision shape

One frozen `SandboxRuntime` value owns everything the Sandbox contributes at
runtime: the normalized `SandboxConfig`, the `FilesystemPlan` (absent when
disabled), the native `CommandRunner` (absent when disabled), the dependency
reads and the shared Exec temporary directory.

A holder publishes it with a generation number, the way `AgentPolicyState`
publishes Agent policy. Consumers do not read the holder directly; a Root Turn
captures the generation once and passes the captured value down:

- A new Root Turn uses the current generation.
- An admitted Turn, an issued Smart evaluation and a delivered approval keep the
  generation they started with `[D: owner answer of 2026-12-14]`.
- Child Turns inherit the generation captured by the parent Turn that spawned
  them, not the current one. They are constructed during the parent Turn
  `[V: src/runtime/composition/runtime-builder.ts:880-903]`, so this needs an
  explicit thread-through rather than an implicit read; without it a Child would
  be approved against the parent plan and executed against the new one.
- The plan changes at the Turn boundary because the system prompt already
  reported `hostTempDirectory` and the Exec temporary grant computed from it
  `[S: P5; V: src/runtime/RuntimeApp.ts:1559-1578, src/runtime/prompt-factory.ts:33-34]`.

Publication is a single switch after preparation succeeds. There is no partial
publication and no fallback to host-direct execution `[S: P3]`.

### Permission modes are declared, the effective value is derived

`SessionPermissionRegistry` keeps the mode a Session declared and folds it with
the capability of the generation in effect for the reader:

```
effective = sandboxEnabled ? declared : 'manual'
```

`sandboxEnabled` is not one global value. An admitted Turn and its Child Turns use
the generation they captured at admission; Session-level commands and emitted
client state use the published generation `[V: RuntimeApp.ts:1481,1597,1635;
smart-approval.ts:78]`. That split is required by D-1: if the fold used the
published value everywhere, a hot enable would leave an admitted Turn reporting an
effective `smart` that its own captured `sandboxEnabled` then blocks, and a hot
disable would silently change the mode a running Turn authorizes against.

Every reader and every emitted `SessionPermissionState` carries the folded value
`[V: SessionPermissionState at src/core/approval/types.ts:37; readers at
RuntimeApp.ts:406,1597,1626,1660]`, so no consumer needs the capability and
`SessionPermissionState` does not change. Two things follow:

- A disable writes no Session state at all. There is no revert step, no ordering
  against publication and therefore no gap in which a new `smart` selection could
  survive the switch, which is the race the previous revision of this plan had.
- An enable needs no restore step either: the declared value is still there, and
  the switch makes it effective again for new Turns.

The cost is not a ternary at each read site. It is four concrete things, all named
in SHT-5: the fold needs the generation in effect, it must cache the folded value
per (declared, capability) pair so object identity does not churn under the
approval fingerprints `[V: src/runtime/policy/smart-approval.ts:68-76]`, it must
emit published-fold changes or clients keep showing the old mode, and the
`allow_all` candidate path must move to the registry change stream.

## Read points to convert

This is the authoritative inventory. The first revision of this plan listed only
some of them, which is why SHT-3 could not have held.

| # | Consumer | Site | Today reads | After |
| --- | --- | --- | --- | --- |
| 1 | Bootstrap assembly | `runtime-builder.ts:376-388` | startup configuration | unchanged; publishes generation 0 |
| 2 | Environment unit registration | `runtime-builder.ts:953-967`, `contribution.ts:36-47` | plan and runner captured by value | dynamic view, see SHT-3 and [D-2] |
| 3 | Host file-tool access per call | `runtime-builder.ts:819-838` | `resources.filesystemPlan` | captured generation |
| 4 | Child authorization evaluator facts | `runtime-builder.ts:889-890` | `appConfig.agents.sandbox` bootstrap snapshot | captured generation |
| 5 | Child approval plan | `runtime-builder.ts:899` | `resources.filesystemPlan` | captured generation |
| 6 | Approval filesystem precheck | `tool-authorization.ts:101-104` | `resolveFilesystemPlan()` | captured generation |
| 7 | Permission-mode prerequisite | `RuntimeApp.ts:436` | `appConfig.agents.sandbox.enabled` bootstrap snapshot | published generation |
| 8 | Turn sandbox facts | `RuntimeApp.ts:1481-1484` | bootstrap snapshot and plan | captured generation |
| 9 | Prompt temporary directories | `RuntimeApp.ts:1559-1578` | plan | captured generation |
| 10 | Turn tool access and Session files grant | `RuntimeApp.ts:1599-1615`, `:1527` | plan | captured generation |
| 11 | Smart Reviewer constraints | `RuntimeApp.ts:1633` | `appConfig.agents.sandbox` bootstrap snapshot | captured generation |
| 12 | `agents:sandbox` section baseline | `runtime-builder.ts:437` | startup configuration | last applied generation |

Site 7 is not optional: it gates `createSession` and `setSessionPermissionMode`,
so if it keeps reading the bootstrap snapshot, a hot enable leaves `smart`
unselectable and a hot disable leaves selectable modes that every evaluation then
blocks.

## Review findings and their resolution

| Finding | Resolution | Evidence |
| --- | --- | --- |
| Read-point inventory incomplete; the original SHT-3 acceptance was unreachable | Sites 7 and 4/5 added; SHT-2 now owns the mode prerequisite and the evaluator facts | `[V]` table above |
| A "preparing" state cannot exist: Settings serializes saves and has no push channel | Withdrawn. The apply is awaited inside the serialized save, exactly like the LLM section, and the existing `applicationState` vocabulary is reused | `[V]` `settings-manager.ts:263-305`, `:105`, `client/settings.ts:16-24` |
| A failed enable can leave an unbootable configuration | Roll the saved file back, as the LLM section does, and report `fileState`/`rollback` | `[V]` `settings-manager.ts:307+` |
| Enabling from a Sandbox-off start needs a Tool registration change; scope understated | Real, but **smaller than first assessed**. The per-call resolution seam already exists in all eight file and image Tools; the defaulting rule is what cannot express "no policy now". `exec` needs no factory change at all. Re-assessed as about three lines per Tool plus one contribution change, no signature change | `[V]` `read-file-tool.ts:75` and the seven identical sites; `exec-types.ts:173` |
| Authoritative documents list wrong or missing | Corrected: `docs/architecture/configuration.md`, `docs/architecture/builtin-tools.md` **and `docs/specifications/configuration.md`** added, the non-existent `docs/architecture/runtime-composition.md` removed | `[V]` `architecture/configuration.md:72,85-90`, `architecture/builtin-tools.md:127-131,162`, `specifications/configuration.md:57` |
| Child Turn inheritance undefined | Defined above; Child Turns inherit the parent generation | `[V]` `runtime-builder.ts:880-903` |
| Host-loopback warning has no channel after a hot enable | The sandbox apply returns `warnings`, the field the LLM apply already returns | `[V]` `settings-manager.ts:298-301` |
| ADR overstated "only operator-facing switch" and misattributed the startup-only fact | ADR-037 corrected: memory and Extension enablement also restart; the startup-only fact comes from ADR-028 and the Sandbox specification, not ADR-031 | `[V]` `runtime.md:266-274`, `specifications/sandbox-execution.md:16-18` |
| Mode downgrade has no enumeration; status type would need widening | `SessionPermissionRegistry` gains `entries()` over a source that already exists; no shared type change is needed once the LLM-shaped apply is reused | `[V]` `SessionPermissionRegistry.ts:6-63`, `SessionCoordinator.ts:55,80` |
| Client needs Sandbox status wording and new states | Superseded: the client already renders `restartRequired` and any `applicationStatus !== 'current'` generically, and already handles `rollback_failed` | `[V]` `SettingsPanel.vue:90,481,608-609,317-320` |
| Reverting before publication is enough | Superseded twice. Re-review found that the revert-to-publish gap admits a new `smart` selection; the owner then replaced the ordering with a fold, so there is nothing to revert and no gap. Neither the revert nor the sweep is a requirement any more | `[V]` `RuntimeApp.ts:409-441`, `smart-approval.ts:78` |
| Repeated toggles show no accumulation | True within measurement resolution only: the delta was read at 1 MB granularity per cycle, no baseline RSS was captured before cycle 1, and Node exposes no handle count | `[V]`/`[S: P6]` |

## Non-goals

- No change to MXC, bubblewrap, Node, Host capability detection or the containment
  rules themselves `[S: P2, P3]`.
- No Session, Approval or Channel protocol change.
- No change to `agents:memory`, Extension or LLM enablement, which keep their own
  restart semantics `[V: runtime.md:266-274]`.
- No mid-Turn system prompt rewrite and no re-admission of running Turns.
- No new UI surface and no client change: the `agents:sandbox` section simply
  stops reporting `restartRequired`, which the existing panel already renders.

## Readiness before Delivery

| Requirement | State |
| --- | --- |
| Spikes for remaining unknowns | [Complete](spike-results.md): repeatable creation, containment, explicit failure, prompt-fact timing, and twenty-toggle accumulation on both hosts (P6 addendum) |
| Plan Items with acceptance criteria | SHT-1 to SHT-7 below |
| Non-goals and boundaries | Above |
| Accepted ADR | [ADR-037](../../../decisions/adr-037-sandbox-runtime-hot-reconfiguration.md) - **Accepted** 2026-12-14 |
| Plan acceptance | **Accepted** by the owner on 2026-12-14 (revision 2). Delivery is authorized |
| Applied Specification revisions | Applied on 2026-12-14 in [Sandbox Execution](../../../specifications/sandbox-execution.md), [Runtime Composition](../../../specifications/runtime-composition.md), [Approval Lifecycle](../../../specifications/approval-lifecycle.md) and [Configuration](../../../specifications/configuration.md); [the draft](spec-revisions.md) is retained as the provenance record |
| Current Architecture and specification updates | `docs/architecture/configuration.md`, `docs/architecture/builtin-tools.md`, `docs/architecture/runtime.md`, `docs/specifications/configuration.md` |
| Module ownership and dependency direction | Runtime composition owns publication; Settings owns save/rollback; Builtins Environment keeps owning the leaf validator, plan and runner construction |
| Compatibility and removal | The startup-difference `restartRequired` marker for `agents:sandbox` is removed once the applied path exists; no compatibility flag is kept |
| Owner decisions | D-1 to D-4 all decided 2026-12-14 |
| Focused tests identified | Listed per item |

## Plan items

| Item | State | Gate |
| --- | --- | --- |
| SHT-1: Publish the `SandboxRuntime` generation and capture it per Root Turn | Completed (2026-12-15) | Foundation. No behavior change while nothing reconfigures it. |
| SHT-2: Convert every consumer in the read-point table | Completed (2026-12-15) | Correctness of the switch. |
| SHT-3: Make the Environment unit read its view per call | Completed (2026-12-16) | Only needed for an enable from a Sandbox-off start; see [D-2]. |
| SHT-4: Apply `agents:sandbox` saves without a restart | Completed (2026-12-16) | Delivery of the owner-visible outcome. |
| SHT-5: Derive the effective mode from the published generation | Completed (2026-12-16) | Correctness of the mode prerequisite; replaces the earlier revert-and-sweep design. |
| SHT-6: Replace the restart marker with applied status in Settings | Completed (2026-12-16) | Honest client reporting. |
| SHT-7: Validate on both Hosts without a restart | Completed (2026-12-16) | Dual-Host native Runtime acceptance and Current Architecture updates recorded below. |

### SHT-1: Publish the `SandboxRuntime` generation

Introduce the frozen runtime value and a holder with the publication and capture
discipline of `AgentPolicyState`. Bootstrap publishes generation 0 from the
startup configuration, so a Runtime that never reconfigures behaves identically
`[V: runtime-builder.ts:376-388]`.

Acceptance: no observable behavior change; the existing Sandbox suites pass
unchanged; one focused test shows a published replacement reaching the next Root
Turn.

Evidence (2026-12-15, Windows, Node 24.22.3): generation 0 is assembled before
Builtin registration. A focused Root Turn test publishes generation 1 after
admission but before prompt construction: the admitted Turn omits the new Exec
temp grant and the next Root Turn reports it. Runtime and Sandbox unit tests
passed (171 passed, 10 skipped), as did native MXC integration (10 passed,
5 skipped) and TypeScript checking. Settings publication and the remaining
consumer conversions are not part of SHT-1.

### SHT-2: Convert every consumer

Convert sites 3 to 12 of the read-point table to the captured generation. Site 7
must read the published generation; sites 4 and 5 must read the parent Turn's
capture, not the current publication.

Acceptance: a table-driven test per converted site proving it observes the
captured generation; one test proving a published switch is invisible to an
admitted Turn and visible to the next; one test proving a Child Turn spawned by an
admitted Turn keeps the parent generation.

Evidence (2026-12-15, Windows, Node 24.22.3): Root Turn prompts, authorization
constraints, Session-file access and permission-mode prerequisites use the
captured or published generation at their respective boundaries. Child
authorization and filesystem checks retain the parent's capture after a later
publication; Settings compares its Sandbox section against the current applied
configuration. Focused Runtime, intake, composition, authorization, subagent and
Settings suites passed (223 passed); TypeScript checking and `git diff --check`
passed. SHT-3's per-call Environment access resolution remains unchanged.

### SHT-3: Make access resolution generation-aware

Only needed for a switch that starts from Sandbox off `[D-2]`. This is smaller
than a registration change and does not change a Tool factory signature, because
the per-call seam already exists: all eight file and image Tools resolve their
policy and bridge per execution `[V: read-file-tool.ts:75, write-file-tool.ts:44,
edit-file-tool.ts:59, apply-patch-tool.ts:274, list-dir-tool.ts:40,
read-image-tool.ts:49, file-search-tool.ts:54, grep-search-tool.ts:83]`.

What that seam cannot express is "the current generation has no policy": the
defaulting form `const { policy = basePolicy, bridge = baseBridge } = ...` puts the
registration-time values back whenever the resolution has nothing to say. Three
changes, with no Tool factory signature change:

- `contribution.ts:40` always supplies `resolveAccess` instead of only when a plan
  existed at registration.
- Each of the eight Tools distinguishes "no per-call override" from "the current
  generation has no policy" at that one line, about three lines each.
- `exec` forwards `ToolExecutionContext.turnId` through an optional internal
  `RunCommandOptions.turnId`; composition uses that identity to select the
  captured Root/Child runner, while `signal` remains the per-call cancellation
signal. A supplied `turnId` without an active turn is an explicit error;
standalone calls without a `turnId` keep the registration-time runner.

A facade over the frozen policy and bridge is rejected because the Tools branch on
presence, not on content `[V: same sites]`.

Acceptance: a unit registered while Sandbox was off executes contained after a
publish and host-direct again after a disable, with no re-registration; a unit
registered while contained loses containment on disable; the host-direct path does
no policy or bridge work; the existing Tool suites pass unchanged.

Implementation (Completed): Environment resolution is available when
registration starts without a plan; `null` explicitly removes the policy and
bridge, while `undefined` retains registration-time access. Invalid or
mismatched Turn identity now fails explicitly instead of falling back to
registration-time access. Exec forwards `turnId` through both foreground and
managed runner calls, and composition selects the captured Root/Child generation
while preserving per-call cancellation. Focused contribution (7), Exec Tool
(15), RuntimeApp routing/fail-closed (4), and Child orchestration (19) tests
passed; `npx tsc --noEmit` and `git diff --check` passed.
Broader Environment and RuntimeApp runs encountered MXC-dependent tests blocked
by this environment's Node version gate (Node 24.21 or later required).

### SHT-4: Apply `agents:sandbox` saves without a restart

Mirror the LLM section, which is the existing specification for this shape
`[V: settings-manager.ts:263-305]`:

- Validate the saved value, then prepare the candidate runtime off the current
  publication: dependency reads, eligible host `PATH` reads **recomputed for the
  candidate configuration** `[V: runtime-builder.ts:376-381, dependencies.ts:23]`,
  the shared Exec temporary directory, the plan, then the runner with its Host
  capability probe. This costs about 0.12 s on Windows and about 0.85 s on Linux
  at first activation `[S: P1]`, inside a 60 s client request budget
  `[V: client/settings.ts:16-24]`.
- Publish only when every step succeeds; return `warnings` for the host-loopback
  risk.
- On a **known** failure before publication, restore the previous file and report
  `fileState`/`rollback`/`applicationFailure`, exactly as the LLM path does.
- On an uncertain thrown publication error, report unknown state and do not
  attempt rollback `[V: settings-manager.ts:281-289]`.
- On failure after publication is confirmed, do not pretend the file is the
  problem; report the confirmed status.
- Reverting the saved value to the applied one clears the pending state without
  another publication.

Acceptance: focused tests for enable, disable, revert, known pre-publication
failure with file rollback, uncertain throw without rollback, and concurrent
saves; a result that distinguishes applied, failed and already-equal; no path that
degrades to host-direct execution after a failed enable.

Implementation (Completed): Sandbox saves now prepare the candidate from its
validated saved configuration, recomputing dependency and eligible host `PATH`
reads and preparing the shared Exec directory, plan and runner before switching
the published runtime. Known preparation failures restore the prior file;
uncertain thrown publication outcomes retain the saved file and report unknown
application state. Equal configurations avoid publication, and host-loopback
configurations return a warning. Focused Settings (35), RuntimeApp integration
(1) and Agent policy Settings (12) tests passed, as did TypeScript checking and
`git diff --check`.

### SHT-5: Fold the declared mode with the generation in effect

`SessionPermissionRegistry` keeps the declared mode and folds it with a capability
flag `[V: SessionPermissionRegistry.ts:6-63]`. Add `entries()` so a published
change can visit every live Session. Five mechanisms, no revert and no sweep:

- The fold takes the capability as an argument rather than reading one global
  truth: a Turn folds with the generation it captured, Session-level commands and
  emissions fold with the published generation `[V: RuntimeApp.ts:1481,1597,1635]`.
- Cache the folded state per (session, declared, capability) so `get` returns a
  stable object; the frozen state participates in automatic-approval fingerprints
  `[V: smart-approval.ts:68-76]`.
- On publication, recompute the published fold for every entry and emit the
  changed ones, because a capability change is otherwise invisible to clients.
- Move `allow_all` handling to the registry change stream: today it is inline in
  `setSessionPermissionMode` `[V: RuntimeApp.ts:409-441]`, so a capability-driven
  transition into `allow_all` would otherwise arrive without the
  `authorizeSession()` call. The call supplies `session_allow_all` candidates
  only for pending requests whose active Root or Child Turn captured Sandbox
  enabled; each still finalizes after its required checks
  `[V: docs/specifications/approval-lifecycle.md:124-132,
  TurnInteractionManager.ts:135-143]`.
- Make `smart-approval.ts:78` consistent by construction: it must receive a mode
  already folded with the same capability flag it tests, rather than a folded mode
  and a different flag.

Issued Smart evaluations and pending approvals keep the generation they captured
`[V: docs/specifications/approval-lifecycle.md:122-125]`. A mode selected while the
Sandbox is disabled cannot happen: the prerequisite rejects it
`[V: RuntimeApp.ts:434-438]`, so `declared` only ever holds a mode the user could
select at the time.

Acceptance: declared `smart` then disable reads `manual` for a new Turn and in the
emitted state, while an already admitted Turn keeps folding to `smart`; enable
restores `smart` for new Turns and emits once; an explicit `manual` while disabled
stays `manual` after an enable; `get` returns the same object while nothing
changes; `allow_all` arriving through an enable leaves Sandbox-off Root and
Child requests awaiting human approval, while the next Sandbox-on Turn uses
the restored mode; no state is written on disable.

Evidence (focused local validation): RuntimeApp Sandbox-generation and permission
folding tests passed (2); SessionPermissionRegistry, RuntimeBuilder and tool
authorization tests passed (42); TypeScript checking and `git diff --check`
passed. The initial focused run did not execute the native Exec case, which
requires Node 24.21 or later. See SHT-7 for native acceptance and the review
follow-up for the pending-approval regression.

### SHT-6: Replace the restart marker with applied status

The `agents:sandbox` section compares saved values with the last applied
generation instead of the startup baseline `[V: runtime-builder.ts:437,
section-views.ts:29-34]`, and reports the apply outcome through the existing
`applicationState` and `fileState`/`rollback` vocabulary.

No client protocol change is needed: the panel renders `restartRequired` and any
`applicationStatus !== 'current'` generically and already handles a
`rollback_failed` result `[V: SettingsPanel.vue:90,317-320,481,608-609]`.
The Sandbox editor and Allow All help describe the Turn boundary and distinguish
save-time capability failures from restart requirements. `agents:memory` and
Extension sections keep their restart semantics.

Acceptance: section-view tests for applied, failed and reverted states; one client
test proving a Sandbox save no longer shows a restart badge while the other
sections still do.

Evidence (focused local validation): Settings section projection and manager tests
passed (69), as did the SettingsPanel tests (28), TypeScript checking and
`git diff --check`. Sandbox save responses now report `current` after apply,
`not_applied` when the saved and applied configurations differ, and `unknown`
when publication cannot be confirmed; Sandbox never reports a restart
requirement. The client test confirms an applied Sandbox save has no restart
badge, while the existing Memory test still confirms restart-required behavior.

### SHT-7: Validate on both Hosts without a restart

- Focused and Contract tests for SHT-1 to SHT-6.
- Native integration on Windows MXC BaseContainer and WSL bubblewrap: enable and
  disable without restarting the process, with one configured `deny` path and one
  granted write path proving the effective policy changed.
- Two live Turns per Host: start with Sandbox off, enable from Settings while the
  Runtime runs, run a contained command in a new Turn, disable, run a host-direct
  command in another new Turn. Record the native backend actually used.
- One failure Turn: request an enable the Host cannot satisfy, confirm the
  Runtime keeps the previous policy, reports it and restores the file.
- One accumulation Turn: twenty enable/disable cycles inside a live Runtime, which
  repeats P6 with Sessions, Settings and channels attached.

Acceptance: recorded results in this Change plus Current Architecture updates for
`builtin-tools`, `configuration` and `runtime`.

#### SHT-7 results (2026-12-15)

- Node 24.22.3 acceptance passed on Windows MXC BaseContainer and Ubuntu WSL2
  bubblewrap 0.6.1. The focused Runtime test drives Root Turns through the
  public Channel message path and verifies host-direct writes before and after
  Sandbox publication, an allowed write, a denied write, and a usable native
  runner after twenty enable/disable cycles. Windows: 1 passed; WSL: 1 passed.
- An injected candidate-runner preparation failure returned
  `application_failed_rolled_back`, restored the previous Sandbox config, and
  left host-direct execution working. This validates the failure/rollback path
  on each native-capable Host; it does not claim to emulate an unsupported OS.
- Focused SHT-1 through SHT-6 regression selections passed: 97 Runtime and
  related cases, 69 Settings cases, 28 Settings-panel cases, and the existing
  targeted type check. Native MXC integration also passed: Windows 10 passed,
  5 skipped; WSL 14 passed, 1 skipped.
- The twenty-cycle memory diagnostic forced V8 GC after each enable/disable
  pair. Post-GC heap drift was about 0.4 MB on Windows and 0.3 MB on WSL; RSS
  drift was about 0.9 MB and 1.5 MB respectively, including the final command.
  Node active-resource counts stayed at four entries (three `PipeWrap` plus one
  transient `CloseReq`/`FSReqPromise`). No monotonic active-resource growth or
  material retained-heap growth was observed. This is not an OS handle-count
  measurement and does not prove the absence of all native leaks.
- Updated [Builtin Tools](../../../architecture/builtin-tools.md),
  [Configuration](../../../architecture/configuration.md), and
  [Runtime](../../../architecture/runtime.md) with the verified applied-state
  and Turn-capture behavior. The owner confirmed the manual permission-mode
  browser retest passed on 2026-12-16 and approved closeout and archival.

#### Review follow-up (2026-12-16)

- Child authorization now uses the captured generation's base filesystem plan,
  matching Child file tools. It does not inherit the Root Session's private
  `files/` grant. The focused Runtime regression failed before the fix and
  passed afterward: Root retains its grant, Child is denied that path, and
  Child can still use an explicitly writable workspace.
- On Windows with Node 24.22.3, the focused Runtime and authorization selection
  passed (18 cases), including the existing three-level workspace handoff.
  `tsc --noEmit` and `git diff --check` passed. No full-suite or WSL rerun was
  performed for this follow-up.
- Allow All candidates now use the pending request's active Turn to check the
  captured Sandbox capability. The amended Runtime regression performs real
  `write_file` calls: neither a Sandbox-off Root nor its Child writes when
  Sandbox is re-enabled, both write after explicit user approval, and a new
  Sandbox-on Turn uses the restored Allow All mode without a prompt. The Windows
  Node 24.22.3 focused selection passed (29 cases), as did `tsc --noEmit` and
  `git diff --check`. The exact pending-approval regression also passed on WSL
  with Node 24.22.3 and bubblewrap 0.6.1 (1 selected, 89 skipped). No full-suite
  rerun was performed for this follow-up.
- After the scoped follow-up fixes, root and WebSocket workspace TypeScript
  checks, `npm run lint`, `git diff --check`, and FT-01/FT-13 architecture tests
  passed (4 tests). The WebSocket workspace suite passed (347 tests). Root
  `npm run test:all` reported 2,294 passed and 17 skipped, with four Vue client
  suites failing because the default root config does not load the Vue plugin;
  those suites passed under the WebSocket workspace's Vue-enabled config. No
  other test failures or timeouts remained. Full-suite status is therefore not
  clean under `test:all`.
- Fixed permission notifications that reused the last declaration's client ID,
  which skipped that browser during Sandbox publication. The WebSocket
  regression received neither update before the fix and received `manual` on
  disable and `smart` on re-enable afterward, without polling. Seven focused
  tests and root and WebSocket TypeScript checks passed. The owner confirmed the
  manual browser retest passed on 2026-12-16.

## Owner decisions

- **D-1: Apply timing is the Turn boundary.** Confirmed by the owner on
  2026-12-14 and by `[S: P5]`. Consequence: a switch never affects the Turn that
  is running, including its Child Turns.
- **D-2: Scope of an enable from a Sandbox-off start.** Decided on 2026-12-14:
  included. SHT-3 wires the existing per-call resolution seam to the published
  generation so the off state can become contained without re-registration; after
  re-review this is about three lines in each of eight Tools plus one contribution
  change, and no factory signature change. The deferred alternative - shipping
  only contained-start to disable and contained to contained, with "off to on
  needs a restart" - is not taken.
- **D-3: Client notice.** Decided on 2026-12-14: `warnings` only, reusing the LLM
  section's field. No separate "containment changes at the next Turn" notice is
  added.
- **D-4: Whether a disable forgets the declared mode.** Decided on 2026-12-14:
  derived, declared survives. A disable writes no Session state, and an enable
  makes the declared mode effective again. The fold uses the generation in effect
  for the reader, so an admitted Turn keeps the mode it started with. The accepted consequence is that while
  the Sandbox is disabled the panel shows `manual` even though the declared mode is
  `smart`, because the protocol carries only the effective value. The alternative -
  clearing the declared value on disable - is not taken.

## Open questions

- **Q1: Save-path latency.** Closed. Worst case is the Linux first activation,
  about 0.85 s `[S: P1]`, inside a 60 s client request budget `[V]`. The LLM
  section already blocks its save on a runtime apply `[V]`.
- **Q2: Accumulation across repeated toggles.** Closed for what can be observed.
  `CommandRunner` is still a bare function with no disposal contract `[V:
  src/builtins/tools/environment/process/exec-types.ts:173]`, so no publication
  releases anything explicitly. Twenty successive publications on both hosts kept
  creation time flat (Windows 3.9 ms then 3.5 ms, Linux 28.7 ms then 28.2 ms) with
  a zero per-cycle RSS delta and a usable first runner at cycle twenty `[S: P6]`.
  Node exposes no handle count, so "no leaked container handles" stays unproven;
  it is not assumed either. SHT-7 repeats the measurement inside a live Runtime,
  and a runner lifecycle seam becomes a follow-up item only if that shows growth.
- **Q2b: What the 0.85 s first activation is made of.** Partly open. Steady-state
  construction is about 29 ms per cycle `[S: P6]`, so the one-off cost is real but
  was not isolated: P6 cannot separate SDK load from first container or image
  setup, and it ran with the SDK already imported. It does not change the decision
  (0.85 s fits the 60 s budget) and is recorded so nobody later claims it was
  measured.
- **Q3: Windows first activation under a live Turn.** Measured only in a
  dedicated probe process `[S: P1]`. SHT-7 measures it inside a running Runtime;
  if the probe blocks the Turn loop, prepare moves off the event loop.
- **Q4: `network` and path edits while enabled re-run the capability probe.**
  Decided as "reconfiguration of the same reference" `[D: owner answer of
  2026-12-14]`, but the cost under load is unmeasured for the same reason as Q3.

## Risks

- **Host capability drift.** A Host can satisfy the probe at one moment and fail
  at launch. Launch failures stay launch failures; this Slice does not retry or
  fall back `[S: P3]`.
- **Two runtimes alive at once.** An admitted Turn keeps its generation, so a
  disable does not abort running commands, and a running command never loses
  containment `[S: P4]`.
- **Linux loopback mode.** `outbound-and-loopback` is rejected at creation on
  Linux `[S: P2]`. A hot enable that requests it fails before publication and
  must report that failure rather than publish a weaker network mode.
- **Memory and Extensions.** Untouched. The same reference pattern may be reused
  later, out of scope here.

## Related contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md) - from
  startup-only facts to a published runtime with a Turn-boundary switch.
- [Runtime Composition](../../../specifications/runtime-composition.md) - one
  internal reconfiguration entry beside `applyLlmConfiguration`, without
  pretending to be a public Extension hot-load API.
- [Approval Lifecycle](../../../specifications/approval-lifecycle.md) - the mode
  prerequisite and what happens to pending entries on disable.
- [Configuration](../../../architecture/configuration.md),
  [Built-in Tools](../../../architecture/builtin-tools.md) and
  [Configuration specification](../../../specifications/configuration.md) line 57 -
  the pages that still call the leaf startup-only.
- [ADR-028](../../../decisions/adr-028-mxc-windows-exec.md) and
  [ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md),
  [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md),
  [ADR-035](../../../decisions/adr-035-host-path-parity.md),
  [ADR-036](../../../decisions/adr-036-exec-session-files-write.md) - the plan,
  temporary directory, PATH derivation and Session grant rules this reuses
  unchanged.

## Closeout (2026-12-16)

The owner approved closeout and archival after final review. SHT-1 through SHT-7
are completed. The Windows and WSL acceptance, focused regressions, permission
notification fix, and manual browser retest are recorded above.

Known evidence limits retained at closeout:

- Root `npm run test:all` reported four Vue client suites that could not resolve
  `.vue` files because the root Vitest configuration does not load the Vue
  plugin. Those client suites passed under the WebSocket workspace's Vue-enabled
  configuration (347 tests); this closeout did not change the root test setup or
  rerun the full suite.
- Q2b remains partly open: the one-off first-activation cost was measured within
  the save request budget, but its SDK-load versus container/image-setup
  components were not isolated. Q4's reconfiguration cost under load also
  remains unmeasured; the owner accepted same-reference reconfiguration.
