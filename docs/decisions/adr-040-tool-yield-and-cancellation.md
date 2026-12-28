# ADR-040: Host-Supervised Yielding Tool Executions and Targeted Cancellation

> Status: Accepted
> Decision date: 2026-12-27 (accepted by owner at G0)
> Amendment: Accepted by owner on 2026-12-28
> Owner: Project owner
> Stable contracts: [Tools and Hooks](../specifications/tools-and-hooks.md), [Runner Turn Flow](../specifications/runner-turn-flow.md), [Approval Lifecycle](../specifications/approval-lifecycle.md)
> Supersedes: none; amends specific decisions of [ADR-018](adr-018-unified-async-tool-execution-and-completion-delivery.md) as listed under Migration and rollback

## Accepted amendment

The owner accepted this amendment on 2026-12-28. It supersedes conflicting G0
decision text below, retained as the historical G0 record. Decision acceptance
is separate from implementation and release validation.

- Project a common `{ input, control? }` Model-facing envelope for all Tools,
  without changing Tool authors' business schemas or `execute` inputs. Host
  control is optional; non-Yield Tools permit an empty object but reject
  unsupported control fields.
- Add Session-scoped `tool_ctl.list` for nonterminal execution IDs, Tool names
  and status, excluding all `tool_ctl` executions.
- Serve a terminal snapshot from the last successful bounded live copy, if
  available. Do not invoke the provider once the execution settles.
- Allow actual user steering in a Host-origin Turn while retaining the
  distinction between Host input and user authority. Apply existing approval
  and Origin routing rules. Host input does not inherit an earlier route or
  authorization, and a genuine steering claim grants neither by itself.
- Clarify that retirement after `outcome_unknown` does not prove process exit;
  existing quarantine and process-resource responsibilities remain.
- Accept only flat `exec` authorization facts at capture, on write, and on read.
  Reject legacy authorization facts rather than retaining compatibility or
  migrating data. Legacy completion tolerance and stored Tool Calls are
  unaffected.

This amends decisions 2, 3, 9, 10, 11 and 13 below and the affected validation,
migration and retirement wording. All other G0 decisions remain unchanged.

## Context

[ADR-018](adr-018-unified-async-tool-execution-and-completion-delivery.md) gave every admitted Tool one Provider-neutral asynchronous execution path and closed the original Tool Call with an `accepted + executionId` receipt. Its supervision is per-Turn: a Turn waits for its accepted executions, a yielded `exec` hands the process to `ProcessRegistry` and produces no later Host completion, `task` waits for its Child, and the only cancellation available to the Model is implicit in Root Abort.

That leaves four real gaps for long-running work:

- A useful execution cannot outlive the Turn that started it; when the user starts another Turn, its result no longer reaches the Model automatically.
- The Model has no targeted way to cancel one or several now-unwanted executions, or to read a bounded point-in-time state while steering.
- `exec` exposes three user-facing modes with different timeouts, ownership handoff and completion behavior, plus a separate `process` Tool that only exists because of that handoff. A silent long-running command is cancelled by a five-minute inactivity clock even though it is still working.
- Tools cannot declare that they are able to continue under Host supervision or provide bounded progress content; eligibility is not expressed on the Tool.

The discussion draft bundled a universal `{ input, control }` envelope with
cross-Turn `task` and Child continuation, retained originating-context and
Reviewer state, per-Session capacity, persisted discard state and a separate
approval timeout. G0 rejected that bundle. The later amendment adopted only
the input envelope as a Host projection, leaving Tool author inputs and the
other scope exclusions intact.

A decision is needed on the durable boundary: who owns an execution that
continues after its Turn, how the Model requests Yield and management without
moving scheduling into Tool implementations, how completions reach an idle
Session, and what is deliberately excluded.

## Decision drivers

- One lifecycle owner for each execution from admission to terminal delivery; no second scheduler or Agent loop.
- Keep existing named Tool calls, arguments, Provider pairing and Transcript shapes.
- Express scheduling capability only on Tools that can use it; leave every other Tool unchanged.
- Reuse existing Session facts and FIFO rather than adding persisted states with two sources of truth.
- Preserve the distinction between cancellation requested, confirmed terminal outcome and unknown outcome.
- Keep process-side ownership in `ProcessRegistry`; do not move OS process concerns into the execution framework.
- Prefer a smaller first delivery that can be validated and later extended.

## Options considered

