# Tool Yield and Cancellation

> Status: Draft; non-authoritative discussion record only
> Date: 2026-12-22
> Revised: 2026-12-27 (narrowed first delivery; formal documents accepted at G0)
> Accepted documents: [ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md) (Accepted), [Plan](plan.md) (Accepted), [Specification](specification.md) (Accepted)
> Companion (not a prerequisite): [Remove Model-Call Limit](../../active/remove-model-call-limit/plan.md) (Proposed, independent)
> Classification: Architecture Slice
> Owner: Project owner

## 1. Purpose and scope

Give the Agent a consistent way to start concurrent Tools, regain control when
work is still running, and decide whether to wait, continue independently, or
cancel. Work whose result is still useful may continue across a Turn and notify
its owning Agent on completion.

The first delivery defines one common leaf Tool lifecycle, and its only
built-in opt-in is `exec`: Host-supervised execution, Agent-facing guidance,
targeted cancellation, bounded on-demand snapshot, and completion delivery to
the owning Agent. It also converges `exec` onto that lifecycle and removes the
Model-facing `process` Tool. The downloader and search scenarios in section 4
are illustrative future Tools, not first-delivery built-ins.

Cross-Turn `task` and Child Agent continuation, per-Session background capacity,
the universal `{ input, control }` wrapper, new persisted execution states, and
removal of the Model-call count limit are not part of the first delivery. Each
was either withdrawn after review or belongs to a separate Change (section 6).

This is a discussion record, not an accepted contract. Section 5 is carried
into the linked Specification as proposed contract text for owner review; the
linked ADR and Plan remain Proposed and the Specification Draft.
[Development Workflow](../../../governance/development-workflow.md) requires an
accepted Plan Item and ADR/Spec for an Architecture Slice. No code change,
experiment, full-suite validation, or Change closeout is authorized by these
drafts.

## 2. Current facts and conflicts

