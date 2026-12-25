# Tool Yield and Cancellation

> Status: Draft; discussion only, not approved for implementation
> Date: 2026-12-22
> Classification: Architecture Slice
> Owner: Project owner

## 1. Purpose and scope

Give the Agent a consistent way to start concurrent Tools, regain control when
work is still running, and decide whether to wait, continue independently, or
cancel. Work whose result is still useful may continue across a Turn and notify
its owning Agent on completion.

This Change covers the Tool execution lifecycle, Agent-facing guidance and
targeted cancellation. Host execution status can be read on demand, with
bounded content from Tools that provide it. Raw Child activity remains
user-facing presentation. Yield does not imply snapshot content. This Change
also removes the Model-call count limit from new executions and its settings
and internal entry points.

This is a design draft, not an accepted contract. In particular, the execution
and ownership choices in section 5 must be resolved before delivery.
[Development Workflow](../../../governance/development-workflow.md) requires an
accepted Plan Item and ADR/Spec for an Architecture Slice. No code change,
experiment, full-suite validation, or Change closeout is authorized by this
draft.

## 2. Current facts and conflicts

| Area | Current behavior | Relevance |
| --- | --- | --- |
| Tool framework | Accepted Tool Calls receive an `executionId`; Runner owns a per-Turn Framework and normally waits for all active executions before a batched completion-only Model call. Steering may trigger an earlier serialized call. | A yield decision point for a partial batch changes this behavior, not just a Tool parameter. See [Runner](../../../architecture/runner.md) and [ADR-018](../../../decisions/adr-018-unified-async-tool-execution-and-completion-delivery.md). |
| Cancellation | Framework has per-execution cancellation internally; its current reasons cover Root Abort, shutdown, and framework timeouts. This is not a general Model-facing cancel interface. | Both yielded work and steering need a Model-visible targeted cancel operation. See [execution types](../../../../src/core/tools/execution.ts) and [Framework contracts](../../../../src/core/runner/async-tools/contracts.ts). |
| `exec` | Foreground, positive `yieldMs`, and `background: true` are currently distinct behaviors. Foreground has a default 30-second execution timeout; yielded/background work does not. After handoff, ProcessRegistry owns the process and exit does not create another Host completion. | Unifying the user-facing modes must explicitly address both execution timeout and process completion notification. See [Built-in Tools](../../../architecture/builtin-tools.md#6-exec-modes). |
| Delegated Agent | `task` executes a Child using the same AgentRunner, but currently binds Child lifetime, route and inherited resources to the active Parent Turn and waits for a terminal result. | A Child continuing after Parent Turn completion needs new ownership, routing, cancellation and authorization semantics. See [Subagent](../../../specifications/subagent.md) and [Runtime](../../../architecture/runtime.md). |
| Events and approval | Child events already reach Root subscribers with source identity; approval is routed through Runtime using the Root's origin and the actual Child call identity. | Yield must retain correlation and user authority without forwarding every event into Parent Model context. See [Channel](../../../specifications/channel.md#approval-protocol). |
| Session scheduling | Runtime's scheduling item is currently `QueuedUserMessage`. | The proposed queue also admits Host-originated work, which must not be treated as a user-authored request. See [queue types](../../../../src/runtime/scheduling/queue-types.ts). |
| Tool cancellation support | A Tool receives an execution signal, but whether it can honor cancellation is implementation-specific. Current `web_fetch` combines the execution signal with its own timeout controller. | A cancellation request cannot be reported as confirmed termination merely because the Host signalled it. See [Built-in Tools](../../../architecture/builtin-tools.md). |
| Model-call limit | The optional `agents.maxLlmCallsPerTurn` setting and an internal override limit calls independently per Turn. The default has no count limit. | Removing the limit also affects Runner reservation, recovery, Child outcomes, settings and their active contracts. |

[ADR-018](../../../decisions/adr-018-unified-async-tool-execution-and-completion-delivery.md)
and the stable Subagent and Abort contracts remain authoritative until a
replacement or amendment is separately accepted. This Change must not silently
rewrite them as already implemented behavior.

## 3. Discussed direction

The following captures the current discussion, not approval of unresolved
details or exact APIs.

Keep existing named Tool calls and their Tool-specific arguments except for
explicitly agreed migrations. Do not add a generic model-facing
`invoke(tool, args)` wrapper or require the Model to poll for results.

Every Model-visible Tool Call uses an outer object with required `input` and
optional `control`. The Host interprets `control` and passes only the
business `input` to the Tool implementation. This also applies to `tool_ctl`;
the common shape does not imply that every Tool supports Yield or every
control. For example:

```text
exec({ input: { command: "..." }, control: { yieldAfterMs: 0 } })
tool_ctl({ input: { op: "abort", executionIds: [...] } })
```

The Model-facing schema is a Host-generated projection; Tool authors continue
to define their business input schema. `control.yieldAfterMs` is an integer
from 0 through 3,600,000 milliseconds. For a Yield-capable Tool, omitting it
uses the five-minute default; zero requests immediate background admission.
The total execution deadline remains independent and may expire before Yield.
An empty `control` is valid. Unknown control fields, invalid values, and
`yieldAfterMs` on a Tool without Yield are ordinary parameter validation
errors; reject them before starting the Tool rather than silently ignoring
them. Provider pairing and replay, Hooks, authorization, audit and Channel
presentation must account for the outer shape without accidentally treating
Host controls as business input.

Retain ADR-018's Provider pairing protocol: after successful admission the
original Tool Call is paired with `accepted` and its `executionId`. The
terminal outcome is delivered later as a Host completion, not as a second
result for that Tool Call. An accepted receipt is not a terminal result and
does not itself mean the execution has yielded. The five-minute initial wait
is a Runner scheduling policy, not a delay before Provider pairing. The
cross-Turn proposal still requires an accepted amendment to ADR-018's Turn
settlement and related rules.

At Tool registration, declare capabilities only where they apply:

- **Yield** means the Host may return control while the execution continues
  under Host supervision, including across Turns. If the initial wait expires
  and a background slot is available, the execution may continue in the
  background with its existing `executionId`.
- **Snapshot content** means the Tool can provide a bounded, point-in-time
  view of its work. This is independent of Yield and not required to read
  Host execution status.

The Tool author opts in to Yield on the registered `Tool`. Without this
declaration, the call waits for a terminal result; the Model cannot opt in at
call time. At registry snapshot construction, use the same declaration for
runtime eligibility and to append standard guidance to the Model-facing
`ToolDefinition.description`. Generate it once per registry snapshot without
mutating the author's description or business input schema, or adding
Provider-specific behavior. The Host generates the Model-facing outer schema
separately. The guidance explains the accepted receipt, cross-Turn execution,
completion notification, and how to use
`tool_ctl`. Tools without Yield keep their existing descriptions
unless they declare snapshot content. When declared, describe what the
content represents. No capability lookup call is proposed.

The execution identifier names one invocation, not a Tool, Tool Call, process
ID, or Child Session. It reuses the current Framework's `executionId` concept.
The same execution may be observed in later Turns while it is running or its
outcome is still awaiting delivery.

Yield does not produce a separate Model-facing notification. An accepted
receipt without a completion means only that the Model has not received the
result; it does not prove that the Tool is still running. The Model can
request a snapshot when it needs the current state, and the Host delivers the
terminal outcome as a completion.

Use one Model-facing management Tool for existing executions. It does not
start Tools. The first version supports only these operations:

```text
tool_ctl({ input: { op: "abort", executionIds } })
  -> { notAccepted: [{ executionId, reason }, ...] }

tool_ctl({ input: { op: "snapshot", executionId } })
  -> { executionId, status, content?, contentTruncated?, contentError? }
```

`contentTruncated` and `contentError` are provisional field names for Host
truncation and a snapshot-content failure, respectively.

The Host-provided `tool_ctl` uses the common Tool framework but does not
consume the ordinary Runtime-wide execution slots and has no separate
concurrency limit. This exception does not reserve a slot for `task` or its
Child Tools; they continue to share the ordinary slots.

Host completion notifications use
`{ executionId, toolName, status, content, reason? }`. Terminal
statuses are `success`, `failed`, `aborted`, and `outcome_unknown`. Preserve
the terminal reason when present, such as `approval_timeout`. Do not map
`outcome_unknown` to `aborted`: sending a cancellation request does not
confirm that execution stopped.

Both operations look up executions only in the current Session. An
unavailable ID is reported without distinguishing missing, retired, or
foreign executions. A fork copies history, not execution ownership.

Undelivered completion is routed to the owning Agent under the rules below,
so the model need not poll `status`. `abort` accepts one or more execution IDs
and submits cancellation requests concurrently and independently; one rejection must
not prevent requests for the remaining IDs. An empty `notAccepted` list means
all requests were accepted or their executions were already terminal. Only
IDs whose requests could not be accepted need to be returned, with reasons.
Acceptance means the Host accepted/dispatched the cancellation request, not
that execution has stopped. The Host provides common ownership, correlation
and terminal-state handling, while the Tool contract determines the
cancellation action and whether it is supported. Requested, confirmed
terminal, and unknown outcomes must remain distinct; an abort request cannot
undo completed side effects. Whether an unaccepted request needs to be surfaced
to the user depends on the user's intent and the consequences of work
continuing; it must be visible to the Agent.

`snapshot` returns Host status even if the Tool provides no content. Its
nonterminal statuses are `active` and `waiting_approval`. `active` means no
terminal outcome has been confirmed; it includes startup, execution, and a
requested cancellation, without claiming that the implementation is running
or has stopped. `waiting_approval` identifies an accepted execution waiting
for user approval. Approval before admission has no execution ID to query.
While a terminal record remains available, its status is `success`, `failed`,
`aborted`, or `outcome_unknown`, matching the common terminal outcomes.
It is a read-only view and does not consume the final result, cancel execution,
or trigger Yield. Tool-provided content is obtained through the synchronous
in-memory callback described below. If the callback fails, return the Host
status and explicitly report the content failure rather than silently
presenting it as absent content. The exact error shape remains open. The first
version exposes no explicit `await`, separate
`status`, or `list`. Accepted receipts follow normal Session history and
have no special protection from compaction. If the Model no longer sees an ID,
it relies on completion notification.

The intended behavior is:

1. The Agent calls the existing named Tool as usual. After admission, the
   original call is paired with `accepted` and an `executionId`. The Host
   consults the Yield capability and applies a five-minute initial wait by
   default; the Model can override that wait through `control`. If execution
   completes, its outcome is delivered as a Host completion. If the wait
   expires and a background slot is available, the execution may continue
   across Turns. The wait begins when the Tool implementation is invoked and
   runs continuously, including time spent waiting for approval requested by
   the Tool. Yield does not grant approval or bypass authorization. A Tool
   waiting for approval remains accurately identifiable as such after Yield.
   A zero wait requests immediate background admission, subject to the capacity
   rule below. Neither Yield nor a shorter wait guarantees that a process has
   started or a service is ready.
2. The Agent calls `abort` when work should stop. The
   Host handles each ID independently and returns only requests it could not
   accept. An accepted request is not proof that the execution stopped.
3. The Agent calls `snapshot` when it needs current status or partial
   content, for example to answer a progress question during steering.
4. On completion, the Host persists the terminal outcome and delivers a Host
   completion to the owning Agent, including through the Session queue when
   needed. Delivery, discard, retirement and recovery must be reconciled as
   described in section 5.
5. Agent guidance explains accepted execution IDs, how to continue other
   work without waiting after Yield, and when to inspect or abort after user
   steering. Starting a process is not proof that its service is ready.
   Prompt guidance is not an authorization or cancellation-enforcement
   boundary.
6. A Root Agent remains the user-facing entry point. Child Agents use the
   shared Agent loop with separate identity and context. Host/Runtime routes
   Child presentation and approval without sending intermediate Child events
   to the Root Model.

### Initial wait and Model-call boundaries

The Provider pairing barrier closes the original calls using accepted receipts
or immediate results for rejected admissions, as in ADR-018. The Runner then
waits for terminal outcomes or eligible Yield decisions; a Tool that cannot
yield continues to hold the normal completion boundary until it settles. A
completed execution is delivered as a Host completion, including when it
finishes during the initial wait. Yield does not add a separate Host message
or a second result to the original Tool Call.

Existing steering can provide an earlier Model-call boundary after Provider
pairing. Accepted execution IDs are visible so the Model can inspect or cancel
them; seeing an ID does not mean an execution has yielded or can outlive its
Turn. Steering does not itself trigger Yield or cancellation. UI output does
not independently trigger a Model call. If steering has already let the Model
see the accepted receipt and produce a response, a subsequent Yield alone does
not trigger another Model call; the Turn may end when otherwise eligible.
An admission error, including a zero-wait capacity rejection, follows the
existing Model-call boundary; it does not independently trigger an earlier
Model call while other Tools in the batch remain active.

### Background completion delivery

The owning Session is the single lifecycle owner for Tool executions and their
completion delivery, whether they finish before or after Yield. The Host
persists the terminal outcome before delivery; a Turn's Runner consumes
completions at the appropriate boundary. A completion not delivered in the
current Turn must be made available through the Session scheduler. Snapshots
do not change completion delivery.

Normal Session work converges when the current Turn has ended and no owned
Tools are running. Before evaluating those two conditions, the Session must
coordinate Tool completion handoff with its scheduler: a completion that
requires another Turn must be handed off and that Turn scheduled or reserved
without a gap in which the Session can falsely conclude that work has ended.
This is an ordering invariant, not a third business completion condition; it
must not represent an already-finished Tool as still running. Handoff or
scheduling failure must be surfaced, not reported as successful convergence.
Explicit Abort and timeout retain their separate cancellation semantics.

Use the existing Session scheduler and queue, with two distinct
`QueuedMessage` variants: `QueuedUserMessage` from Channel ingress and
`QueuedHostMessage` from Host completion. Preserve queue order and the
one-active-Turn-per-Session rule. An active Turn consumes eligible items at
both existing steering boundaries: the normal Model-call boundary and the
special boundary while waiting for Tool results. Both use the same claim
and dispatch logic and respect Provider pairing constraints. A claimed Host
completion is an ordered steering item in the receiving Turn, alongside user
steering, with its Host origin preserved. Early delivery does not cancel the
Tool being waited on, and does not interrupt an in-flight Model call.

If the Session is idle and a Host completion is next in the queue, start a
new Turn through the normal scheduler flow. Do not apply a separate wake
policy once a notification has been enqueued. At consumption, project Host
items as Host completions, not user instructions, authorization, or a
second Provider Tool Result for the original call. Child completions are
routed to the owning Session; presentation forwarded to Root is not a
notification to the Root Model.

Preserve the full terminal and Host completion contents in the existing
Transcript. Apply the existing Tool Result head-and-tail projection rule
only when supplying completion content to the main Model and Smart Reviewer:
use the existing configured limits, defaulting to the first 10,000 and last
5,000 UTF-16 code units, with an explicit truncation marker. Preserve the
execution identity, Tool name, terminal status and any terminal reason.
Both consumers use the same projected completion content and truncation
indication. A truncated result is incomplete evidence; neither consumer may
assume the omitted content was inspected. Do not truncate the actual Tool
operation, user request or user steering to make a review fit.

The existing Tool Result rule applies only when both configured limits are
nonzero; do not introduce a separate setting for completion projection.
If required Reviewer context still exceeds available capacity, do not silently
drop steering or automatically approve on incomplete facts. Reuse the
existing review-failure and human-approval path; if human approval cannot be
delivered, report `approval_unavailable`.

The exact rules for queue discard, Abort, completion ownership and retirement
must be reconciled with ADR-018 and recovery before acceptance. A retired
execution is unavailable to `tool_ctl`; the registry is not a history query
surface. This does not change existing transcript retention.

### Root Abort and later Turns

Root Abort signals the active Turn and clears the Session's currently
unclaimed queue items, including Host items under the proposed shared queue.
It requests cancellation of live executions initiated by that Turn, not those
started by earlier Turns. The request does not prove that a Tool stopped or
that its side effects were undone. Existing persisted execution outcomes and
Host completions follow the current Session history rules; clearing the queue
does not erase persisted facts.

A Host completion removed from the unclaimed queue by Abort must not be
automatically delivered, requeued or replayed as delivered steering. Preserve
the Tool's terminal fact as history; discarding its notification does not
change its outcome. Record the discarded disposition using the existing
Session execution and Transcript mechanisms so per-Turn recovery does not
reconstruct the notification. A later completion enqueued after Abort is not
part of that drop and follows normal scheduling.

Within the running Runtime, queue claim, enqueue and Abort's queue removal
must have an atomic ordering. A completion claimed before Abort is not an
unclaimed queue drop; one enqueued after Abort follows normal scheduling.
Recovery in the same Runtime must observe the dropped disposition even while
its Transcript write is pending, and write failures must be surfaced.

The current Abort interface returns synchronously, while Transcript writes
are asynchronous. An in-memory atomic drop does not by itself prove the
discard was persisted before a process crash. Recovery must honor a persisted
discard, but the crash window before persistence and whether stronger
durable acknowledgment requires an interface change remain open. No
cross-crash exactly-once delivery guarantee is assumed.

Abort does not put the Session into a paused state. User messages and Host
completions enqueued afterward follow normal Session scheduling, so a later
completion, including one resulting from cancellation, may start another
Turn. Abort itself does not request an additional Model call.

Subsequent Model calls receive a trusted Host indication that an earlier
Turn was aborted. It reports the interruption only: it does not infer a cause
or claim Tool termination, and it is not user authorization. Reuse the
existing structural `turn_aborted` fact where applicable, while ensuring
active-Turn Abort paths that currently omit it are covered. Project the fact
into history for the next Model call and follow normal history and compaction
rules thereafter. Persistence failure and the interaction with queue claim,
recovery and existing non-throwing Abort behavior still require design.

### Background capacity

Use one per-Session limit for yielded executions and executions requesting a
zero initial wait, initially set to eight. This first-delivery value may be
revisited or removed later. Each consumes background capacity through
completion until its result is delivered or discarded. This is distinct from
ADR-018's eight Runtime-wide Tool execution slots: a terminal result waiting
for delivery does not itself hold an execution slot, while non-cooperative
quarantined execution retains its slot until actual settlement or process exit.

A zero-wait request must reserve background capacity before the Tool starts.
If capacity is unavailable, reject the call with a capacity error paired to
the original Tool Call; do not start the Tool. Release any reservation if
admission subsequently fails. For a nonzero wait, if background capacity is
full at the Yield decision point, the Runner continues waiting for the Tool's
final result under its execution deadline. Do not drop already accepted
results to free capacity.

### `exec` migration

`exec` keeps only `command`, optional `cwd`, and optional `env` as business
inputs. Remove `timeout`, `yieldMs`, and `background` without aliases. Reject
any unknown business input through normal validation before starting a command;
do not silently ignore old or other unrecognized fields. Scheduling controls
belong to the common outer `control`, not the `exec` business input.

The execution remains under the common lifecycle until the process exits.
The common total deadline requests cancellation; the old `exec`-specific
30-second foreground deadline is not retained. Remove the Model-facing
`process` Tool. `tool_ctl` provides execution snapshot and abort instead,
without a process list or the old terminal-log query. Preserve the underlying
process termination, Session/Host cleanup and sandbox resource management
needed for safe operation; removing the Model Tool does not remove those
responsibilities.

### Execution deadline

Keep the Host's 60-minute total execution deadline. Reaching it requests
cancellation; it does not prove that the Tool has stopped. Yield, a new
Turn, and management operations do not reset that deadline. Remove the
framework-wide inactivity timeout and its `reportActivity()` contract.
Silence is not a failure signal, and presentation output does not extend an
execution's deadline. A separate approval timeout is proposed, not asserted as
an already implemented timer; its exact behavior remains to be resolved.

For `task`, the same total deadline covers the Child's initial Turn, waiting
for background Tools, and all Host-driven Child continuation Turns. No
separate Child continuation timer is introduced, and a continuation does not
reset the `task` deadline. Expiry requests cancellation; it does not prove
the Child or its Tools have stopped.

### Model-call limit removal

Remove `agents.maxLlmCallsPerTurn` and the internal per-run Model-call limit.
New Root and Child executions have no Model-call count cutoff, per-Turn or
across Host-driven Turns. Do not add a replacement continuation-count limit.
This intentionally removes the debugging guard against runaway Model calls;
the user may Abort, and the Tool deadline is not a deadline for the whole Root
Session.

Remove the setting, limit-related Runner logic, and new-execution limit
outcomes as part of this Change. Do not introduce migration or compatibility
paths for old configurations or old limit-related states. Existing data must
not be silently rewritten as a side effect of this decision.

### Execution ownership

The Host supervises each execution from admission on behalf of its owning
Session. The Runner consumes the outcome at the appropriate boundary; it is
not a separate completion owner. Yield ends the initiating Turn's initial
wait; it does not transfer or restart execution. The same record, `executionId`,
and total deadline remain in effect. Normal Turn completion does not terminate
a yielded execution. An explicit Turn Abort requests cancellation of all live
executions started by that Turn, even those already yielded. It does not
cancel executions started by earlier Turns.

Runner currently reconciles persisted executions at each Turn startup. Before
applying that recovery logic, consult the existing Session-owned execution
entry and handoff state. Do not synthesize `outcome_unknown` or bypass the
completion queue for an execution still supervised by this Runtime,
including one whose terminal persistence or handoff is in progress. Retain
its entry as needed until the handoff transfers or releases ownership.

An implementation that has actually settled is not counted as running merely
because its terminal fact is being persisted or handed off. Coordinate the
handoff with normal Session convergence as specified above. When recovery is
actually needed and no corresponding supervised execution remains, an
accepted execution without a terminal fact follows the existing
`outcome_unknown` recovery behavior; this does not assert that external
side effects stopped. Persistence failures must be surfaced explicitly.
Recovery of terminal facts whose notifications were queued or discarded
still requires the delivery and discard rules in section 5.

### Delegated Agent lifecycle, presentation and approval

A `task` can yield and its Child can continue in the same Child Session
after the initiating Parent Turn ends. Host retains the Child's association
with the Parent Session and original Tool Call until the Child settles. A
Child Turn may end while its own background Tools continue. In that case the
`task` remains active. A Tool completion is delivered to the Child Session;
when it is idle, the Host scheduler starts a subsequent Child Turn to process
the completion. This does not open a user-message channel to the Child or
require a separate AgentRunner. If a Child Turn is active, delivery follows
the same queue, steering and serialized Model-call boundaries as for Root.

The Child Session normally converges when its current Turn has ended and no
owned Tools are running; `task` then completes with the Child's response.
A Tool completion can start a subsequent Child Turn, which can itself start
more Tools and continuation Turns. The Session applies the same two conditions
after each continuation. The completion handoff and scheduling invariant above
prevents the last Tool finishing concurrently with Turn completion from ending
the `task` before its result can be handled. A completion need not wait for
every other background Tool to finish. The exact linearization and recovery
rules remain open in section 5.

When a Turn ends with Tools still running in the background, expose that fact
and their count. Root presents it to the user; a `task` snapshot makes the
Child's current count available to Parent. The precise count scope and
historical versus live presentation semantics remain open.

Aborting a `task` uses one ownership-based cancellation flow whether its Child
Turn is active or has already ended: cancel the active Child Turn if present
and request cancellation of the Child's live owned Tools, including work from
earlier Child Turns. Do not simulate a user message. Abort prevents new Child
continuation Turns, but a cancellation request does not prove termination;
non-cooperative work must preserve an unknown outcome rather than block
indefinitely or claim success.

Route intermediate Child events through the existing Channel presentation
path to update the original `task` card, identified by `parentTurnId` and
`parentToolUseId`, even while a later Parent Turn is active. This does not
reopen the original Turn or append Model input to it.

Raw intermediate Child events are for the user only. They are not Host
completion messages and do not trigger Model calls. A requested `task`
snapshot may include bounded partial output explicitly produced by the
Child, not its transcript, internal Tool logs, or reasoning. The Parent Model
receives the accepted receipt and terminal outcome through the common lifecycle.

An execution may request new user approval after its initiating Turn ends.
Host retains the context needed independently of that Turn and uses the
existing approval selection, authorization and Channel interaction rules,
preserving the actual execution and originating Turn identity. A Child Tool
uses the approval capability and client route of its originating Root Turn,
while the request retains the actual Child Turn and Tool Call identity. This
continues across Child continuation Turns within the same `task`, even if the
original Root Turn has ended or another Root Turn is active. It does not
reassign the Tool to that other Turn.

Associate the originating Turn and its Root approval route with the existing
Host-owned execution entry when the Tool is admitted, before the Turn can
settle. This is internal execution context, not a new Tool input or control
parameter, and does not require a separate cross-Turn Tool registry. Retain
the context while the execution may still need approval and until its
completion handoff or discard transfers or releases it. Reuse this entry for
context directly associated with the execution, including the originating
Root route and access to its review context. The receiving Turn owns its
own ordered steering context; it is not stored as arbitrary shared state on
the originating execution.

For an already-admitted execution, retain access to its originating Root
Turn's context through the existing `getUserAuthorization` relationship,
adapted as needed to preserve ordered, origin-tagged steering for review.
Preserve access to the live context, rather than only the snapshot at
admission, so steering subsequently claimed by that Root Turn is included.
This does not require keeping the old Root Turn active. The existing
permission, approval and authorization-freshness checks still apply;
retaining context does not preserve an earlier approval decision.

Messages in later Root Turns do not automatically replace or become steering
in the originating Root's context, even while the execution continues. A
later Agent may request cancellation through `tool_ctl`; that is a request,
not proof that the execution stopped. In particular, do not assume the
originating context includes a later user's instruction to stop the work.

When a Host completion starts a new Root Turn, carry the originating execution's
route through the Session scheduler and bind it to that Turn at startup. Start
an independent context with the originating Root's actual user request and
previously claimed steering, followed by the Host completion. Append later
steering to the new context without modifying the originating Root's context.
If the originating user context is unavailable, do not fabricate one.

A Host-started Child Turn similarly continues the Child's existing task and
its previously claimed steering, while retaining the originating Root's
separate user-authorization context. Child Host steering belongs to the Child
Turn's task context; it is not Root user authorization or a message to the
Parent Model.

A completion consumed by an already-active Turn does not replace that Turn's
route or existing context. Append it after the steering already claimed by
that Turn and before any subsequently claimed steering. The receiving Turn's
new Tool Calls use that Turn's context; the originating execution retains its
own context. Do not infer a new Tool Call's task association solely from the
completion or merge the originating user request into the receiving Turn's
user authorization. Consequently, the originating request is not guaranteed
to be available to a Reviewer through bounded history.

For every operation needing Smart Reviewer assessment, use the originating
Root Turn's current request and full ordered steering context at assessment
time. A Child's own task and claimed Host steering are also supplied
separately as its task context. User steering remains user-origin; Host
completion steering remains Host-origin, and Tool-produced content remains
untrusted. Claimed Host steering is available to all subsequent Reviewer
assessments in that Turn, not only the first one. It is current context, not
merely optional bounded history, and must not be silently omitted to meet
the history budget. Claiming either user or Host steering changes the review
context: adapt the existing freshness check so an in-flight Reviewer result
based on an older context cannot be released. Quick rules, manual mode and
Allow All continue to follow their existing behavior. None of these facts is
an approval decision.

Use the existing [Approval Lifecycle](../../../specifications/approval-lifecycle.md)
and [Channel approval protocol](../../../specifications/channel.md#approval-protocol)
for availability and response provenance across Turns. If human approval is
needed and no eligible Channel accepts delivery, return `approval_unavailable`.
An individual Client disconnect after delivery does not settle the request;
the existing pending query and reconnect behavior applies, and the execution
deadline continues. Do not introduce a separate cross-Turn disconnect policy.

The Tool supplies its business operation facts; the Host separately supplies
actual scheduling facts. Policy and approval checks must validate these facts
consistently, including `exec`'s command, cwd and environment, without
treating Host completion as user authorization. Retaining a route does not
grant permission or freeze an approval decision; existing permission and
approval rules still apply, and the Parent Model cannot approve for the user.
The implementation must preserve those existing rules when retaining a route
across Channel lifecycle changes; retaining a binding alone does not establish
that it remains usable.

### Snapshot direction

- `content` is optional and not constrained to a progress schema. For example,
  it may contain recent stdout/stderr for `exec`, transfer progress for a
  downloader, or explicitly produced partial output for `task`. Each Tool
  defines the meaning and presentation of its own snapshot content.
- The Host limits each snapshot's Model-visible content to 15,000 UTF-16 code
  units before enclosing-message encoding. For content beyond that limit,
  it retains up to the first 10,000 and last 5,000 code units without splitting
  surrogate pairs, and explicitly marks Host truncation. The exact metadata
  shape remains open. Truncated structured text need not remain a complete
  document; the absence of Host truncation does not imply the Tool returned
  all of its underlying data. Providing content is independent of Yield and
  does not imply streaming or automatic context updates.
- A Tool may register a per-execution snapshot callback with the Host. On
  request, the Host invokes it synchronously to read existing in-memory state;
  Tools without a callback still expose Host status. The callback must not
  perform I/O or mutate execution state.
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

## 4. Representative behavior

### Download whose outcome remains useful

Call the download Tool normally. If it declares Yield, the Host waits for the
initial interval after pairing the call with an accepted execution ID. If the
download completes, the Host delivers its actual outcome as a completion.
Otherwise it may yield, allowing the Agent to continue other work and end the
Turn while the download remains supervised. On completion, the owning Agent
can report the outcome to the user. Successful process creation alone is not
proof of a completed download.

### Concurrent searches used in this Turn

Call the search Tools for A, B and C through their normal interfaces. At a
yield decision point, A has a result while Yield-capable B and C are still
running. If the user's request permits a partial answer and the Agent judges
the result sufficient, it requests cancellation of B and C, reports A, and
identifies missing coverage. If completeness is required, it must not present
the partial result as complete. If one search fails (for example, Baidu is
unavailable), the others continue independently. If the remaining results
are needed after Yield, the Agent continues when notified of completion.

If A completes and B yields while non-Yield-capable C is still running, the
normal next Model call waits for C. Once C finishes, the Host can deliver
available completions for A and C. If B has also completed, its Host
completion is delivered rather than reporting it as still running. Steering
may provide an earlier permitted Model-call boundary.

### User changes direction through steering

While work is running, the user says it is taking too long and asks to change
approach. At the existing steering boundary, the Agent sees the instruction
and can request cancellation of the now-unneeded executions by identity. This
is different from a user-issued Root Turn Abort: the new request may need the
Agent to continue in the same Turn.

### Long-lived service

The Agent may start a service and return without waiting for the service
process to exit. It should verify readiness when the user needs a ready
service; a process ID alone does not establish readiness. The `exec` execution
remains under the common lifecycle until process exit, and its 60-minute total
deadline requests cancellation even after Yield. If a Child starts the
service, its `task` cannot normally complete while that owned execution is
still running. Once a Host completion enters the queue, it follows normal
scheduling.

## 5. Design decisions still required

These are blockers to accepting a design, not new implementation requirements
already agreed.

1. **Capability contracts.** Finalize the registration field names and
   Snapshot contract. Yield opt-in and Model-visible description generation
   and the common control validation are defined in section 3. Specify the
   Model-call boundaries after Yield and steering while preserving Provider
   pairing, policy and approval. Specify how the uniform outer schema interacts
   with Hooks, authorization, history replay, Channels and each supported
   Provider.
2. **Management input validation.** Define validation for the two operation
   shapes and execution IDs.
3. **Execution lifetime and deadline.** The first version does not expose a
   generic Model-settable execution deadline. Tools remain subject to Host
   execution deadlines. Determine which Tools opt in to Yield, how their
   Session/Provider/Channel pins are maintained. In-process Promises, OS
   processes and remote requests have different lifetime/recovery guarantees.
4. **Targeted cancellation contract.** Define batch executionId ownership
   checks, per-ID handling for not-yet-started/running/already-terminal tasks,
   partial request rejection, concurrent aborts, and unsupported/non-cooperative
   Tools. The common API must not claim termination just because a
   cancellation signal was sent.
5. **Completion and notification.** Define terminal persistence, delivery
   handoff, scheduling, queue claim, discard and retirement so races do not
   lose or duplicate normally delivered outcomes or prematurely converge the
   owning Session. Specify the projection of Root Abort and dropped Host
   queue items using the agreed behavior above, including persistence failure,
   the synchronous Abort interface's crash window and compaction. Decide
   whether stronger discard durability needs asynchronous acknowledgment.
   Reconcile Abort and recovery with ADR-018; do not assume a crash-safe
   exactly-once guarantee.
6. **Snapshots and output bounds.** Define the remaining Snapshot capability
   contract, truncation metadata, completion projection consistency, callback
   retention, and failure reporting for Tool-provided content.
7. **Approval routing and authority.** Define retention of the originating
   Root Turn's approval context and Channel resources while reusing the
   existing availability, reconnect and response-provenance rules. Specify
   the ordered, origin-tagged Reviewer context and freshness implementation,
   including how to handle oversized required Host steering without silently
   omitting it or approving on incomplete input. Resolve the proposed separate
   approval timeout without mistaking the current execution deadline for an
   existing approval timer.
8. **Migration.** Identify which tools can outlive a Turn and honor
   cancellation. Check existing `exec` and `process` callers against the
   agreed breaking input and Tool removals. Design the necessary process
   cleanup and sandbox integration, and update authorization fact consistency
   checks without silently changing safety semantics.
9. **Runner and recovery.** Define how completion continuations, compaction,
   Provider pairing and Host recovery interact after removing the Model-call
   limit. Apply the agreed live-execution exclusion during per-Turn recovery,
   and reconcile queued or discarded terminal notifications separately.
   Specify the resulting ADR/Spec and settings changes.
10. **Background count.** Define which live executions count at Turn end
    and whether each presentation is a historical value or a live snapshot.

## 6. Boundaries and non-goals

- Reuse the current Runner for Root and Child Agent execution; this proposal
  does not create another Agent loop or require a new OS process per Agent.
- Runtime/Host supervises work and routes interactions; Providers do not own
  execution state. Yield does not require an execution ownership handoff.
- No generic streaming subscription, interactive stdin, peer Agent messaging,
  team system, remote job system, or durable restart/resume guarantee is
  included by default.
- No assumption that elapsed wait, timeout, cancellation request, completion,
  and external side-effect rollback are equivalent.
- Do not update historical documents merely for wording consistency. On
  approved delivery, update only active authoritative contracts, Current
  Architecture and navigation as required; legacy cleanup is a separate pass.

## 7. Proposed work and validation

1. Review this capability and lifecycle proposal and resolve section 5,
   including the smallest coherent first delivery and any necessary
   provider/lifecycle spike.
2. Prepare the required Plan Item and proposed ADR/Spec amendments. Obtain
   explicit acceptance before production changes; a spike requires its own
   accepted scope when the unknown cannot be resolved by static evidence.
3. Only after approval, implement and validate the agreed slice. Focused
   scenarios should cover existing named Tool calls and accepted pairing,
   the uniform input/control projection and Tool-facing business input,
   generated capability descriptions, waiting through approval, initial wait
   expiry without a separate Yield notification, control validation, zero-wait
   capacity rejection without starting the Tool, cross-Turn completion delivery,
   batch abort with mixed accepted/already-terminal/rejected IDs,
   delivery/claim and cancel/completion races, steering cancellation,
   bounded snapshots, Child continuation and completion races, Child Abort
   before and after Turn end, the `task` total deadline, Child approval
   routing, original-card updates from a Child after the Parent starts a later
   Turn, inherited and active-Turn Host steering across repeated Reviewer
   requests, context freshness and provenance, Turn Abort scoped to
   originating executions, removal of Model-call limits, and non-cooperative
   execution and cleanup. Preserve Provider pairing and distinguish
   incomplete/unknown outcomes.
4. Propose broader regression, lint and build checks after focused work; obtain
   explicit approval before expensive full-suite validation. Do not mark the
   Change validated, complete or archived without separate owner approval.