1. **Keep per-Turn supervision and only add a cancel command.** Smallest change, but work still cannot outlive its Turn, `exec` keeps its separate handoff, and completion after Turn end remains unavailable. Rejected: does not solve the observable problem.
2. **Original discussion draft.** Universal `{ input, control }` envelope, cross-Turn `task`, per-Session background capacity, persisted discard state, separate approval timeout and a new Reviewer context model. Solves more scenarios at once, but modifies every Tool consumer, duplicates capacity accounting, creates two completion-state authorities and rewrites Child/Reviewer ownership. Rejected for over-design and coupling.
3. **Session-owned Host supervision with opt-in Yield on registered Tools.** Selected. Every admitted Tool still uses the single framework, but only Tools declaring Yield can surrender their Turn after the initial wait and continue across Turns. Completion is delivered through the existing Session FIFO as a second queued variant; one Host management Tool provides targeted abort and snapshot; `exec` converges onto this lifecycle and `process` is removed. `task`, Child continuation, per-Session capacity, new persisted states and a separate approval timer stay out.

## Decision

The numbered decisions below record G0. Apply the accepted amendment above
where it supersedes them.

1. **Execution ownership moves from the initiating Turn to the owning Session.** The Host supervises every admitted execution on behalf of its Session from admission until settlement and completion handoff. The same execution record, `executionId` and total deadline remain in effect across Turns. Yield ends only the initiating Turn's initial wait; it is not a transfer or restart. Normal Turn completion does not terminate a yielded execution. An explicit Turn Abort requests cancellation only of live executions started by that Turn, including already yielded ones, never those started by earlier Turns. Runner consumes outcomes at existing boundaries and is not a separate owner.
2. **Yield and Snapshot content are capabilities declared on the registered Tool.** Yield means the Host may return control while the execution continues under supervision, including across Turns. Snapshot content means the Tool can supply bounded in-memory point-in-time content through a synchronous callback; it is independent of Yield. A Tool without Yield always waits for a terminal result; the Model cannot opt in at call time. At registry snapshot construction, the Host uses the same declarations to generate the Model-facing schema and description once, without mutating the author's schema or description and without Provider-specific behavior. Model Tool definitions and descriptions for Tools without Yield are unchanged.
3. **Only Yield-capable Tools expose an optional Host-owned top-level `control`.** There is no universal wrapper around business input. `control` carries only `yieldAfterMs`, an integer from 0 through 3,600,000 milliseconds; omission uses the five-minute default and zero requests immediate Yield eligibility. Unknown fields or invalid values in `control` are Host validation errors before business validation or start. Host control and author business input are independent contracts: the author schema describes business data only and neither defines nor validates Host control, including through `additionalProperties`. The Model-facing schema is a Host projection that exposes the Host field under that name; an author declaration of business `control` does not change it. At runtime the Host first validates and removes only raw Model-supplied `control`, before Hooks, business validation, authorization facts, policy and the Tool implementation; those consumers see only the remaining business object. A `control` added or changed later by a Hook is ordinary business input, not Host control, and is never re-extracted. A Tool needing Model-supplied top-level business `control` cannot declare Yield; no registration check rejects its author schema merely for naming that property. Non-Yield Tools have no Host `control` semantics: a property of that name is ordinary business data handled only by the author schema. The persisted Assistant Tool Call retains what the Model emitted for Provider replay. Business/authorization inputs and Reviewer operation facts are built from stripped input, while raw `tool_call_requested`/UI traces and historical Reviewer transcript windows may retain raw arguments; they are untrusted history, never Host control or authority, and no cross-layer historical scrub is promised. Historical flat Tool Calls and all calls to non-Yield Tools remain valid without rewrite.
4. **Yield eligibility is deferred while authorization is pending; no approval crosses a Yield.** The initial wait runs continuously from implementation invocation. An execution waiting for user approval never Yields while that decision or any authorization request is in flight. If the initial wait expires during approval, the Runner keeps waiting within the initiating Turn for the approval outcome. If approval is granted while work is still running and the wait has already elapsed, it becomes Yield-eligible at once; denied or failed approval settles or rejects normally. A Tool requesting a new authorization after Yield receives `approval_unavailable`, so Yield-capable Tools request every needed approval before they can Yield. No separate approval timer is introduced; the existing total deadline bounds the execution's lifetime.
5. **Existing execution capacity is sufficient.** ADR-018's eight Runtime-wide execution slots remain the only execution-capacity limit. No per-Session background capacity, zero-wait reservation or second capacity-rejection path is introduced. Immediate Yield eligibility still requires an ordinary slot and otherwise returns the existing unavailable admission result. An execution holds its slot until actual settlement as today; a terminal result awaiting delivery does not hold a slot, and quarantined work retains its slot until settlement or process exit.
6. **The 60-minute total deadline and existing cancellation grace remain; the inactivity clock is removed.** Reaching the total deadline requests cancellation; it does not prove the Tool stopped and is not reset by Yield, a new Turn or management calls. Remove the framework-wide inactivity timeout and the `reportActivity()` Tool-context contract because silence is not a failure signal and output must not extend a lifetime. Tools, cancellation and quarantine continue to decide whether a request is honored; an execution that does not settle within cancellation grace retains `outcome_unknown` and is quarantined as today.
7. **Completion delivery reuses the Session queue.** The Host persists the terminal fact before delivery. A completion that cannot be delivered in the current Turn is handed to the existing Session scheduler as `QueuedHostMessage`, alongside existing `QueuedUserMessage`. FIFO order and one-active-Turn-per-Session are preserved. Host items are always compatible with the active Model but do not bypass an incompatible user item ahead of them. An active Turn consumes Host items only at its existing Model-call and Tool-wait boundaries, with Host origin distinct from user input. When the Session is idle and the next item is a Host completion, the normal scheduler flow starts a new Turn. Completion content supplied to the main Model and Smart Reviewer is the existing configured head-and-tail projection (default first 10,000 and last 5,000 UTF-16 code units) with an explicit truncation marker; the Transcript keeps full content. Handoff to the scheduler is ordered with Turn completion so no gap can conclude that work ended while a completion still needs another Turn; handoff or scheduling failure is surfaced. The existing Host completion record keeps the original accepting Turn's `turnId`, even when a later ordinary or Host-origin Turn consumes it; receiving Turn identity and placement are separate, resolved from the live record or persisted acceptance without carrying Root context in the queue. Existing `afterToolCall` remains Turn-local: it runs only when the original active Runner observes that outcome under its own Turn, never detached for yielded/deferred/dropped work or executed in a later consuming Turn; no post-Yield Hook backfill is added.
8. **Terminal vocabulary is not collapsed.** Host completion status is `success`, `failed`, `aborted` or `outcome_unknown`, preserving a terminal reason when present. New writes never map `outcome_unknown` to `aborted`. Existing persisted completions that recorded such a terminal as `aborted` remain readable through a read-time tolerance and are not rewritten.
9. **A Host-origin continuation Turn carries no user authority.** A completion consumed by an already-active Turn uses only that receiving Turn's own context. When a completion starts an idle Root Turn, the Session scheduler starts a Host-origin continuation Turn through the same Runner, Session lock and FIFO; it does not introduce another Agent loop or scheduler. The Turn has its own Runtime turn identity and an explicit Host-origin input path: it persists no fabricated user message, does not construct a new `userAuthorization`, and does not re-seed the new Turn from the original user request, claimed steering or old approval route. The original request remains ordinary historical context only, and the Model's current proposal remains model intent, never trusted user input. This Turn has no Channel steering source and claims no queued user steering: strict FIFO keeps user items and any Host items behind them for a later ordinary Turn, so newly arriving user input cannot instruct or authorize an already-active Host-origin Turn. Operations requiring user authorization fail as `approval_unavailable`; Host continuation does not invoke Smart or human approval under old intent and never extends an old approval. Already-approved executions continue under their own lifetime, and work not requiring user authorization may proceed. Because it is still a Root Turn, it may start new Yield-capable executions whose completions start further Host-origin continuations; this intended chain has no implicit round cap. Child origins stay nested as today. No execution retains an authorization object or route pin merely because it may outlive its Turn.
10. **One Host management Tool, `tool_ctl`, provides targeted abort and snapshot.** It is an ordinary registered Host Tool executed through the common framework but does not consume ordinary execution slots and has no separate concurrency limit. Host admission validates its `op`-dependent field combination before framework submission or lookup; a violation is an immediate paired `invalid_input` with no execution ID or per-ID error, using Host-owned validation rather than generic conditional schema support. It is visible under the ordinary deny-only Tool policy and can address executions only in the caller's current Session; the Host supplies that scope. `abort` accepts one or more execution IDs, dispatches cancellation requests independently and concurrently, and returns only IDs whose requests could not be accepted with a reason; already-terminal IDs are accepted as no-ops. Acceptance is not proof of termination. `snapshot` returns Host status (`active`, `waiting_approval`, `success`, `failed`, `aborted`, `outcome_unknown`) and optional bounded content; it is read-only and never consumes the result, cancels, yields or wakes anything. Missing, retired and foreign IDs are indistinguishable unavailable IDs. A fork copies history, not execution ownership.
11. **Snapshots are bounded synchronous memory views.** A Tool may register a per-execution synchronous callback (the latest registration replaces an earlier one) that reads existing in-memory state without I/O or mutation. The Host invokes it on `snapshot` only while the execution is nonterminal; once settled it is never called again. Terminal reads while the record remains addressable expose Host status and only a self-contained bounded copy captured before the admitting generation is released; absent a copy there is no content and no error. Retirement after delivery/claim/drop ends addressability, and Tools without a callback still expose Host status. Model-visible content is limited to 15,000 UTF-16 code units including any Host truncation marker; beyond that the Host retains up to the first 10,000 and last 5,000 units without splitting surrogate pairs and marks truncation. Callback failure is reported as content failure while Host status is still returned. No streaming subscription, automatic progress polling, pagination cursor or caller-supplied size is introduced.
12. **Root Abort drops unclaimed notifications in memory only.** Root Abort signals the active Turn and clears that Session's currently unclaimed queue items, including Host items and queued user messages; it does not deliver or replay a cleared message, so the user must resend it if still desired. Items claimed before Abort are not dropped and items enqueued after Abort follow normal scheduling. Dropping a notification preserves the terminal fact and does not undo side effects. A process-local suppression marker prevents this Runtime's later attempt recovery from reconstructing the dropped notification; it is not persisted. No persisted discard record or new Transcript record type is introduced. Consequently, recovery of a persisted terminal fact during a later Runner attempt after a Host restart may deliver a completion that was queued or dropped in memory before the crash again; no cross-crash exactly-once delivery is claimed. Recovery is per attempt, not an idle background scan, and does not itself start another Turn. All active-Turn Abort paths persist the existing structural `turn_aborted` fact; later Model calls receive it as a trusted Host indication of interruption only, following normal history and Compaction rules. `turn_aborted` is not used to suppress or reconstruct completions.
13. **`exec` converges onto the common lifecycle.** Its business input is only `command`, optional `cwd` and optional `env`; `timeout`, `yieldMs` and `background` are removed without aliases and unknown inputs are rejected before start. `exec` declares Yield and Snapshot content. The execution remains under the common lifecycle until process exit and process exit produces one Host completion; the old 30-second foreground deadline is removed. `ProcessRegistry` remains the sole owner of process termination, bounded in-memory output, Session/Host cleanup and sandbox resources; `exec` snapshot content reads its in-memory output synchronously. The Model-facing `process` Tool and its `processEnabled` registration option are removed; no process list or terminal-log query remains. New `exec` authorization facts contain only the business facts (`command`, `cwd`, `env`); `mode`, `yieldMs` and `timeoutMs` are removed from new facts. Previously persisted authorization requests with the old fields remain readable and are not rewritten. Policy, approval and Smart Reviewer rules are updated explicitly rather than silently changing safety meaning.
14. **`task` and Child Sessions stay Turn-bound.** `task` does not declare Yield. Yield-capable Tools called inside a delegated Child Session execute as ordinary non-yielding calls; no execution started by a Child yields and no Child continuation Turn exists. Generated Model guidance states that Yield/continuation is Root-only and that a delegated Child waits for the terminal result, without any per-agent schema branch. Cross-Turn Child ownership, routing, inherited resources and approval across Turns are deferred to a separate Change.
15. **The Model-call count limit is separate.** Removal of `agents.maxLlmCallsPerTurn` and the internal per-run limit is not decided here. It belongs to an independent companion Change and no rule of this ADR depends on it or requires it to be delivered first.
16. **Execution retains runtime resources, not the old Turn; Session idle includes outstanding work.** An execution holds the resource pin of the Runtime generation that admitted it until the implementation has settled and terminal handling can no longer call that generation's callbacks or resources. Terminal persistence and completion handoff finish before the pin is released; retained terminal content is self-contained, and a queued completion carries no generation pin. Its later consumption by steering or a new Turn uses the current generation normally, without an explicit handoff protocol. Generation retirement and Host shutdown include these live execution holders in their existing cancellation and bounded convergence scope, including terminal persistence and handoff; timeout keeps existing residual, quarantine and `unknown` rules and never claims that uncooperative work was stopped. This is a resource dependency only, not retained authorization, steering or approval route. Independently, a Session is idle only when it has no active Turn, queued item, nonterminal execution or unfinished execution terminal persistence/handoff; deletion is busy while any remains and introduces no separate deleting state. Once idle, existing cleanup applies with no live execution still able to report back.