| Area | Current behavior | Relevance |
| --- | --- | --- |
| Tool framework | Accepted Tool Calls receive an `executionId`; Runner owns a per-Turn Framework and normally waits for all active executions before a batched completion-only Model call. Steering may trigger an earlier serialized call. | A yield decision point for a partial batch changes this behavior, not just a Tool parameter. See [Runner](../../../architecture/runner.md) and [ADR-018](../../../decisions/adr-018-unified-async-tool-execution-and-completion-delivery.md). |
| Cancellation | Framework has per-execution cancellation internally; its current reasons cover Root Abort, shutdown, and framework timeouts. This is not a general Model-facing cancel interface. | Both yielded work and steering need a Model-visible targeted cancel operation. See [execution types](../../../../src/core/tools/execution.ts) and [Framework contracts](../../../../src/core/runner/async-tools/contracts.ts). |
| `exec` | Foreground, positive `yieldMs`, and `background: true` are currently distinct behaviors. Foreground has a default 30-second execution timeout; yielded/background work does not. After handoff, ProcessRegistry owns the process and exit does not create another Host completion. | Unifying the user-facing modes must explicitly address both execution timeout and process completion notification. See [Built-in Tools](../../../architecture/builtin-tools.md#6-exec-modes). |
| Delegated Agent | `task` executes a Child using the same AgentRunner, but currently binds Child lifetime, route and inherited resources to the active Parent Turn and waits for a terminal result. | Cross-Turn Child ownership, routing and authorization remain separate. The first delivery keeps `task` Turn-bound and disables Yield inside Child Sessions (section 3.1). See [Subagent](../../../specifications/subagent.md) and [Runtime](../../../architecture/runtime.md). |
| Events and approval | Child events already reach Root subscribers with source identity; approval is routed through Runtime using the Root's origin and the actual Child call identity. | Approval rules are unchanged and Yield never grants approval. First delivery does not move approval authority to another Turn. See [Channel](../../../specifications/channel.md#approval-protocol). |
| Session scheduling | Runtime's scheduling item is currently `QueuedUserMessage`. | The first delivery also admits Host-originated completions, which must not be treated as user-authored requests. See [queue types](../../../../src/runtime/scheduling/queue-types.ts). |
| Tool cancellation support | A Tool receives an execution signal, but whether it can honor cancellation is implementation-specific. Current `web_fetch` combines the execution signal with its own timeout controller. | A cancellation request cannot be reported as confirmed termination merely because the Host signalled it. See [Built-in Tools](../../../architecture/builtin-tools.md). |
| Model-call limit | The optional `agents.maxLlmCallsPerTurn` setting and an internal override limit calls independently per Turn. The default has no count limit. | Removal is an independent companion Change. It shares no mechanism with this lifecycle and is not designed here. |

[ADR-018](../../../decisions/adr-018-unified-async-tool-execution-and-completion-delivery.md)
and the stable Subagent and Abort contracts remain authoritative until a
replacement or amendment is separately accepted. This Change must not silently
rewrite them as already implemented behavior.

## 3. Discussed direction

The following captures the current discussion, not approval of unresolved
details or exact APIs.

Keep existing named Tool calls and their Tool-specific arguments. Do not add a
generic model-facing `invoke(tool, args)` wrapper, do not require the Model to
poll for results, and do not wrap every Tool Call in a new outer object.

### First-delivery boundary

In scope:

- Yield and Snapshot-content capability declarations on registered Tools, the
  generated Model-facing description and optional top-level `control` for
  Yield-capable Tools only.
- Host-supervised executions that may continue across Turns, with completion
  delivered through the existing Session scheduler.
- One Host-provided management Tool, `tool_ctl`, with `abort` and `snapshot`.
- `exec` business-input convergence and removal of the Model-facing `process`
  Tool.
- Removal of the framework-wide inactivity timeout and the `reportActivity()`
  contract; the 60-minute total execution deadline remains.

Explicitly deferred or withdrawn for this delivery:

- Cross-Turn `task` / Child Agent continuation. `task` does not declare Yield.
  Within a delegated Child Session, Yield-capable Tools execute as ordinary
  non-yielding calls: no execution started by a Child yields, and no Child
  continuation Turn is introduced. Child Tools still share the ordinary
  execution slots and keep today's Turn-bound approval routing.
- Per-Session background capacity, zero-wait reservations and a separate
  capacity-rejection path. Existing Runtime-wide execution slots remain the only
  execution-capacity limit.
- A universal `{ input, control }` envelope, or any `control` object on Tools
  that do not declare Yield.
- New Transcript record types, persisted completion-disposition state, or
  migrations of existing Sessions.
- A separate approval timeout timer, and Yield while an approval or other
  authorization request is still pending.
- Removal of `agents.maxLlmCallsPerTurn` (independent companion Change, not a prerequisite).

### Capability declaration and Model-visible schema

At Tool registration, declare capabilities only where they apply:

- **Yield** means the Host may return control while the execution continues
  under Host supervision, including across Turns. If the initial wait expires
  and the execution may yield, it continues in the background with its existing
  `executionId`.
- **Snapshot content** means the Tool can provide a bounded, point-in-time view
  of its work. This is independent of Yield and is not required to read Host
  execution status.

The Tool author opts in to Yield on the registered `Tool`. Without this
declaration, the call waits for a terminal result; the Model cannot opt in at
call time. At registry snapshot construction, use the same declaration for
runtime eligibility and to project the Model-facing schema and description.
For a Yield-capable Tool the Host appends standard guidance to the Model-facing
`ToolDefinition.description` and adds one optional top-level `control` property
to the Model-facing schema:

```text
exec({ command: "...", control: { yieldAfterMs: 0 } })
exec({ command: "..." })
tool_ctl({ op: "abort", executionIds: [...] })
```

Tools that do not declare Yield keep their existing description and schema
unchanged, unless they declare snapshot content, in which case the description
states what the content represents. The projection is generated once per
registry snapshot without mutating the author's description or business input
schema, without provider-specific behavior, and without a capability lookup
call. The generated Yield guidance tells the Model this is available only in a
Root Turn; in a delegated Child Session the call waits for its terminal result.
That is text guidance, not a different Tool schema for Child Sessions.

`control` is a Host-owned scheduling hint, not business input. Its schema and
validation are Host-side and independent of the author's business schema,
including `additionalProperties` and any business property with that name. It
is valid only as an empty object or with the single integer field
`yieldAfterMs` from 0 through 3,600,000 milliseconds. Omitting `yieldAfterMs`
uses the five-minute default; zero requests immediate background eligibility.
Unknown fields and invalid values in Host `control` are rejected before the
Tool starts. For a non-Yield Tool there is no Host `control` field: a key of
that name is ordinary business input governed by its author schema, so
unknown or extra business fields remain ordinary validation errors.

For a Yield-capable Tool, the Host first handles raw Model `control`
independently, removes it, and passes only the remaining business input to
Hooks, business validation, authorization facts, policy and the Tool
implementation. The author's business schema never validates the Host field.
If a before-Hook adds or changes a `control` key, that is business data
subject to the author schema, not a Host control, and is not extracted again.
A Tool that needs the Model to supply top-level business `control` cannot
declare Yield. The Assistant message persists the Tool Call input exactly as
the Model emitted it so Provider replay is unchanged. Business validation,
authorization and current Reviewer operation facts use only the stripped
input. Raw `tool_call_requested`/UI traces and historical Reviewer transcript
windows may still contain raw arguments; they are untrusted history, never Host
control or authority, and no cross-layer historical scrub is designed.
Historical Tool Calls without `control`, and all calls to non-Yield Tools,
remain valid and are not rewritten.

Retain ADR-018's Provider pairing protocol: after successful admission the
original Tool Call is paired with `accepted` and its `executionId`. The
terminal outcome is delivered later as a Host completion, not as a second
result for that Tool Call. An accepted receipt is not a terminal result and
does not itself mean the execution has yielded. The five-minute initial wait is
a Runner scheduling policy, not a delay before Provider pairing.

### Initial wait, Yield decision and approval

The intended behavior is:

1. The Agent calls the existing named Tool as usual. After admission, the
   original call is paired with `accepted` and an `executionId`. The Host
   consults the Yield capability and applies a five-minute initial wait by
   default; the Model can shorten or extend it through `control.yieldAfterMs`.
   If execution completes, its outcome is delivered as a Host completion. If
   the wait expires and the execution may yield, it continues under Host
   supervision across Turns with the same `executionId`. The wait begins when
   the Tool implementation is invoked and runs continuously, including time
   spent waiting for approval requested by the Tool. Yield does not grant
   approval or bypass authorization, and neither Yield nor a shorter wait
   guarantees that a process has started or a service is ready.
2. An execution does not yield while user approval or any authorization
   request is pending. If the initial wait expires meanwhile, the Runner keeps
   waiting in the initiating Turn for the approval outcome. Once approval is
   granted and work is still running, an already elapsed wait makes it
   Yield-eligible at once; denied or failed approval settles normally. A
   Yield-capable Tool requests all approvals before it can Yield; a later
   authorization request after Yield receives `approval_unavailable`. Approval
   before admission has no execution ID to query. The total execution deadline
   still applies, and no separate approval timer is introduced.
3. An accepted execution is Yield-eligible when its Tool declares Yield, it was
   started by a Root Turn, the initial wait has elapsed, it has not settled or
   begun cancelling, and no authorization request is in flight.
   `control.yieldAfterMs: 0` makes it eligible immediately at invocation absent
   a pending authorization. Admission still requires an ordinary execution
   slot.
4. An explicit positive or zero wait never creates a Session-level capacity
   rejection: if no ordinary execution slot is available, the existing
   immediate unavailable admission result applies. An execution that has
   started keeps its ordinary execution slot through Yield and until actual
   settlement.
5. If the wait expires without Yield eligibility, the Runner continues waiting
   for the Tool's final result under the existing completion boundary and the
   total execution deadline. Non-Yield Tools are unchanged.

Yield does not produce a separate Model-facing notification. An accepted
receipt without a completion means only that the Model has not received the
result; it does not prove that the Tool is still running. The Model can request
a snapshot when it needs the current state, and the Host delivers the terminal
outcome as a completion.

The Provider pairing barrier closes the original calls using accepted receipts
or immediate results for rejected admissions, as in ADR-018. The Runner then
waits for terminal outcomes or eligible Yield decisions; a Tool that cannot
yield continues to hold the normal completion boundary until it settles. A
completed execution is delivered as a Host completion, including when it
finishes during the initial wait. Yield does not add a separate Host message or
a second result to the original Tool Call.

Existing steering can provide an earlier Model-call boundary after Provider
pairing. Accepted execution IDs are visible so the Model can inspect or cancel
them; seeing an ID does not mean an execution has yielded or can outlive its
Turn. Steering does not itself trigger Yield or cancellation. UI output does
not independently trigger a Model call. If steering has already let the Model
see the accepted receipt and produce a response, a subsequent Yield alone does
not trigger another Model call; the Turn may end when otherwise eligible. An
admission error follows the existing Model-call boundary; it does not
independently trigger an earlier Model call while other Tools in the batch
remain active.

### `tool_ctl`

Use one Model-facing management Tool for existing executions. It does not start
Tools. The first version supports only these operations:

```text
tool_ctl({ op: "abort", executionIds })
  -> { notAccepted: [{ executionId, reason }, ...] }

tool_ctl({ op: "snapshot", executionId })
  -> { executionId, status, content?, contentTruncated?, contentError? }
```

The Specification Draft resolves `contentTruncated` as the Host truncation
flag and `contentError` as an optional bounded diagnostic on snapshot-content
failure; see Specification 5.5–5.6.

`tool_ctl` is Host-provided, uses the common Tool framework, and is registered
as an ordinary Host Tool. It is therefore present for Root and Child Agents
under the ordinary deny-only Application Tool policy, unless explicitly denied;
profile Tool filtering is deny-only and has no allowlist that implicitly
removes it. It can address executions only in the caller's current Session;
the Host supplies that scope, never the Model. It does not consume ordinary
execution slots and has no separate concurrency limit. This exception does not
reserve a slot for `task` or its Child Tools; they continue to share the
ordinary slots.

Both operations look up executions only in the current Session. An unavailable
ID is reported without distinguishing missing, retired, or foreign executions.
A fork copies history, not execution ownership. `tool_ctl` is a registry query
surface, not a history surface.

`abort` accepts one or more execution IDs and submits cancellation requests
concurrently and independently; one rejection must not prevent requests for the
remaining IDs. An empty `notAccepted` list means all requests were accepted or
their executions were already terminal. Only IDs whose requests could not be
accepted are returned, with reasons. Acceptance means the Host accepted or
dispatched the cancellation request, not that execution has stopped. Requested,
confirmed terminal, and unknown outcomes remain distinct; an abort request
cannot undo completed side effects. Whether an unaccepted request needs to be
surfaced to the user depends on the user's intent and the consequences of work
continuing; it must be visible to the Agent.

`snapshot` returns Host status even if the Tool provides no content. Nonterminal
statuses are `active` and `waiting_approval`. `active` means no terminal outcome
has been confirmed; it includes startup, execution, and a requested
cancellation, without claiming the implementation is running or has stopped.
`waiting_approval` identifies an accepted execution waiting for user approval.
While a terminal record remains available, its status is `success`, `failed`,
`aborted`, or `outcome_unknown`, matching the common terminal outcomes. A
snapshot is read-only: it does not consume the final result, cancel execution,
or trigger Yield. While nonterminal, Tool-provided content is obtained through
the synchronous in-memory callback described under "Snapshot direction". If
that callback fails, return Host status with `content` omitted and
`contentError` set to a bounded Host diagnostic rather than silently
presenting absent content. Settlement ends provider calls; a terminal read can
return only a self-contained bounded copy captured before the admitting
generation was released, or Host status alone when there is no copy. The
first version exposes no explicit `await`, separate `status`, or `list`.
Accepted receipts follow normal Session history and have no special protection
from compaction. If the Model no longer sees an ID, it relies on completion
notification.

### Host completion delivery

The owning Session is the single lifecycle owner for Tool executions and their
completion delivery, whether they finish during the initial wait, after Yield,
or after the initiating Turn has ended. The Host persists the terminal fact
before delivery. The Runner consumes completions at existing boundaries:
outcomes that settle while it waits are batched into a Host completion message
as today; outcomes that settle after the initiating Turn has ended are handed
to the Session scheduler.

Host completion notifications use
`{ executionId, toolName, status, content, reason? }`. Terminal statuses are
`success`, `failed`, `aborted`, and `outcome_unknown`. Preserve the terminal
reason when present, such as `cancellation_grace_expired` or `host_recovery`,
without inventing a cause. An approval decision has no separate timeout reason;
there is no separate approval timer. New writes never map `outcome_unknown` to `aborted`: sending a cancellation
request does not confirm that execution stopped. Existing persisted Host
completions that recorded an `outcome_unknown` terminal as `aborted` remain
readable through a read-time tolerance in Transcript validation; they are not
rewritten, and no migration is introduced.

Use the existing Session scheduler and queue, adding one distinct variant:
`QueuedHostMessage` for a Host completion, alongside the existing
`QueuedUserMessage` from Channel ingress. Preserve FIFO order and the
one-active-Turn-per-Session rule. A claimed Host completion is an ordered
steering item in the receiving Turn alongside user steering, with its Host
origin preserved. An active ordinary Turn consumes eligible items at its two
existing boundaries: the normal Model-call boundary and the special boundary
while waiting for Tool results. Both use the same claim and dispatch logic and
respect Provider pairing constraints. Host items are always compatible with the
active Model. Because the queue is strictly FIFO, an incompatible user item
ahead of a Host item still blocks later items, as it does today; no priority or
bypass is introduced. Claiming a Host completion early does not cancel the Tool
being waited on and does not interrupt an in-flight Model call.

A Host-origin continuation Turn has no Channel steering source and claims only
Host items. It never claims a queued user item as its steering: strict FIFO
leaves the user item for a later ordinary Turn, and that item at the head also
blocks Host items behind it for the Host-origin Turn. New user input therefore
cannot redirect or authorize an already-active Host-origin Turn. Root Abort can
interrupt that Turn, but also clears the unclaimed queued user message rather
than delivering it; the user must resend it if still desired. A Host-origin
continuation remains a Root Turn and may start new Yield-capable executions,
whose completions can start further continuations. This autonomous chain is
intended and has no implicit round cap; gated operations still fail
`approval_unavailable`.

If the Session is idle and a Host completion is next in the queue, start one
Host-origin continuation Root Turn through the same Runner, Session lock and
FIFO used for other Turns. Do not apply a separate wake policy once a
notification has been enqueued; there is no second Agent loop or scheduler. At
consumption, project Host items as Host completions, not user instructions,
authorization, or a second Provider Tool Result for the original call. Child
Sessions do not use cross-Turn Host completion delivery in the first delivery.

A Host completion is never user authorization. A completion consumed by an
already-active ordinary Turn uses only that receiving Turn's context and does
not alter its `userAuthorization`. An idle continuation Turn has its own
Runtime turn identity and an explicit Host-origin input path: it persists no
fabricated user message, constructs no `userAuthorization`, and is not seeded
from the earlier request, claimed steering, approval route or generation pin.
It uses current model, policy, snapshot and channel state when it starts. The
original user request remains ordinary history only; the Model's rationale and
Tool proposals remain untrusted model output rather than user intent or
authority.

Operations in a Host-origin continuation that require user authorization fail
`approval_unavailable`: Smart or human approval is not invoked under old user
intent and no old route is used. Operations not requiring user authorization
may proceed under current policy, and an execution already approved keeps its
own lifecycle and may continue. User items later queued while that Turn runs
stay for an ordinary Turn; they neither steer nor retroactively authorize the
Host-origin Turn or earlier work. Recovery runs only inside an existing Runner
attempt, such as the next Turn or a Compaction retry, not an idle background
scan. If that triggering attempt is Host-origin it follows this same no-user-
authority contract; recovery fabricates no user message, authorization or
seeded context and starts no separate Turn.

Normal Session work converges when the current Turn has ended and no owned
Tools are running. Before evaluating those two conditions, the Session must
coordinate Tool completion handoff with its scheduler: a completion that
requires another Turn must be handed off and that Turn scheduled or reserved
without a gap in which the Session can falsely conclude that work has ended.
This is an ordering invariant, not a third business completion condition; it
must not represent an already-finished Tool as still running. Handoff or
scheduling failure must be surfaced, not reported as successful convergence.
Explicit Abort and timeout retain their separate cancellation semantics.

Preserve the full terminal and Host completion contents in the existing
Transcript. Apply the existing Tool Result head-and-tail projection rule only
when supplying completion content to the main Model and Smart Reviewer: use the
existing configured limits, defaulting to the first 10,000 and last 5,000 UTF-16
code units, with an explicit truncation marker. Preserve the execution identity,
Tool name, terminal status and any terminal reason. Both consumers use the same
projected completion content and truncation indication. A truncated result is
incomplete evidence; neither consumer may assume the omitted content was
inspected. Do not truncate the actual Tool operation, user request or user
steering to make a review fit. The existing rule applies only when both
configured limits are nonzero; do not introduce a separate setting for
completion projection.

When a completion is consumed by a different ordinary or Host-origin Turn, the
existing Host completion record still uses the original accepting Turn's
`turnId`; the receiving Turn and its placement fields remain separate. The
original ID is available from the live record or persisted accepted fact, so
no Root authorization or steering context needs to travel in the queue.

When a Turn ends while Session-owned executions remain live, Root presentation
exposes that fact and their count. The count is all Session-owned executions
currently nonterminal (`active` or `waiting_approval`) at projection time. A
terminal execution awaiting delivery or handoff is not counted as running. It
is a live presentation value, not persisted history, a Model notification, or
a resume hint. Section 5 records the proposed scope for owner review.

### Root Abort, `turn_aborted`, and later Turns

Root Abort signals the active Turn and clears the Session's currently unclaimed
queue items, including Host items. It requests cancellation of live executions
initiated by that Turn, including already yielded ones, not those started by
earlier Turns. The request does not prove that a Tool stopped or that its side
effects were undone. Existing persisted execution outcomes and Host completions
follow the current Session history rules; clearing the queue does not erase
persisted facts.

Within the running Runtime, queue claim, enqueue and Abort's queue removal have
one synchronous ordering. A completion claimed before Abort is not an unclaimed
queue drop; one enqueued after Abort follows normal scheduling. A Host
completion removed from the unclaimed queue by Abort is not automatically
delivered, requeued, or replayed by the same Runtime. Its terminal fact remains
history, and dropping its notification does not change its outcome. A
process-local suppression marker by terminal execution identity makes later
attempt recovery in this Runtime skip it; this is memory-only and not a
persisted record.

The unclaimed queue is memory-only and no separate persisted discard record is
introduced in this delivery. Recovery from a persisted terminal fact after a
Host restart may reconstruct and deliver a completion that was queued or
dropped in memory before the restart. This means a notification discarded or
in flight before a crash may be delivered again after restart, once per
recovery from its terminal fact; repeated crashes could repeat that delivery.
This is accepted because no cross-crash exactly-once delivery is claimed. Abort
remains synchronous and non-throwing, and persist failures are surfaced through
normal error reporting rather than changing the Abort return type.

Abort does not put the Session into a paused state. User messages and Host
completions enqueued afterward follow normal Session scheduling, so a later
completion, including one resulting from cancellation, may start another Turn.
Abort itself does not request an additional Model call. A yielded execution
started by an earlier Turn is unaffected by a Root Abort of a later Turn; if it
completes afterward, its completion is enqueued after Abort and follows normal
scheduling.

All active-Turn Abort paths persist the existing structural `turn_aborted`
fact, including paths that currently omit it. Subsequent Model calls receive a
trusted Host indication that an earlier Turn was aborted by projecting the
persisted `turn_aborted` fact into history for the next Model call and following
normal history and Compaction rules thereafter. It reports the interruption
only: it does not infer a cause, claim Tool termination, or serve as user
authorization. `turn_aborted` is not used to reconstruct or suppress completion
notifications.

### Execution lifetime, deadline, capacity and recovery

The Host supervises each execution from admission on behalf of its owning
Session. The Runner consumes the outcome at the appropriate boundary; it is not
a separate completion owner. Yield ends the initiating Turn's initial wait; it
does not transfer or restart execution. The same record, `executionId`, and
total deadline remain in effect. Normal Turn completion does not terminate a
yielded execution. An explicit Turn Abort requests cancellation of all live
executions started by that Turn, even those already yielded; it does not cancel
executions started by earlier Turns.

The execution also keeps the Runtime generation that admitted it alive while
its implementation or terminal handling can still use that generation's Tool
resources or callbacks. Yield and the initiating Turn's return do not release
that dependency. Once execution and terminal handling no longer call the old
generation, including any self-contained snapshot copy, the completion can sit
in the queue or start later work without its pin. Steering and new Turns simply
use the current generation when they run. Existing generation retirement and
Host shutdown must therefore request cancellation of and wait for these live
execution holders, within their existing bounds, before stopping resources or
closing Session state. The execution retains no user authority with this
resource pin, and timeout keeps existing residual or `outcome_unknown` handling.

Existing `afterToolCall` observers stay with their original Turn. They run only
if its Runner is still active and observes that terminal outcome normally. A
later consuming Turn or steering never inherits them, and there is no detached
invocation or backfill when a yielded, deferred or dropped outcome settles
outside that observation point. Ordinary Turn-local observer behavior and
failure isolation are unchanged.

Likewise, Session idleness covers all still-outstanding work: active Turn,
queued items, nonterminal executions and terminal handoff not yet finished.
Deleting while any remains follows existing busy behavior; it does not need to
race cleanup against a completion that is still about to be written or
enqueued. After idle, existing cleanup remains sufficient and no new deleting
state is added.

Existing ADR-018 Runtime-wide execution slots (eight, non-configurable) remain
the only execution-capacity limit. Yield and immediate Yield eligibility
introduce no per-Session limit, reservation, or capacity-rejection path. An
execution occupies its slot from admission until actual settlement as today;
a finished execution awaiting persistence or delivery does not hold an
execution slot, while non-cooperative quarantined execution retains its slot
until actual settlement or process exit. Release any reservation only through
the existing unavailable-admission path when admission fails.

Keep the Host's 60-minute total execution deadline. Reaching it requests
cancellation; it does not prove that the Tool has stopped. Yield, a new Turn,
and management operations do not reset that deadline. Remove the framework-wide
inactivity timeout and its `reportActivity()` contract, including the Tool
context field and Tool callbacks that only existed to feed it. Silence is not a
failure signal, and presentation output does not extend an execution's
deadline. The existing cancellation grace and quarantine behavior remain.
No separate approval timeout is introduced in this delivery; approval waits are
bounded by the total deadline and do not Yield while a decision is pending. A
Tool requests its approvals before it can Yield; once approval is granted while
work continues, an already elapsed wait makes it eligible immediately.

Runner restores persisted asynchronous Tool state at each attempt. Before
applying recovery logic, consult the Session-owned live execution entry and
handoff state. Do not synthesize `outcome_unknown` or bypass the completion
queue for an execution still supervised by this Runtime, including when
recovery runs on a Compaction retry or later attempt of the same Turn, and
including an execution whose terminal persistence or handoff is in progress.
Retain its entry as needed until handoff transfers or releases ownership. An
execution that has actually settled is not counted as running merely because
its terminal fact is being persisted or handed off; coordinate that handoff
with normal Session convergence as specified above.

When recovery is actually needed and no corresponding supervised execution
remains, an accepted execution without a terminal fact follows the existing
`outcome_unknown` recovery behavior; this does not assert that external side
effects stopped. A terminal fact without a delivered Host completion is
recovered as today, subject to the possible extra post-crash delivery described
under Root Abort. Recovery is triggered only by this Runner attempt, including
the next Turn after restart or a Compaction retry; there is no startup scan
that starts work in an idle Session. The triggering attempt keeps its origin:
an ordinary Turn retains its authority and a Host-origin attempt remains
without user authority. Recovery never fabricates a user message or
authorization and starts no separate Turn. Persistence failures must be
surfaced explicitly.

### `exec` migration

`exec` keeps only `command`, optional `cwd`, and optional `env` as business
inputs. Remove `timeout`, `yieldMs`, and `background` without aliases. Reject
any unknown business input through normal validation before starting a command;
do not silently ignore old or other unrecognized fields. Scheduling controls
belong to the optional top-level `control` that only Yield-capable Tools expose.
`exec` declares Yield and Snapshot content.

The execution remains under the common lifecycle until the process exits. The
common total deadline requests cancellation; the old `exec`-specific 30-second
foreground deadline is not retained. A yielded `exec` keeps its execution ID,
slot, and deadline, and process exit now produces exactly one Host completion
like any other execution. Remove the Model-facing `process` Tool. `tool_ctl`
provides snapshot and abort instead, with no process list or terminal-log query.

`ProcessRegistry` remains the single owner of process-side concerns:
termination, the bounded in-memory output buffer, Session/Host cleanup, and
sandbox resource management are preserved rather than moved into the execution
framework. Its existing active-process bound continues to govern managed
process records as an existing process-management limit, distinct from
execution slots. `exec`'s snapshot content callback synchronously reads recent
stdout/stderr already held in that memory buffer; Host snapshot truncation
applies to the Model-visible result. Tool registration, system guidance, and
Subagent profile information must stop advertising the removed inputs and Tool
without introducing compatibility aliases.

New `exec` authorization facts contain only the business facts (`action`,
`command`, `cwd`, `env`); they do not carry the removed `mode`, `yieldMs`, or
`timeoutMs` fields, and Host scheduling `control` is never an authorization
fact. Policy, approval and Smart Approval checks use that flat operation shape
consistently and do not treat Host completion or Host control as user
authorization; the exact shape and legacy read tolerance are specified in
Specification 5.7. Previously persisted `exec` authorization records that
include the old fields remain readable history and are not rewritten.

### Snapshot direction

- `content` is optional and not constrained to a progress schema. For example,
  it may contain recent stdout/stderr for `exec`, transfer progress for a
  downloader, or explicitly produced partial output for `task` in a later Change.
  Each Tool defines the meaning and presentation of its own snapshot content.
- The Host limits each snapshot's Model-visible content to 15,000 UTF-16 code
  units before enclosing-message encoding. For content beyond that limit, it
  retains up to the first 10,000 and last 5,000 code units without splitting
  surrogate pairs, and explicitly marks Host truncation with
  `contentTruncated: true`; the exact bound and marker rule are specified in
  Specification 5.6. Truncated structured text need not remain a complete
  document; the absence of Host truncation does not imply the Tool returned all
  of its underlying data. Providing content is independent of Yield and does
  not imply streaming or automatic context updates.
- A Tool may register a per-execution snapshot callback with the Host. On
  request, the Host invokes it synchronously to read existing in-memory state;
  Tools without a callback still expose Host status. The callback must not
  perform I/O or mutate execution state. It is callable only while the
  execution is nonterminal and is never invoked after settlement. The terminal
  record can remain addressable until delivery/claim/drop, but a snapshot of it
  returns only Host status plus any self-contained bounded copy captured
  before the admitting generation was released; it never calls the old Tool
  provider again. Once the record retires, its ID is unavailable.
- A same-process callback that blocks the event loop cannot be forcibly
  interrupted by a Host timeout. The synchronous, memory-only contract and
  bounded output do not guarantee that an implementation obeys it.
- No caller-supplied size or cursor parameter is proposed initially; a generic
  pagination contract should wait until multiple snapshot-capable Tools need
  one.
- Snapshots are requested when useful. No Model-facing token-stream
  subscription or automatic progress polling is proposed.
- Completion notification and a snapshot are separate: a snapshot neither
  wakes an idle Agent nor implies the work is finished.

### Model-call limit removal

Removal of `agents.maxLlmCallsPerTurn` and the internal per-run Model-call limit
is tracked as an independent companion Change. It is intentionally not designed
or validated here, and no lifecycle rule in this draft depends on it. That
Change, not this one, owns the setting removal, Runner reservation logic,
Child outcome, configuration validation, and related active contracts.

## 4. Representative behavior

Only `exec` is a first-delivery Yield-capable built-in. The downloader and
search scenarios below illustrate how the proposed contract could serve other
leaf Tools if separately adopted later; they are not added or validated here.

### Download whose outcome remains useful

Call the download Tool normally. Because it declares Yield, the Host waits for
the initial interval after pairing the call with an accepted execution ID. If
the download completes, the Host delivers its actual outcome as a completion.
Otherwise, after the interval it yields, allowing the Agent to continue other
work and end the Turn while the download remains supervised. On completion, the
owning Session delivers the Host completion; if the initiating Turn ended
idle, the scheduler starts a new Turn for it. Successful process creation alone
is not proof of a completed download.

### Concurrent searches used in this Turn

Call the search Tools for A, B and C through their normal interfaces. At a
yield decision point, A has a result while Yield-capable B and C are still
running. If the user's request permits a partial answer and the Agent judges
the result sufficient, it requests cancellation of B and C through `tool_ctl`,
reports A, and identifies missing coverage. If completeness is required, it
must not present the partial result as complete. If one search fails (for
example, Baidu is unavailable), the others continue independently. If the
remaining results are needed after Yield, the Agent continues when notified of
completion.

If A completes and B yields while non-Yield-capable C is still running, the
normal next Model call waits for C. Once C finishes, the Host can deliver
available completions for A and C. If B has also completed, its Host
completion is delivered rather than reporting it as still running. Steering
may provide an earlier permitted Model-call boundary.

### User changes direction through steering

While work is running, the user says it is taking too long and asks to change
approach. At the existing steering boundary, the Agent sees the instruction
and can request cancellation of the now-unneeded executions by identity, or
read a bounded snapshot to answer a progress question. This is different from
a user-issued Root Turn Abort: the new request may need the Agent to continue
in the same Turn.

### Long-lived service

The Agent may start a service with `exec` and `control: { yieldAfterMs: 0 }`
and return without waiting for the service process to exit. It should verify
readiness when the user needs a ready service; a process ID alone does not
establish readiness. The `exec` execution remains under the common lifecycle
until process exit, and its 60-minute total deadline requests cancellation even
after Yield. If the User later aborts the Turn that started it, cancellation is
requested; if the service keeps running or is started again, behavior is
reported as `outcome_unknown` or a new execution rather than claimed stopped.

In the first delivery a Child does not Yield. If a Child starts a service, its
`exec` holds the Child Turn and the Parent's `task` waits within that Turn until
the command exits, cancellation settles it, or the deadline requests
cancellation. Cross-Turn Child services are deferred with the rest of Child
continuation.

### Abort while a yielded execution is still running

Turn 1 starts a Yield-capable execution and ends; the execution keeps running
under Host supervision. The user starts Turn 2 and later presses Abort. Root
Abort cancels only live executions started by Turn 2; the Turn 1 execution
continues. If it completes afterward, its Host completion is enqueued after
Abort and may start another Turn. To stop the earlier execution, the Agent
issues `tool_ctl abort` with its ID, which is a request and may end in
`aborted`, `outcome_unknown`, or a retained `success`/`failed` fact.

## 5. Carried into formal owner review

The following questions were carried from this discussion into the
[Specification](specification.md), which now contains the proposed resolution
for each. They remain proposals, not implemented facts or approved decisions;
only owner acceptance gives them authority.

1. **Capability contract.** Proposed registration fields are
   `Tool.capabilities?: { yield?: boolean; snapshot?: { represents: string } }`
   and `ToolExecutionContext.registerSnapshot(provider)`. The registry emits
   generated schema/description per snapshot without mutating authors.
   Proposed first opt-in is `exec` only; `task`, Child executions and other
   built-ins including `web_fetch` stay ordinary this delivery.
2. **Management input validation.** Proposed portable schema, cross-field
   checks, batch limit, idempotent accepted abort and `unavailable` /
   `internal_error` reasons are specified in section 5.5 of the Specification.
3. **Yield eligibility and approval.** Proposed rule: no Yield while any
   authorization request is in flight; once approval is granted and work still
   runs, an already elapsed wait makes it eligible immediately. Post-Yield
   authorization receives `approval_unavailable`. The 60-minute total deadline
   remains the only bound; there is no separate approval timer or cross-Turn
   approval.
4. **Cancellation and cooperation.** Proposed termination remains per Tool and
   signal-cooperative; grace expiry records `outcome_unknown` and quarantines.
   Exec process-tree termination keeps existing ProcessRegistry paths.
5. **Completion handoff and recovery.** Proposed single synchronous
   claim/enqueue/drop decisions, FIFO behavior, release ordering, dropped-
   notification non-replay in the same Runtime and accepted post-restart
   duplicate are specified. A completion that starts an idle Turn uses an
   explicit Host-origin continuation with no fabricated user message, no new
   `userAuthorization` and no seeded request, steering or route. That Turn
   claims only Host items; queued user steering stays for an ordinary Turn.
   Work that requires user authorization fails `approval_unavailable`.
   Original user intent is history only, and model rationale remains untrusted
   context, not authority. Recovery is per Runner attempt and starts no
   separate Turn.
6. **Snapshots and output bounds.** Proposed callback, error fields, UTF-16
   truncation marker/boundary and `waiting_approval` derived from Host approval
   tracking are final in the Specification Draft pending owner decision.
7. **`exec` migration.** Proposed input is only `command`/`cwd`/`env`; new
   authorization facts are flat with legacy read tolerance; `processEnabled`
   and the `process` Tool are removed; snapshot reads existing registry memory.
   Process capacity errors stay Tool failures separate from execution-slot
   admission.
8. **Background count presentation.** Proposed count at Turn end is all live
   nonterminal Session-owned executions of that Session (the Registry view),
   emitted only as Root presentation; it is not persisted or sent to Model.
9. **Authority updates.** ADR-040 lists the precise ADR-018 decisions amended
   and the Plan lists owning stable documents to update after approved
   delivery. ADR-041 owns decisions 36 and 44 independently. Historical
   documents are not rewritten only for wording.
## 6. Boundaries and non-goals

- Reuse the current Runner for Root and Child Agent execution; this proposal
  does not create another Agent loop or require a new OS process per Agent.
- Runtime/Host supervises work and routes interactions; Providers do not own
  execution state. Yield does not require an execution ownership handoff.
- No cross-Turn `task` or Child Agent continuation, no Child continuation
  Turns, and no Yield inside Child Sessions in this delivery; that work needs
  its own accepted ownership, routing, cancellation and authorization design.
- No per-Session background capacity, no zero-wait reservation, and no second
  execution-capacity accounting.
- No persisted completion-disposition state and no cross-crash exactly-once
  delivery guarantee; unclaimed queues remain in memory.
- No new approval authority or approval timeout; approval stays within its
  existing path and never becomes a Yield decision.
- No Model-call count limit removal here; it is an independent companion Change, not a prerequisite.
- No `{ input, control }` envelope for non-Yield Tools and no new compatibility
  aliases for removed `exec` inputs or the removed `process` Tool.
- No generic streaming subscription, interactive stdin, peer Agent messaging,
  team system, remote job system, or durable restart/resume guarantee is
  included by default.
- No assumption that elapsed wait, timeout, cancellation request, completion,
  and external side-effect rollback are equivalent.
- Do not update historical documents merely for wording consistency. On
  approved delivery, update only active authoritative contracts, Current
  Architecture and navigation as required; legacy cleanup is a separate pass.

## 7. Next steps

1. Owner accepted [ADR-040](../../../decisions/adr-040-tool-yield-and-cancellation.md), [Plan](plan.md) and [Specification](specification.md) at G0 on 2026-12-27. Separately, [ADR-041](../../../decisions/adr-041-remove-model-call-count-limit.md) and the independent Remove Model-Call Limit Plan/Specification remain Proposed.
2. G0 acceptance makes no implementation or validation claim and authorizes no code until the owner releases a Plan slice at G1; no slice is released yet.
3. After a slice is released, implement and validate by the Plan with focused evidence; mark the Change validated, complete or archived only with separate owner approval and evidence.

Process authority: [Development Workflow](../../../governance/development-workflow.md).