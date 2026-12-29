# Tool Yield and Cancellation Plan

> Status: Implemented and validated with one environment exception; owner-approved G3 closeout and archive on 2026-12-29
> Date: 2026-12-27 (accepted by owner at G0)
> Amendment: Accepted by owner on 2026-12-28
> Owner: Project owner
> Type: Architecture slice
> Decision: [ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md) (Accepted)
> Specification: [specification.md](specification.md) (Delivered)
> Earlier discussion: [design.md](design.md) (Draft discussion record)
> Authorization: The owner accepted ADR-040, this Plan and the Specification at G0 on 2026-12-27. TYC-A, TYC-B and TYC-D implementation and focused validation were separately authorized. Other slices and G2 validation remain subject to their own gates. G0 acceptance records no implementation or validation evidence.

## Accepted amendment

The amendment in [Specification](specification.md#accepted-amendment) was
accepted by the owner on 2026-12-28. It supersedes conflicting G0 slice text
below, which is retained as the historical G0 record. It does not release any
G1 slice. The affected slice work and exit criteria are:

- TYC-A: project the common `{ input, control? }` envelope for every Tool;
  extract business input before Hooks and validation. Verify unchanged
  business inputs, a Tool's own `input.control`, optional/empty Host control,
  rejection of unsupported controls and historical Tool Call replay. Until
  supervision and cross-Turn delivery are implemented, report calls to
  Yield-capable Tools as unavailable rather than accepting ineffective Yield
  controls. Remove this temporary restriction when those capabilities work.
  Reserve the `tool_ctl` name, define its input schema and exempt it from
  execution slots; defer its actual registration to TYC-C.
- TYC-C: include Session-scoped `tool_ctl.list` of nonterminal executions
  with ID, Tool name and status, excluding all `tool_ctl` executions. Verify
  Session isolation, that exclusion and that listing does not change execution
  or delivery. Register `tool_ctl` when its operations are implemented.
- TYC-D: allow real user steering in a Host-origin Turn under existing FIFO,
  compatibility, steering and authorization rules. Verify Host input is not
  user authority, actual steering is handled as user input, and existing
  approval routing and stale-review handling are preserved.
- TYC-B/E: correct the retirement wording for `outcome_unknown`; preserve
  quarantine and existing process cleanup without assuming the process exited.

The amendment alone does not authorize code changes or validation; TYC-A and
TYC-B were separately authorized as recorded above.

## 1. Outcome

A Root Tool that can run for a long time declares Yield once, on its
registration. The Model calls it with its ordinary named arguments and may add
a small Host-owned `control` only to that Tool. After its initial wait, the
execution can outlive its Turn under its Session's supervision; its single
completion reaches the Model automatically or starts a new Turn in the idle
Session. While it runs, the Model can request targeted cancellation of selected
execution IDs or read bounded in-memory snapshot content. Work continues until
real settlement within the existing 60-minute deadline, and silence is no
longer a failure.

`exec` becomes the first complete proof of this contract: one foreground-only
business input (`command`, optional `cwd`, optional `env`), Session-owned
supervision, one Host completion at process exit, in-memory snapshot content
from `ProcessRegistry`, and no Model-facing `process` Tool.

`task`, Child Agents, per-Session background capacity, persisted delivery state
and new approval timers are deliberately absent from this delivery.

## 2. Evidence and constraints

- ADR-018's unified admitted execution, accepted receipt pairing, terminal
  outcomes and transcript records are the baseline and stay; this Change
  changes ownership lifetime and the completion delivery boundary, not the
  Provider-neutral execution model.
- The framework's current five-minute inactivity limit is supervision-wide,
  not only an `exec` option. Removing it without replacement changes approval
  waiting, silent commands and delegated work together; all callers and
  authority wording listed below are in scope.
- `exec` currently carries `timeout`, `yieldMs`, `background`, a default
  30-second foreground cancellation path, a race that promotes work to
  `ProcessRegistry` visibility, and a separate coding Tool with status/log/kill.
  None is a necessary Web/Provider/Tool API. They are one old ownership
  handoff and are removed together.
- Execution ownership must span Turns while Provider pairing, Transcript
  records and existing user steering stay as they are. Completion storage is
  the process-local Session registry; the durable Session Transcript remains
  the factual record. Exactly-once across Host crashes is not achievable with
  this boundary and is not required; extra notification after an unpersisted
  discard is accepted.
- Authorization must remain cooperative and current. A Root execution may need
  user approval while its initiating Turn is still running; Yield is deferred
  while that authorization is in flight. After Yield no new authorization is
  accepted. A Host completion never becomes user authority or starts a Turn
  with retained old context: an idle continuation is a Host-origin Turn with
  no user authorization, and work needing it fails `approval_unavailable`.
- `maxLlmCallsPerTurn` is an unrelated Model-call budget with its own
  configuration, Runner reserve and delegation result paths. It has an
  independent companion Change and is not a prerequisite or acceptance gate
  for this Change.

## 3. Scope

1. Registered Tool capability declarations (`yield`, optional `snapshot`
   content description) and Host-generated Model-facing projections with an
   optional top-level `control` only on Yield-capable Tools, plus Host removal
   and validation before Hooks, authorization facts, policy and implementation.
2. Session-owned execution registry and supervision spanning Turns, retaining
   only each execution's lifecycle facts and handles, never old Root context,
   authorization or route; no Turn-owned implementation promises or new owner
   for `ProcessRegistry`.
3. `tool_ctl` Host Tool for targeted `abort` and read-only `snapshot`; Host
   status including `waiting_approval`; synchronous per-execution provider;
   bounded snapshot content and visible errors.
4. Terminal vocabulary preserved end to end (`outcome_unknown` not folded on
   write), 60-minute total deadline and 10-second cancellation grace kept,
   five-minute inactivity timer and `reportActivity()` removed.
5. `QueuedHostMessage` and FIFO claim/dispatch in the existing Session
   scheduler; Host completion is Host-origin input when consumed or when it
   starts an idle Host-origin continuation Turn; atomic handoff vs Turn
   release; bounded Host completion content projection shared by main Model
   and Smart Reviewer.
6. Root Abort scoped to executions started by the aborted Turn; unclaimed Host
   items dropped only in memory; persisted `turn_aborted` on all active Abort
   paths and its minimal trusted history projection; recovery skips currently
   supervised work including on Compaction retries and reads legacy records.
7. `exec` migration and removal of the `process` Tool/`processEnabled` option;
   flat `exec` authorization facts only, including in Transcript reads; update owning
   contracts and architecture documentation after approved delivery.
8. Focused deterministic validation for every boundary above, with no real
   network or human waiting required.

## 4. Non-goals

- Cross-Turn `task`/Child continuation, Child continuation Turns, Child
  approval routing, Child ownership of background work or Yield inside Child
  Sessions.
- Universal Tool input envelopes, Host `control` on non-Yield Tools, user
  supplied Tool schemas for `control`, or Provider-specific behavior.
- Per-Session background quotas, reservations, admission changes, extra slot
  pools or capacity error-code expansion.
- Persisted completion disposition/discard records, new Transcript record
  types, schema versioning/migration rewrites, cross-crash exactly-once
  notification or replaying side effects.
- New streaming/progress protocols, polling subscriptions, terminal-log UI/Tool
  queries, caller-selected snapshot bounds/cursors, interactive stdin or remote
  execution services.
- Removing `agents.maxLlmCallsPerTurn`; owned by the independent companion Change.
- Transferring or replaying old authorization, claimed steering or approval
  routes into continuation Turns, or reworking Smart Reviewer's bounded history
  beyond the shared content projection here. A Host-origin Turn has no user
  authorization and invokes neither Smart nor human approval under old intent.

## 5. Ownership and touched boundaries

| Area | Existing owner / representative evidence | Change responsibility |
|---|---|---|
| Tool contract and registry projection | `src/core/tools/types.ts`, `src/core/registry/types.ts`, `src/core/tools/portable-schema.ts`, `src/runtime/composition/registry-builder.ts`, extension API exports | Add declarations and context callback; composite schema/description generation; reject reserved declaration conflicts; no author mutation. |
| Portable validation and authorize operation facts | `src/core/tools/operation-authorization.ts`, `src/core/tools/portable-schema.ts`, `src/builtins/tools/environment/process/exec-tool.ts`, `smart-approval` normalization/equality | Flat `exec` facts only on capture and Transcript read/write; Host control validated before hooks. |
| Runner / execution framework | `src/core/runner/AgentRunner.ts`, `src/core/runner/async-tools/*`, `src/core/tools/execution.ts`, `src/core/tools/types.ts` | Session-owned supervision lifetime, initial wait eligibility, approve-in-flight deferral and post-Yield `approval_unavailable`, waiting_approval observation, stable completion status/reason, idle removal, recovery; no retained Turn context. |
| Session scheduling / Runtime composition | `src/runtime/RuntimeApp.ts`, `src/runtime/composition/*`, `src/runtime/scheduling/queue-types.ts`, `session-message-scheduler.ts`, channel/approval capability lookup, approval manager | Host queue variant, atomic claim/enqueue/drop, explicit Host-origin input and Turn identity through existing Runner, background live count, Root Abort and turn_aborted persistence; live yielded executions in existing generation pin/retirement and shutdown convergence; one outstanding-work definition for idle-gated deletion; no old auth/steering/route binding or new lifecycle manager. |
| Transcript and Model inputs | `src/core/session/{types,transcript,SessionManager}.ts`, `src/core/model-invocation/lifecycle-projection.ts`, `src/runtime/policy/{smart-approval,reviewer-context}.ts` | Read tolerance and new truthful status, render reason, shared head/tail projection, preserving Host origin and turn_aborted projection. No new record type. |
| Subagents | `src/core/subagent/*`, `src/builtins/tools/task/task-tool.ts`, delegation | Non-Yield task/Child regression; remove reportActivity plumbing without changing Turn semantics. |
| `exec` and process ownership | `src/builtins/tools/environment/process/{exec-tool,process-registry,exec-types,process-tool}.ts`, `environment/{contribution,index}.ts`, `runtime-builder.ts`, `runtime/types.ts` | One exec lifecycle to exit, snapshot callback reads existing buffer, remove old input branches and separate process Tool/option; preserve cleanup/resource bounds. |
| Authoritative documentation | `docs/specifications/tools-and-hooks.md`, `approval-lifecycle.md`, `docs/architecture/tools.md`, `builtin-tools.md`, `runner.md`, Channel references; ADR-018 amendments per ADR-040 | Update only after owner-approved delivery; historical accepted ADRs keep original text unless explicitly amended. |

## 6. Prerequisite and delivery slices

The independent **Remove Model-Call Limit** Change is proposed separately under
[remove-model-call-limit](../../active/remove-model-call-limit/plan.md). It has no
technical dependency on Tool Yield: either may be accepted or delivered
without the other. If both are in progress, avoid concurrent edits to the same
Runner reserve/result code as a merge convenience, not as an acceptance gate.
Its delivery does not authorize this Plan.

### TYC-A — Capability declarations and projected Model contract

- Add registration capabilities and `registerSnapshot`; validate the reserved
  `tool_ctl` Tool name; expose types through the extension API if that API
  exports Tool contracts. Do not inspect author business schemas to decide or
  validate Host control rules.
- Generate Model-facing schema/description at registry snapshot construction
  for Yield/snapshot declarations only; keep non-capable definitions identical.
- Validate and remove raw Model `control` on Yield Tools before before-Hooks
  and business validation; persist raw Assistant input only in its existing
  message record. Author schemas apply only to the stripped business payload;
  never let their `additionalProperties` or declared properties govern Host
  fields. Do not re-extract `control` added later by a Hook. Do not promise to
  sanitize raw persisted/event/historical arguments or trace UI; business and
  current Reviewer decision inputs exclude Host control while raw history is
  untrusted and never re-extracted. Generated Yield guidance names Root-only
  eligibility without a per-agent schema branch.
- Add `tool_ctl` schema/registration and Host slot exemption at the framework
  admission seam, without implementing its operations yet if that requires
  TYC-B; keep Tool absent from Provider/child semantics until complete in C.
- Exit criteria: unit contract tests for unchanged non-Yield definitions,
  independent Host field projection over author closed/open/schema
  `additionalProperties` and author business `control`; schema
  composition/immutability, validation table including all boundary values and
  unknown keys, Hook/current-Reviewer/authorization decision isolation
  including business `control` added by a Hook, raw Provider replay and raw
  trace/history tolerance without sanitization, Root-only generated guidance,
  extension-base compile evidence. No behavior change for non-capable Tools.

### TYC-B — Session-owned execution supervision

The owner accepted the TYC-B and TYC-D focused G1 exit on 2026-12-28. The
combined focused run passed 67 tests across 7 files, and `npx tsc --noEmit`
passed. That acceptance recorded slice validation only, without authorizing
later implementation or G2/G3.

The inactivity timer and `reportActivity()` have been removed. Session-owned
tracking covers admission, direct completion
handoff, recovery suppression and the existing idle gate. Internal Yield,
authorization boundaries, generation leases, and retirement/shutdown
cancellation and convergence are implemented. The TYC-A Yield-unavailable
guard was removed after the public Runner-to-Runtime continuation path was
connected and verified; Root Yield remains unavailable to a Runner without a
Session completion handoff. If shutdown times out with executions still
unconverged, Session and managed-process resources are retained until process
exit and reported as residuals. Focused tests and
TypeScript checks pass; they cover terminal persistence and handoff ownership,
including the old generation's lease while a new Turn uses the current
generation. TYC-D connects completion handoff to the existing Session FIFO.

Focused exit checks verify that approval waiting and Yield do not reset the
60-minute deadline. A non-cooperative execution is quarantined only after the
full 10-second grace period and retains its slot until actual settlement. The
public delete path returns `SESSION_BUSY` with no active Turn and an empty
FIFO while terminal persistence is blocked; deletion succeeds after delivery.
The targeted framework and Runtime selection passed (28 tests), and the
TypeScript check passed.

- Move live execution ownership from Turn scope to Session execution registry;
  convert framework/agent recovery to consult it per attempt; keep slots,
  quarantine, total deadline/grace and cancellation reasons truthful.
- Implement invoking initial wait with authorization-in-flight blocking;
  Yield state transition without retaining originating Root context or route;
  post-Yield authorization rejection; remove inactivity timer and
  `reportActivity()` plumbing.
- Keep current single-Turn completion consumption working for this slice while
  ownership spans Turns; preserve accepted pairing and return terminal facts
  directly when still watched.
- Bind each live execution to the Runtime generation that admitted it for as
  long as its implementation or terminal handling can call that generation's
  callbacks/resources. Retain the existing pin during Yield after Turn release;
  finish terminal persistence/handoff and capture any retained terminal copy
  before releasing it. Queue no old-generation pin or executable callback so
  later steering/continuation naturally uses the then-current generation.
  Include these holders in existing generation retirement and Host shutdown
  cancellation/wait before resources close, preserving bounded residual rules.
- Define Session outstanding work once for idle-gated deletion: active Turn,
  queued item, nonterminal execution, or terminal persistence/handoff still in
  progress; reject deletion while any remains. After idle, use existing cleanup
  without a new deleting marker; no live execution remains to write or enqueue.
- Exit criteria: deterministic fake-timer/fake-implementation tests: terminal
  before wait, wait expiry and Yield, approval pending prevents Yield, approved
  waiting command yields immediately when wait was zero, authorize after Yield
  gives `approval_unavailable`, 60-minute bound and grace, silent work alive
  beyond five minutes, capacity slot held until settlement or quarantine,
  per-attempt recovery skip, errors/rejections close ownership once. Existing
  non-Yield Tool tests remain green. Yielded execution blocks retirement of
  its admitting generation; reload/shutdown requests cancellation and reaches
  convergence before resources close; terminal handoff release lets a later
  completion use the new generation with no old pin; resistant work follows
  bounded residual/unknown rules. Session deletion reports busy across live,
  approval-waiting, and terminal handoff windows, and after idle no deferred
  write or enqueue races cleanup.

### TYC-C — `tool_ctl` and bounded snapshot content

The owner accepted the TYC-C focused G1 exit on 2026-12-28. The targeted
framework, Runner, registry, Runtime composition, and interaction tests passed
(127 tests across 6 files), as did `npx tsc --noEmit` and `git diff --check`.
This acceptance does not authorize TYC-E implementation, G2 release validation,
or G3 closeout.

The Host registers `tool_ctl` without opening the reserved name to
contributions. `list`, `abort`, and `snapshot` use the same Session execution
registry and the common slot-exempt admission path. Approval status reflects
an actual outstanding human decision. A terminal snapshot reuses the last
successful bounded live read, if any, without calling the provider again.

- Implement `tool_ctl` Host admission cross-field validation before framework
  submission/lookup: violation yields immediate paired `invalid_input`, no
  execution ID or per-ID result. Implement Session-scoped lookup, abort
  acceptance with independent idempotent requests and `notAccepted` reasons,
  read-only snapshot status `active|waiting_approval`/terminal statuses,
  provider errors visible, Host bound/truncation marker.
- Derive waiting status from Host authorization-in-flight/human wait tracking,
  not Tool self-report; snapshot never yields, consumes, wakes or cancels.
  Once settled, never invoke the provider again; terminal content can only be
  a self-contained bounded copy captured before admitting-generation release.
  Terminal addressability ends with delivery/claim/drop of the execution record.
- Exit criteria: mismatched or duplicate `op` fields return immediate
  `invalid_input` with no execution/lookup; mixed live/terminal/unavailable/
  foreign IDs order and reasons; already-cancelling no-op; parallel dispatch
  not waiting for stop; slot-exempt admission with all eight slots full;
  status transitions during auto evaluation, approval wait and grace;
  provider undefined/string/throw/non-string while live and not called after
  settlement; captured terminal copy available only until record retirement,
  absent copy yields status without content/error; exact boundary at 15,000
  and 18,000; surrogate pairs not split; marker within bound; unavailable
  after delivery/claim/drop; fork cannot address parent executions.

### TYC-D — Completion delivery across Turns, Abort and recovery

The owner accepted the TYC-D focused G1 exit on 2026-12-28 using the same
combined validation recorded under TYC-B.

Terminal status and reason are retained with legacy read compatibility; the
Runner accepts explicit Host-origin input and permits
actual user steering under the accepted amendment. Abort facts are persisted
and projected into retained active history. Model and Reviewer completion
content use the same configured head/tail projection while Transcript content
remains complete. Runtime FIFO, completion handoff, continuation scheduling,
authorization integration and in-memory drop/recovery are connected. Focused
tests cover a public Yield chain through the real Runner and idle Host-origin
Turns, default and explicit waits, Child non-Yield behavior, actual steering
updating Host Turn authority without inheriting an approval route, both active
completion-consumption boundaries with steering disabled and FIFO user-head
blocking, Yield after a steering response, completion and handoff failure during
a Model call, actual next-Turn recovery after failed continuation startup, and
Root Abort dropping a queued Host completion without suppressing a later one.
Root Turn-end presentation now emits the live nonterminal Session count through
Channel fanout on completion, Abort, failure, and shutdown nonconvergence; CLI
and WebSocket render transient observations. Focused tests cover active and
approval-waiting work, terminal persistence pending, session isolation,
continuation chains, Channel delivery, and those terminal paths. Runtime,
framework, Runner, CLI, and WebSocket focused regression passed (311 tests);
host and Client type checks and the WebSocket Client build/asset verification
passed. A Runner test also checks that Compaction omits an old completion
without suppressing recovery of an undelivered completion.

Yielded execution handoff and persistence failures now reach the original
Runner while it is active; failures after release are logged. At Root release,
terminal events the Runner has not claimed are handed to the existing Session
FIFO without replaying observers. If handoff fails or is unavailable, the
durable terminal remains recoverable, registry delivery ownership is retired,
and diagnostics preserve the original failure and any drain or handoff error.
The targeted framework, Runner, and Runtime regression passed (242 tests);
the TypeScript check passed.

Runtime preparation interrupted by the Root signal now persists `turn_aborted`
and sends the normal aborted Channel event pair without entering the Runner.
The Runtime model-resolution regressions distinguish actual cancellation from
an unrelated error that races Abort. The Runtime test file passed (102 tests),
and the TypeScript check passed.

Runtime now registers the Root Abort controller before publishing
`turn_start`. The regression reproduces cancellation from a synchronous
subscriber and verifies that it bypasses the Runner, persists one
`turn_aborted`, and publishes the ordinary aborted Channel events. The
focused Runtime selection passed (18 tests), and the TypeScript check passed.

The Host continuation recovery test now also covers Abort during model
resolution, after the queue item was claimed but before Runner entry. The
terminal survives without suppression or idle redispatch; the next ordinary
Turn recovers it once with the original accepting Turn ID and no Tool replay.

The startup-failure case also closes and reopens the Runtime on the same
Agent Home with a fresh SessionManager. Idle startup leaves the Transcript
unchanged and starts no Turn. The next ordinary Turn receives the undelivered
completion once, leaves the original terminal unchanged, and starts no extra
Turn or Tool execution. The focused recovery selection passed (5 tests), and
the TypeScript check passed.

Focused verification also confirms that Abort cancels already-yielded work
while its initiating Turn is still active, persists the aborted terminal,
and hands it off once. After release, aborting that Turn's signal no longer
cancels the work. The delivery/recovery selection passed (91 tests), the
Reviewer projection file passed (5 tests), and the follow-up Yield/authority
selection passed (3 tests). The TypeScript check passed.

With steering disabled and the active Turn's only Model call in progress, a
Host completion stays in the Session FIFO. The active Turn makes no extra
Model call; the scheduler starts one Host continuation after release. Its
first request receives the completion as Host input, and the Transcript
records it once with the original accepting Turn ID. The focused FIFO and
call-budget selection passed (6 tests), and the TypeScript check passed.

The cross-generation Runtime test now also publishes a new default Model
and Tool snapshot, then updates the Tool policy while the completion is
queued. The Host continuation resolves the published Model and sees both
the new Tool and the updated policy at startup. The old execution remains
on its original generation until handoff. The focused selection passed
(4 tests), and the TypeScript check passed.

- Add `QueuedHostMessage` to the existing queue union carrying only owning
  Session and completion identity/status/content/reason. An ordinary active
  Turn claims Host items independently of `steeringEnabled`; projection remains
  Host origin. A Host-origin Turn claims only Host items and has no Channel
  steering source, so queued user items stay for a later ordinary Turn and
  strict FIFO blocks Host items behind a user head.
- Implement idle start of a Host-origin continuation Root Turn through the same
  Runner, Session lock and FIFO. Give it a Runtime-generated turn identity and
  an explicit Host-origin input path, never a synthesized user message or
  `userAuthorization`. Do not retain or seed the initiating request, claimed
  steering, approval route or old generation pin. Current model, policy,
  snapshot and channels are selected when it starts. Operations requiring user
  authorization fail `approval_unavailable` without Smart/human review;
  already-approved executions keep their own lifecycle. The Turn claims no
  queued Channel user steering; newly arriving user input cannot redirect or
  authorize it. An active ordinary Turn claiming Host input keeps its own
  authorization unchanged. Keep the ordinary Root eligibility path so a
  Host-origin continuation can start yielded executions and later
  continuations, with no implicit cap; gated work stays `approval_unavailable`.
- Preserve existing completion validation: persist `host_task_completion.turnId`
  as the original accepting Turn ID when a later ordinary Turn or Host-origin
  continuation consumes it; receiving Turn identity and `parentId` placement
  are separate. Resolve original identity from the live record or persisted
  accepted fact without copying Root context into the queue.
- Keep `afterToolCall` Turn-local: only an active original Runner observing
  its own terminal outcome invokes existing bounded observers. Do not detach
  them for yielded/dropped/deferred outcomes or run them in the receiving Turn.
- Implement direct-wait versus enqueue single synchronous decision and atomic
  handoff at Turn release; enqueue scheduling triggers only normal scheduler.
- Implement Root Abort current-Turn execution scope, unclaimed FIFO drop
  (including Host in-memory only and queued user items; Abort does not deliver
  or replay a dropped user message), all active-Abort-path persisted
  `turn_aborted`; Model history projection; per-attempt recovery keeps its
  triggering Turn's origin, skips same-Runtime dropped notifications, accepts
  possible redelivery after restart and starts no separate idle scan/Turn;
  live background presentation count.
- Update owning Tools/Hooks and Runner guidance contracts after delivery for
  Turn-local `afterToolCall`, generated Root-only Yield guidance, original
  completion `turnId` and raw trace versus business input boundaries.
- Shared Tool Result projection for main Model and Smart Reviewer including
  reason outside projected text. Ordinary-Turn steering still changes that
  Turn's authorization context identity; Host-origin Turns have no user
  authorization, old steering or old route to refresh.
- Exit criteria: fake scheduler/runner turn harness and process-local Registry
  tests for completion while active Turn runs next Model call, completion
  claimed at both boundaries, default steering-disabled delivery, idle start
  of one Host-origin continuation Turn through normal Runner/FIFO and no
  parallel Turn, no fabricated user message or authorization, original
  request/steering/route not seeded into the continuation, approval-gated work
  `approval_unavailable` without Smart/human invocation, non-gated work
  proceeds, already-approved execution continues, receiving active ordinary
  Turn retains own authority, FIFO ordering behind user items/incompatible
  head, Host-origin Turn claims only Host items and never queued user steering,
  queued user item at head blocks Host items behind it and remains for a later
  ordinary Turn, newly arriving user input cannot authorize Host-origin work,
  Host-origin Root can start continuing Yield/continuation chain without an
  implicit cap, completion consumed in a later different Turn still persists
  original accepted `turnId` with separate `parentId` placement, Turn-local
  `afterToolCall` absent when detached/deferred/dropped and unchanged when
  original Runner observes terminal, queued Host item before Release invariant
  across microtask orders, current model/policy/snapshot selection without old
  generation pin, Root Abort scope and drop vs claim order including queued
  user item removed and not executed, terminal stays, later user items remain
  queued for ordinary Turn and schedule normally after release,
  `turn_aborted` every path
  and once, Compaction projection omits/preserves as ordinary context without
  suppressing completion, same Runtime recovery after drop never replays,
  recovery after restart happens only within the next existing Runner attempt,
  keeps that attempt's origin and starts no separate idle Turn, and adds at
  most a duplicate notification without side effects, main/Reviewer truncated
  vs full transcript and explicit marker, live count reflects current
  nonterminal work only. No busy Session reports clean idle.

### TYC-E — `exec` convergence, `process` removal, authority closeout

The owner accepted the TYC-E focused G1 exit on 2026-12-28. The `exec`
delivery passed 109 focused unit tests, two real-process integration tests
(including Windows Sandbox), Host and WebSocket client type checks, and
FT-10. After removing the two direct Core dependencies on the platform
Logger, FT-01 and FT-03 passed without changing the fitness rules. The
follow-up run passed 102 focused framework, Runner, and Runtime tests, the
Host type check, and `git diff --check`. G2 and G3 remain separately gated.

- Replace `exec` modes/timeout inputs with business-only input; single spawn
  lifecycle awaiting exit or host cancellation; ProcessRegistry remains sole
  OS process/output/cleanup owner and provides synchronous snapshot content;
  use flat authorization facts only, with no legacy `exec` fact compatibility
  or data migration. Existing legacy completion tolerance is unchanged.
- Remove Model `process` Tool, registration/description/exports/config option
  `processEnabled`; remove obsolete background-visibility and timeout code and
  update tests that only covered removed paths. Keep sandbox/process cleanup
  and registry capacity behavior covered.
- Update owning Specifications/architecture/ADR amendments and docs README
  entries after validated delivery approval gate; link integrity.
- Exit criteria: `exec` input rejection table; authorization normalization and
  Smart approval equality; legacy `exec` authorization facts rejected on
  capture, write, and read; spawn failure/
  nonzero exit/abort/total deadline/process exit after Yield exactly one
  completion; output in Transcript full vs main/Reviewer bounded; snapshot
  reads current output memory, truncates final bound; registry max active/
  output/retained cleanup and sandbox path tests; old timeout/yield race paths
  absent by tests and compile; no `process` visible; `task` Child exec behavior
  unchanged except now standard non-Yield wait; targeted tests and affected
  integration/fitness suites green after owner releases implementation gate.

Dependency order within this Change: TYC-A → TYC-B → {TYC-C, TYC-D} → TYC-E.
C and D can be pursued in either order after B, but E depends on both because
snapshots and abort are part of the replacement of `process`. The independent
Remove Model-Call Limit companion sits outside this dependency graph.

## 7. Gates and validation

| Gate | Evidence required | Release authority |
|---|---|---|
| G0 decision | ADR-040, this Plan and Specification reviewed; status changes recorded by owner — accepted 2026-12-27 | Project owner |
| G1 implementation per slice | Implement only after owner approves that slice; focused tests in its exit criteria added and pass; no unrelated regression | Approved owner gate; do not assume from docs acceptance |
| G2 release validation | `npm run lint`, focused and full affected unit/integration/fitness suites, production build as approved | Project owner |
| G3 authority closeout | Stable Specifications/architecture/Channel references corrected with implementation evidence; statuses changed through owner approval | Project owner |

**G2 release decision (2026-12-28):** The owner approved proceeding with one
documented exception. Lint, the production build, and integration checks
passed (50 integration tests passed, 5 skipped). The full fitness run passed
15 of 16 checks; after correcting the stale architecture reference, both
FT-12 checks passed on rerun, including after the authority documentation
update. The final unit run passed 2,380 tests with no failures and 13 skips:
12 existing skips and one explicitly excluded Windows volume test. The
earlier Session history timeout did not recur in that run.

The excluded [strict Windows volume test](../../../../src/builtins/tools/environment/common/filesystem-plan.test.ts)
requires `D:\` and failed on this workstation because that volume is absent.
The test and implementation were not changed. The owner will run the
unfiltered unit suite on a Windows machine with `D:\`; that result remains
outstanding. G2 is released with this exception, not as an unqualified
full-suite pass. G3 closeout remains subject to separate owner approval.

**G2 unit exception follow-up (2026-12-28 evening):** With `D:\` available on
the workstation, the previously excluded test was rerun without exclusion. The
focused `filesystem-plan.test.ts` file passed 8 of 8 tests, including
`expands explicit strict Windows volume roots without adding implicit reads`.
The unfiltered `npm test` command also passed on this Windows machine: 2,380
tests passed, 0 failed, 14 skipped, 2,394 total. The remaining skips are
platform- or policy-conditioned cases (POSIX/Linux-only and unavailable link
cases), not the Windows volume test. This follow-up discharges the earlier
unit-layer G2 exception; it does not change G2's other release evidence or
imply G3 closeout.

**Windows MXC acceptance follow-up (2026-12-29):** Client validation found
that Windows permissive `exec` failed before the command ran with
`CreateProcessSecurityEnvironment` (`0x8007010B`). The same failure and
equivalent native requests were observed with the parent runner (`3276169`)
and the delivered runner (`4f75364`), so this is a pre-existing Sandbox issue,
not a Tool Yield regression. The fix ships as a separate commit on this
Change's branch and does not change the Tool Yield contract.

The [Sandbox Execution specification](../../../specifications/sandbox-execution.md)
preserves the shared hard denies and user-configured denies. It permits the
Windows MXC request to omit the three built-in volume-root system-file denies
only when the final grants do not cover them. Both focused
[request projection cases](../../../../src/builtins/tools/environment/process/sandbox/mxc-runner.test.ts)
passed. The focused
[native integration case](../../../../src/builtins/tools/environment/process/sandbox/mxc.integration.test.ts)
reproduced the failure before the fix and returned `SANDBOX_OK` after it.
The owner also confirmed `SANDBOX_OK` in the actual client. TypeScript and
`git diff --check` passed; no full-suite rerun or G3 closeout was performed
for this follow-up.

**Idle continuation model and G2 follow-up (2026-12-29):** Runtime resolves the
originating Turn's model reference from the existing live execution record when
starting an idle Host continuation. This does not affect the receiving model
of an already-running Turn. Thirteen focused tests and the Host type check
passed. The focused tests cover an absent or different configured default,
but do not directly exercise removal of the originating model while a Tool
is running.

The isolated `fcff696` baseline plus this model fix excluded uncommitted Tool
Output Streaming. Lint, production build, and `git diff --check` passed.
Integration passed 51 tests with 5 skips, and fitness passed all 16 checks.
Three unit cases that timed out at default concurrency passed in a focused
rerun and in the full rerun with `--maxWorkers=2`, with no timeout increase.
The unfiltered rerun recorded 2,384 passed, 12 skipped, and one failed because
the workstation lacked `D:\`. The owner accepted this single environment
exception for this run. The same volume test passed in the earlier `D:\`
validation above; the new snapshot has not been rerun on a host with `D:\`.

**G3 authority closeout (2026-12-29):** Owner approved archiving this Change.
The [Runner Turn Flow specification](../../../specifications/runner-turn-flow.md#host-completion-delivery-and-recovery)
records the idle continuation rule. The accepted release scope excludes Tool
Output Streaming, a background-tools UI, and client-side targeted Abort.

Validation commands: focused `npx vitest run --config
vitest.unit.config.ts <test paths>`, `npx vitest run --config
vitest.integration.config.ts <integration paths>`, then `npm run lint`, `npm
run test:fitness`, relevant full test suites and `npm run build` at G2. Use
existing test source patterns and fake timers/controlled implementations;
new test infrastructure is added only if current seam cannot control clock,
queue wake and context lifetime.

## 8. Risks and controls

- **Two completion authorities:** terminal fact persisted and notification
  ownership must live in one Session registry; queue holds notification only.
  Control: single synchronous claim/enqueue/drop decision; test interleavings.
- **Lost notification at Turn release:** control: handoff before/atomic with
  release; invariant tests including delayed model resolution and idle start.
- **Stale or over-broad authority:** original user request and old claimed
  steering stay ordinary history, never authorization for a continuation.
  Model proposals and rationales remain untrusted model output. Control:
  Host-origin explicit input with no user message, `userAuthorization` or old
  route retention; receiving active Turn keeps its own authority; tests for
  approval-gated `approval_unavailable` without Smart/human invocation,
  already-approved work continuation, Host-origin Turn claiming only Host
  items, and queued user steering remaining for an ordinary Turn.
- **Reviewer truncation seen as full evidence:** Control: shared projection and
  marker tests for main and Smart Reviewer; no auto approval fallback on
  incomplete facts; current request/steering passed separately.
- **Removing idle timeout changes waiting behavior:** documented consequence;
  approval waits allowed within initiating Turn until approval or total
  deadline; no separate timer until a future accepted decision; test fake
  clock 60m bound.
- **Read tolerance becomes silent write folding:** control: truthful new write
  test `outcome_unknown`; legacy read-only tests never persist normalization.
- **Aborting wrongly cancels earlier background work:** retain execution
  initiator ownership; test mixed Turns; Root Abort only current initiator.
- **Process cleanup regresses during removal:** keep ProcessRegistry primitives
  and sandbox tests; remove only visibility/handoff adaptation. Stop and
  revise Plan if cleanup cannot remain with one owner.
- **Scope growth:** any request for Child Yield, per-Session capacity, new
  persisted state or approval timer returns to a new accepted decision, not a
  hidden branch in these slices.

## 9. Readiness assessment

G0 accepted by the owner on 2026-12-27: ADR-040, this Plan and the Specification
are Accepted, and the contract is complete enough to sequence implementation
with server/process behaviors backed by existing code seams and no external
SDK dependency that changes architecture. This records no implementation or
validation evidence. G1 remains per slice: no slice is released until the owner
approves it and its focused validation passes as required at that gate.
The independent Remove Model-Call Limit companion remains Proposed,
independent and not a prerequisite or readiness condition.
No spike is proposed before G1 because concurrency questions are local
scheduler/framework ordering that can be tested directly; if TYC-D atomic
handoff cannot be demonstrated with existing queue ownership without a second
scheduler, work stops for an ADR revision rather than adding one.

## 10. Follow-up

- Remove Model-Call Limit: independent companion Change, neither prerequisite
  nor follow-up.
- Cross-Turn `task`/Child ownership and routing; per-Session capacity or
  approval deadlines only if later validated by use, each its own proposal.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