## Consequences

### Positive

- A long-running Root Tool can outlive its Turn; if it finishes while the Session is idle, a Host-origin continuation Turn lets the Model process the result automatically without polling or a new user message.
- Non-Yield Tools, Provider pairing, Transcript record shapes and existing Sessions are mostly untouched; only Yield-capable Tools expose new scheduling input.
- One owner supervises execution; `ProcessRegistry` keeps OS process responsibilities; Session keeps facts; Runner consumes at boundaries.
- The Model gains targeted abort and bounded progress inspection, whose absence was the main practical gap during steering.
- Ordinary non-Yield calls, raw Provider history, UI/trace records and their historical arguments are not rewritten or scrubbed; only execution and authorization inputs are stripped.
- `exec` has one lifecycle, one completion path and no separate mode-specific timeout or handoff rule.
- Removing the inactivity clock eliminates false failures for silent but working Tools.

### Negative

- Session-owned execution records and completion handoff introduce cross-Turn concurrency that must be ordered carefully with Turn completion, queue claim, generation retirement, Host shutdown and Root Abort. An execution settled or dropped outside its original active observation has no retroactive `afterToolCall`. A yielded execution must keep using only its admitting generation until terminal handling ends; later consumption uses the then-current generation without retaining the old one.
- A Host-origin continuation Turn has no new user authority, so automatic follow-up work requiring human authorization fails `approval_unavailable` until the user starts a Turn and participates; it does not inherit old approval or route.
- No persisted discard state means a crash can produce an extra completion notification for work already finished; callers and tests must not assert cross-crash exactly-once delivery.
- Removing `exec` inputs and the `process` Tool is a breaking Tool-contract change for existing callers and guidance; there is no alias period.
- Without an inactivity timeout, a silent or approval-stalled execution can live until the 60-minute total deadline; approval waits may be longer than today's effective five-minute bound.
- `task` and Child Agents gain none of these capabilities until a later Change.

## Validation

Evidence must distinguish four boundaries: the common Model envelope versus
business and authorization facts; the initiating Turn's wait versus Session
execution ownership; cancellation requests versus confirmed outcomes and
resource release; and Host input versus genuine user steering. Verify FIFO
handoff and recovery without Tool replay, Session-scoped control and snapshot
limits, and the `exec` cutover on ordinary and Sandbox runners. Validate flat
authorization facts separately from legacy completion tolerance. Decision
acceptance alone does not establish passing release validation.

## Migration and rollback

- **ADR-018 amendment.** Accepted at G0 on 2026-12-27, this ADR amends ADR-018 decisions 3 and 8 (Session-owned Host supervision and removal of activity clocks), 12, 16, 18 and 40 (cross-Turn Yield, completion delivery and Turn-owned convergence), 22 (Session-owned live execution rather than exclusive Turn/quarantine membership), 34 and 39 (inactivity removal), 37 (Root Abort and dropped notifications) and 38 (`exec` background/yield handoff). It clarifies decision 1: every Tool still uses one framework path; declared Yield is a Host scheduling capability, not opt-in to a second execution path. ADR-018's Provider pairing, accepted receipt, unified framework, eight execution slots (32–33), total deadline, cancellation grace, quarantine mechanics (20–21), and unknown-outcome rules remain. Decisions 36 and 44 (Model-call reserve and `max_llm_calls` final-batch result) are removed independently by the companion Remove Model-Call Limit Change.
- **Other contracts.** Stable specifications own the lasting contracts; current
  architecture owns verified implementation behavior. Historical decisions
  are not rewritten for wording alone.
- **Compatibility.** There is no alias for removed `exec` inputs or the removed
  `process` Tool. Historical Tool Calls remain replayable and legacy completion
  records retain read-time tolerance. Legacy `exec` authorization facts are not
  accepted on read or migrated. There is no feature flag or dual execution path.
- **Rollback.** Before release, reverting removes the Yield projection, `tool_ctl`, queue variant and Session-owned supervision together; non-Yield Tool behavior is the original path. After new-format records or removed inputs have been released, rollback cannot reinterpret `outcome_unknown` Host completions as `aborted` or restore removed inputs without a separate decision.

## Follow-up

- The independent Model-call count limit Change owns removal of the setting and Runner reserve logic.
- Cross-Turn `task`/Child continuation, Child Yield, per-Session capacity, separate approval timeout and persisted discard state are explicit non-goals here and would each require a new accepted change.

Process authority: [Development Workflow](../governance/development-workflow.md).
