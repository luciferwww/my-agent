# Channel Specification

> Status: Stable Authority
> Contract status: Existing contracts implemented; Built-in source editing implemented, validated on 2026-12-19, and owner-accepted on 2026-12-20; nested `run_turn.options` and caller `inputTokenLimit` implemented and locally validated on 2027-01-01; selectable input-budget presentation and deny-only/Skills Settings contracts synchronized on 2027-01-02; bundled Tool Card original-input and semantic-header consistency implemented and locally validated on 2027-01-02; global applied Sandbox mode projection implemented and locally validated on 2027-01-02
> Verified: 2026-12-19 (existing implemented contracts); 2027-01-01 (nested options and caller input budget); 2027-01-02 (selectable input budget owner-confirmed for UI requirements and locally validated; bundled Tool Card presentation consistency locally validated; applied Sandbox mode projection locally validated)
> Authority: Stable Channel contract

## Scope

Model catalog reads
are asynchronous and Core does not cache them. CLI/WebSocket check a 60-second
presentation timestamp when displaying models and query again after explicit
`provider_unregistered`, `model_rejected` or common `model_not_found` errors.
No polling timer, force flag or automatic invocation retry/source failover is
added. Model selection and stale-selection reconciliation are client UX
behavior and may evolve; they do not change the server's exact resolution of
configured and explicit model references. Query completion updates the
timestamp; empty Provider lists replace old lists.
Expected discovery failures appear as empty lists with server warning logs,
not a new client availability/error protocol. Existing Agent error events carry
the common missing-model category without exposing vendor-code interpretation
to Channels. See [Model Resolution](model-resolution.md).

This contract defines Channel contribution, instance, Runtime binding, lifecycle, completion, transport ingress, Fanout, and interaction capability. Builtin and External Channels use the same Unit staging and publication path.

## Core contracts

```ts
interface ChannelInstance {
  readonly id: string;
  readonly completion: Promise<ChannelCompletion>;
  send(event: AgentEvent, routing?: ChannelEventRouting): void | Promise<void>;
  onMessage(handler: (request: ChannelRunRequest) => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly interaction: ChannelInteractionTransport;
  bindRuntimeCapabilities?(capabilities: ChannelRuntimeCapabilities): void;
}

type ChannelCompletion =
  | { outcome: 'closed'; reason: 'input_closed'|'transport_closed'|'stopped' }
  | { outcome: 'failed'; phase: 'startup'|'runtime'|'shutdown'; error: Error };
```

A `ChannelContribution` creates one instance per generation. Publication exposes
immutable narrow bindings with `id`, `send`, and required interaction; it never
exposes the factory, concrete instance, or stop authority. Unsupported Channels
explicitly return `unavailable/delivery_failed`. Missing interaction methods
are startup validation failures, not an implicitly accepting fallback.

`ChannelRunRequest` carries the server-issued `sessionId`, text or structured blocks, optional caller Turn choices (`modelReference`, `reasoning`, and `inputTokenLimit`), and optional client ID. There is no `requestOverride` or LLM-call limit on the request (accepted 2027-01-01; implemented and locally validated). A Channel never treats an omitted or unknown ID as an implicit Session create.

The public `ModelCatalogEntry` may also carry optional `inputTokenBudget`, the Runner-derived prepared-input budget under the catalog's captured configuration generation. It is neither model identity nor a claim about the Provider-native maximum; an unknown budget is absent. Runtime computes it from internal Provider budget facts without publishing raw facts, reserve configuration or invocation output defaults. [Model Resolution](model-resolution.md) owns that calculation; bundled presentation consumes the optional public number.

## Lifecycle invariants

- Registration stages metadata only; it does not call `create()` or `start()`.
- Contribution, instance, and Runtime-visible IDs must match.
- `completion` exists before `start()` and settles once.
- `start()` resolves only after transport readiness; completion before readiness is startup failure.
- Create/start/pre-handoff failure rolls back all created siblings in the same Unit once; independent Units remain isolated.
- Cross-kind Unit contributions publish atomically.
- Only successfully handed-off instances enter a generation.
- After handoff, the lifecycle owner controls stop; RuntimeApp holds narrow bindings only.
- Natural close, runtime failure, and stop use first-terminal-wins semantics; Runtime does not restart a completed Channel.
- A root Turn keeps its captured generation's Channel bindings.
- Zero-Channel startup is valid and interaction fails closed.
- Shutdown settles pending approvals before Channel stop and reports stop failure under `channel:<id>`.

## Routing and Fanout

Runtime owns session queueing, origin routes, Abort, and target selection. Channel owns transport framing, connected-client audience, and presentation. Fanout failure is isolated per Channel/client and cannot change Runner outcome or sibling delivery.

`ChannelInstance.send` and its Runtime binding accept optional
`ChannelEventRouting { rootTurnId, ancestorSessionIds }`. Runtime derives this
immutable metadata from the existing live delegation route; the AgentEvent
retains its real source session/turn/message identities. Descendant events use
the captured Root Turn's Channel projection, not the current generation.
For events that are not Channel-only, the optional observer still receives
the original event, without a second event stream or extra observer identity.

The WebSocket Channel uses explicit per-connection Session audience
membership. `subscribe_session` validates a Runtime-known ordinary Pending or
persisted Session before returning its correlated `session_subscribed`
acknowledgement. `unsubscribe_session` is idempotent, removes only that
connection's named membership, and does not control execution or Session
lifecycle. Disconnect and same-client socket replacement clear all memberships
owned by the displaced connection.

An explicit Session subscription also observes all its live descendants.
WebSocket sends each event to the union of its source and ancestor Session
audiences, once per connected client, and includes `rootTurnId` and
`ancestorSessionIds` when Runtime supplied them. Subagent start/end use the
same source-plus-ancestors rule as ordinary Child content. Delivery does not
add any memberships or grant Child send, approval or cancellation authority.
Unsubscribe and reconnect use the current explicit memberships, not a cached
recipient list. Events without a source session, such as request_end, retain
the existing origin-message routing path.

`create_session` adds the creating connection's membership before returning
`session_created`; the Runtime Session may still be Pending and need not have
a Transcript yet. `run_turn` requires existing membership and does not modify
audience state. History, permission, metadata, and pending-state operations do
not join an audience.

`get_session` returns the Runtime `resolveSession` result for every addressable
Session. Its stable `kind` identifies the Session domain (`chat` or `subagent`
today), while an omitted kind-specific `entry` explicitly means the identity
is Pending and its Transcript has not materialized. A materialized Chat carries
`SessionEntry`; a materialized Child carries `SubagentSessionEntry`. Pending
Chat Sessions remain absent from `list_sessions` and have empty History. The
bundled client keeps send disabled for a non-empty focused Session until
subscription succeeds.

Thinking presentation uses the canonical `thinking_start`, `thinking_delta`,
and `thinking_end` Agent events. These events carry only local block identity,
message identity, readable text, and partial/complete status; Provider replay payload and
invocation source never cross the Channel boundary. Opaque-only internal blocks
produce no empty presentation lifecycle.

Current Runner Assistant events carry the messageId shared with the stored
message and History: llm_call, text_delta, Thinking lifecycle, and
tool_call_requested. The field is optional in the event contract for
compatibility, but generated Assistant presentation uses it throughout.
Input messageId remains unchanged through persistence. The bundled client
uses message identity to reconcile committed History with incomplete live
text/Thinking, keeps uncommitted messages, and retains per-message boundaries
inside a Turn. Legacy records without identity retain compatible best-effort
presentation rather than an invented mapping. Tool execution updates still
use callId/executionId; a history-only card can receive a live overlay so
later results remain visible across History rebuilds.

The bundled client shows one Assistant heading for each identified Turn within
each source Session, using its first Assistant item's timestamp rather than
the latest streamed delta. Further messages in that Turn keep their original
order, identity, Tool groups, Thinking and disclosure state without repeating
the heading. Interleaved user/steering messages and continuation/interruption
markers remain in place. Child Sessions group independently, even if Turn IDs
match; unidentified legacy messages and standalone Approval headings remain
separate. This is presentation only, not a History or event-protocol merge.

Model Catalog query, Abort, and Session management are narrow Runtime
capabilities; Channel does not own model facts or lifecycle state.
`settings.execute({ requestId, action, input })` is a transport-neutral Runtime
capability with unknown domain input/output and correlated success/error results.
RuntimeApplication exposes the same capability for embedding. SettingsManager,
not Channel, owns section parsing, credentials, revisions, saving and rollback.
Current actions are `load`, `update`, `test_llm_model` and `skills_catalog`.
`skills_catalog` is the read-only on-demand Skill catalog scan: it does not
replace loaded sections or change their revisions. Bundled WebSocket uses
`settings_action` / `settings_action_result` with the same correlated generic
envelope; only its request discriminator is transport-owned. Hello is required,
results are unicast to the originating socket, and the existing 15 MiB frame
bound applies. Input validation/application remain Runtime-owned. Unexpected
capability failures produce a safe correlated error without logging input or
upstream messages. Tests use candidate Built-in settings or a protected
loaded Provider, have a fixed 30,000 ms total deadline, and do not create Sessions
or Agent execution events. Test is an action on this capability, not a separate
Channel interface or a generic section-testing framework.
Runtime without persisted startup editing input returns `settings_unavailable`.

The Settings-only `modelCatalog` projection adds optional
`configurationSectionId` to each Provider: `llm` for Built-in, or a discovered
`extension:<id>` section determined by the actual registered owning Runtime Unit.
Missing ownership/editable metadata leaves the link absent, never guessed from
Provider IDs. This does not change the shared Model Catalog contract, duplicate
configuration, scan or load Extensions again. Load, save and confirmed rollback
results use the same projection.

Catalog reads are asynchronous and remain outside atomic file edits. An
unexpected catalog-enrichment failure after confirmed LLM publication returns
`catalog_failed` with truthful saved/current state; it does not roll back an
already-applied configuration. If file restoration succeeded, the same error
reports restored/completed rollback state rather than a failed restoration.

Settings load also includes a `toolCatalog` projection of registered Tool names
and descriptions only, without schemas or implementations. It is not filtered
by Agent Tool policy: denied Tools remain visible for policy editing. Runtime
owns this projection and the Agent views' current shared deny and
wildcard-matched shared-denied names; the client does not infer execution
permissions from catalog membership.

The bundled Settings editor saves sections independently and replaces only the
confirmed target view after success or rollback, including its new revision.
Other drafts remain intact. Agent saves additionally refresh read-only shared
policy/metadata projections without replacing other drafts or their revisions.
Agent, execution-policy and Memory section requests omit credential intents. Explicit secret intents do not expose saved values;
submitted replacement buffers are cleared. Default selection remains local until
LLM save. Extension restart state comes from confirmed server sections, survives
editor closure and clears on a saved reversal. Model Test source and possible
billing are explained before its controls.
Its navigation groups presentation into LLM, Agents and Extensions without changing
section revisions or save boundaries. LLM shows the default selector and Provider
list; every Provider opens its own detail view under LLM. Built-in details show a
source list; Add Source creates a draft source, and each source opens a detail
view for its connection, credential and models, all within the same LLM
draft/save transaction. Built-in model labels include source and model labels
to distinguish duplicate upstream IDs. Other Provider details expose loaded
model actions and a separate link to the owning Extension's single shared
configuration draft.
Extensions has its own list/detail view, including disabled discovered Extensions;
those detail pages contain only enablement and configuration, not model actions.
Agents separates Global settings from Agent list. Global settings has independent
Execution policy, Sandbox, Memory, Default Tool permissions and Skills
editors. Execution views preserve sparse overrides and show module defaults and
resolved saved values, including no count limit when omitted.
Agent list shows the permanent built-in general-purpose type, discovered definitions and unmatched saved overrides. Named controls edit only enabled, Tool deny and inherited or custom Skills; description/model are read-only, and Context tabs show bounded startup snapshots with metadata/body separation and missing-file markers. The permanent `general-purpose` view is read-only and links to the sole shared Tool-default editor and default Skills editor, without disablement or dedicated Context. Tool policy, enablement, Skills and global execution saves apply to new Turns without restart; execution feedback is ordinary saved confirmation, without a running-policy duplicate or redundant subsequent-Turn notice. Manual MD changes require restart. Navigation preserves independent dirty drafts.
The [Sandbox editor](sandbox-execution.md) shows the applied state and explains
that a successful save applies to new Root Turns without a service restart.
Admitted Root Turns and their Child Turns keep their captured Sandbox settings.
Memory is global and exposes only the existing enabled checkbox. Its independent
`agents:memory` save requires restart and does not change current Tool availability.
Help explains local-model downloads when files are missing and `HF_ENDPOINT`
for a trusted compatible mirror. Confirmed server restart state survives closure
and clears on a saved reversal; use the existing badges, footer and error flow.
Tool policy uses named checkbox multiselects with descriptions, locked shared
deny entries and preserved read-only wildcard/unavailable-name rules. There is
no Tool allow selector or inherited allow value. The
[Agent Management specification](agent-management.md) owns these policy-editor
semantics.
Setting a default in Provider details still requires Save LLM. Providers without
a configuration link remain viewable. Buttons and navigation reuse the main
client's theme styles.

Settings single-choice selectors reuse the main client's themed dropdown styles
instead of native select menus. Typed enum values and omitted/default values
remain distinct. Tool multiselects use top-layer floating popups that do not
grow or get clipped by scrolling content. Popup frames preserve rounded corners
with inner scrolling; available viewport space determines placement. Keyboard
navigation and Escape are supported by single-choice menus; Tool popovers close
on Escape, outer scroll, resize or dialog closure but remain open for inner
scrolling. Booleans consistently use checkbox-first inline labels, while wide
controls keep labels above. Extension enablement states that saving requires a
service restart, not an immediate toggle of the running Extension.

Built-in source rows open source details. Source model rows start compact and
expand one inline editor; draft edits survive collapse and Add opens the new row.
Each source detail edits its own `baseURL`, credential and model registrations.
There is no Built-in enable/configure checkbox: an untouched absent Built-in
stays absent; an explicitly configured empty `sources` list is valid; deleting
all models retains that source's connection/credential configuration. Clients
may reconcile the draft default when its source or model is removed. The server
validates any submitted default against the candidate Catalog and rejects
unresolved references. All Provider model lists mark the draft default
immediately, without saving it. Model actions are grouped on the right.

A fixed footer outside the sidebar grid exposes the relevant section's Save action,
including Save LLM from Provider details. Save stays right-aligned; feedback aligns
with the content column on desktop and narrow screens. One latest-operation
message replaces prior pending/success/error results for load, save, model Test
and local model/default actions. Newer disconnect messages cannot be overwritten
by late responses. Success/error/pending use theme success/danger/accent colors;
informational feedback is muted. Persistent stale/restart state remains separate.

Connection loss or a missing response does not imply server cancellation.
Pending requests settle explicitly without automatic replay; unconfirmed editors
require an explicit reload after reconnect. The browser's 60-second response wait
is separate from Runtime's fixed 30-second Test deadline. Confirmed rollback uses
the returned section/revision directly; failed rollback with a returned revision
retains an explicitly unconfirmed draft and permits a later explicit save.

`chatSessions` exposes creation, persisted discovery, rename,
archive/unarchive, delete, fork, and permission mode for ordinary Chat
Sessions. `sessionObservation` separately exposes cross-kind Session
resolution and read-only paginated active-branch History for Chat, Subagent,
and future observable Session kinds. Runtime remains the lifecycle policy
owner. History queries are socket-local and do not join a Session audience.

History `limit` remains an input threshold of 1–100 (default 50), not a
response-size cap. Pages accumulate complete local Turns, including retained
descendant messages; output may exceed 100. `beforeEntryId` names a Turn's
first candidate, never an interior record. Descendant items carry
`sourceSessionId`/`sourceEntryId`, while `scopes` supplies their lifecycle links
and known terminal state. These fields survive WebSocket History responses.

The bundled client renders descendant content recursively inside the actual
Parent Tool Call, in the Parent's Tool Call order. Native per-Session live
states are reused; copied History messages are projected by source before
messageId reconciliation. A lifecycle link may wait for its real Parent card;
the client does not invent a call or flatten Child content into Parent text.
The independent Child viewer and its extra subscriptions are removed; the
read-only Child History API and lifecycle policy remain.

Running snapshots preserve uncommitted live messages. Terminal Root takeover
requires a post-terminal snapshot with all involved descendant scopes terminal;
Child run_end alone cannot retire Root content. Explicit expansion choices
survive running refresh and terminal takeover. Whole-Turn pages are not sliced
again in the client, and loading earlier Turns preserves the reading anchor.
Tools are grouped by actual per-source LLM-call boundaries, expanded by default
and never automatically collapsed on completion. Every realtime `llm_call`
starts a new group; History uses each Assistant entry marked with `llmRound`.
Round is only a display hint and may repeat after retries. Missing historical
call facts are not guessed. Adjacent Tools in the same group share a wrapper
without moving text or Thinking, and explicit group expansion survives History
refresh and terminal takeover.

### Applied Sandbox mode projection

Runtime exposes the currently applied global Sandbox mode through the required
`ChannelRuntimeCapabilities.sandbox` capability:

```ts
type ChannelSandboxMode = 'off' | 'strict' | 'permissive';

interface SandboxRuntimeCapability {
  getMode(): ChannelSandboxMode;
  onModeChanged(handler: (mode: ChannelSandboxMode) => void): () => void;
}
```

`getMode()` reads the Runtime's applied Sandbox state, not a saved Settings
draft. `onModeChanged` registers a Runtime-lifetime listener and returns its
unsubscribe function. This capability is global: it is not scoped to a client,
Session, or Turn. Admitted Turns retain their captured Sandbox generation;
this projection does not change that containment or re-evaluate it.

For each successful Sandbox publication whose applied mode differs from the
previous applied mode, Runtime invokes every registered listener with the new
mode. Notification follows the existing permission-state update associated
with that publication. A failed publication, an unapplied save, an
already-equal configuration result, or a successful publication that keeps the
same mode does not notify. Listener exceptions are contained and logged; they
do not roll back publication, change permission folding, or prevent delivery
to other listeners. Unsubscribing stops further notifications.

WebSocket uses this capability as one passive global path. After a successful
`hello` and its existing `hello_ack`, the Channel sends the current applied
state to that connection as `{ type: 'sandbox_mode_changed', mode }`, where
`mode` is `off`, `strict`, or `permissive`. This initial snapshot is sent on
every handshake and reconnect, including when the connection has no Session
subscriptions or no Session exists. `hello_ack` keeps its existing shape.

Whenever the capability reports a changed applied mode, WebSocket broadcasts
`{ type: 'sandbox_mode_changed', mode }` to every current `hello`-bound
connection, without requiring or consulting Session subscriptions. Connections
that have not completed `hello`, have been replaced, or have closed receive
nothing. Stopping the Channel unsubscribes its Runtime listener. There is no
client query, subscription, revision, or replay cache for this capability, and
`session_permission_mode_changed` remains the Session-scoped permission event.

The bundled client keeps this as one connection-level applied state. Invalid
mode values are ignored. Until a valid snapshot arrives, and after connection
or disconnect resets transient state, the applied mode is unknown and Allow
All is unavailable. Only `strict` and `permissive` enable Allow All; `off` and
unknown keep `Allow all for this Session` visible but disabled. Its subtitle
is `Runs tools without asking` while available and the danger-colored
`Sandbox required` while unavailable. Activating it while unavailable produces
no confirmation, validation, or set-mode request. Manual
and Smart remain available, and a valid update applies immediately even while
the menu is open. Runtime's
existing `SANDBOX_REQUIRED` refusal remains the final authority if a request
races a Sandbox withdrawal. This presentation adds no persistence, automatic
Sandbox enablement, or change to Allow All authorization.

### Approval protocol

The following protocol is implemented and locally verified. Shared operations and
results are defined by [Tools and Hooks](tools-and-hooks.md#tool-authorization-evaluation);
[Approval Lifecycle](approval-lifecycle.md) owns evaluation and final settlement.
Realtime requests and pending queries use the same public view:

```ts
interface ApprovalRequestView {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly executionId: string;
  readonly toolName: string;
  readonly operations: readonly ToolAuthorizationOperation[];
  readonly summary: string;
  readonly reason?: string;
}

type ApprovalRequestedEvent =
  & { readonly type: 'approval_requested' }
  & ApprovalRequestView;

interface ApprovalClosedEvent {
  readonly type: 'approval_closed';
  readonly id: string;
  readonly result: AuthorizationResult;
}
```

Runtime generates summary from the operation snapshot; future localization must
load text from resources rather than add language-specific branches. Optional reason
explains Smart human fallback. Tools supply neither. Human and Smart use the
same complete facts; prose is not an input parser or source of permission.
Do not silently remove material facts to approve an operation.

Origin routing stays Host-internal. Do not serialize internal pending objects
or duplicate effective Tool input at the top of resource requests; tool_call
contains its own input. Host checks real execution owner, audience and response
provenance. Clients respond by ID and Allow/Deny, never replacement operations.

Root-addressed pending approvals use the actual Child turnId/callId and
delegation links to update their nested Tool status. Approval actions appear only
in a non-modal deck above the composer, independently of whether the nested card
is loaded. Multiple requests show one at a time with previous/next navigation
and a position/count. New requests do not replace the current selection or
force conversation scrolling. Closure updates all matching presentations and
advances the deck without reactivating historical requests; an empty deck is
hidden and disconnected actions are disabled. Submissions still use approvalId
and the existing Channel authority.

The conversation does not render separate Approval cards. Tool cards retain their
original input, result and execution status, with a lightweight pending marker.
The deck title is `Approval required`; customized actions list operations rather
than raw JSON or Tool-name-specific formatting. Actions without a custom display,
including `tool_call`, retain the generic Tool name, summary and operation JSON.
File paths and URLs use code
text, grouped changes retain every create/write/move/delete entry, and directory
reads distinguish entries from contents and preserve recursive scope. Exec shows
the complete command in a standalone wrapping code block, without a prose prefix
or list marker, not just its first segment. Full operation JSON, including
diffs and Exec parameters, plus Tool name and request ID, are available under
initially collapsed `Details`; selecting another request starts collapsed again.
Confirmation reasons remain visible without opening details. `moveTo` describes
file moves only; clients do not infer directory moves from paths or commands.

Approval requests and realtime `approval_requested` messages may carry optional
nonempty plain-text `reason`, explaining why Smart requires human confirmation.
The WebSocket client shows it in the existing approval deck and preserves it
when refreshing pending requests. Missing `reason` leaves the display
unchanged. It is not a result discriminator, permission or history field;
closure carries the shared result, not a parallel settlement reason.

A Tool use/execution may own multiple requests. Keep pending and presentation
correlation by request ID, including after canonical pending deletion. Do not
replace original Tool input with approval facts, retain only one request per
execution, or infer execution completion from executionId. Unknown closure IDs do not
clear other entries; changed availability does not prevent matching-ID closure.

CLI must accept/retain concurrent requests and prompt in arrival order, with
one input focus and a count; it must not interrupt current input or reject a
new request merely because another prompt is active. Display order is not a Runtime authorization
queue or an execution dependency that Tools may rely on.

The CLI's bounded recent-history view renders local messages only; it does not
discard the retained source facts from the History API.
The CLI does not use a routed Child run_start/run_end to lock or unlock Root
input, or to display a Root Model-call-limit notice.

The shared capabilities also expose
`approvals.getPending(sessionId?): readonly ApprovalRequestView[]`. Omission
queries Runtime-global pending scope, subject to the binding's Origin eligibility;
Runtime enforces that routing before public projection. Channels reuse their
side-effect-free presentation acceptance logic. Runtime response ingress retains
the actual source binding and validates Origin Channel scope. `onInteractionUnavailable` and its
Client-disconnect settlement forwarding no longer exist. Shared Session entries
are unchanged; Client polling/caching is not a Runtime capability contract.

Request delivery returns `accepted` or `unavailable`; closure carries the shared
AuthorizationResult, including user choices. A changed acceptance state must not
prevent clearing an existing presentation. [Approval Lifecycle](approval-lifecycle.md)
owns the detailed delivery, query, and settlement rules.

Interaction adapters may expose a side-effect-free approval-acceptance predicate
without prompting, delivering or creating pending state. Runtime preserves it
on the narrow binding, applies internal Origin eligibility and checks targets
only when Smart needs user fallback,
not before Model review. CLI and WebSocket implement it; absence means
unknown availability, so actual delivery remains authoritative.

Reconnect uses the same pending view. A snapshot omission means only no longer
pending; it does not prove Allow/Deny. Preserve query/connection ordering so
an older query cannot replace newer connection state. Add no durable closed
cache, settlement replay, cross-process continuation or new query service.

### Other ingress and presentation

Channel input may carry optional caller Turn choices: `modelReference`, a raw
message-level reasoning preference containing only `thinking` and `effort`, and
an optional `inputTokenLimit`. Channel and Runtime reject unknown fields,
invalid values, non-plain objects, universal reasoning conflicts, and any
`inputTokenLimit` that is not a positive safe integer before enqueue. Accepted
raw preferences are presentation metadata, while Runtime owns model capability
validation and the immutable resolved Turn policy. A caller `inputTokenLimit`
can only tighten the Runner's model-derived input budget and applies only when
its message starts a new Root Turn. If that message is claimed as steering,
its options are unused and do not change the active Turn or its steering
eligibility; Child Turns and idle Host continuations inherit no caller budget.
[Runner Turn Flow](runner-turn-flow.md) owns budget resolution and failures
(accepted 2027-01-01; implemented and locally validated).

For the Extension-delivered WebSocket Channel, `run_turn` carries `type`,
`sessionId`, `message`, and optional `options` at the top level; `options` is
the only location for `modelReference`, `reasoning`, and `inputTokenLimit`.
Top-level `run_turn.modelReference` or `run_turn.reasoning` is a retired field
and fails explicitly. `options` must be a plain object with only those accepted
own keys; `{}` is accepted as no choices, unknown keys fail before Runtime
intake, and an `inputTokenLimit` at or above the model-derived budget is valid
and leaves that budget in effect. Mixed old/new WebSocket versions are not a
supported pairing: no handshake capability signal or dual request shape is
added, and the bundled client switches to `options` in the same delivery
(accepted 2027-01-01; implemented and locally validated).

The bundled composer adds a Context Size selection to model and Reasoning
choices. Model remains a separate menu; Effort Level and Context Size are
independent selections in one popup and share a trigger. For a known
model-derived budget `B`, the UI offers the uncapped model-default choice plus
numeric presets starting at `128K` (`1024` tokens per K) and doubling while
strictly below `B`. Model-default omits `inputTokenLimit` and displays `B` when
known or `Model default` when unknown. A default `B <= 512K` uses model-default;
`B > 512K` defaults to the numeric `512K` preset (`524288`). Values are sent as
positive safe integers only from a new Root Turn's message options; presets are
a bundled-UI restriction, not a new server maximum or arbitrary-integer
restriction. Selection is page-local per Session, is not persisted or shared
between clients, and reconciles to the default when a model change or catalog
refresh removes a numeric preset. A message snapshots its selection so later
catalog or UI changes do not alter a queued first Turn. The picker explains that
the numeric limit applies per main-model call to this Session's next Turns, may
trigger Compaction earlier, and does not change output allowance. There is no
second browser-side token budget or send-time prediction. These controls do not
alter steering eligibility or the internal-invocation exclusions above.

Runtime normalizes owner-internal Session and attachment-ingress failures into
`ChannelOperationError` before they cross the Channel boundary. Its bounded
code preserves the presentation decision a Channel needs without exposing
concrete Session or Media error classes. Transport-specific limits and wire
errors remain owned by each Channel implementation.

`background_executions` is an advisory Runtime event carrying `sessionId`,
`turnId`, `requestId` and a positive `count` of currently nonterminal executions
in that Session. Runtime can emit it when a Root Turn ends, including failure
or Abort, if executions remain. This is a point-in-time presentation hint,
not History, Model input or proof that a particular process is still alive.
It is not a subscription or a completion event.

Selecting a new conversation is client-local state. CLI creates a Pending Session only when the first ordinary message is submitted, then immediately sends with the returned ID. WebSocket clients perform the same explicit `create_session` -> `session_created` -> `run_turn` sequence; `session_created` confirms that the creating connection is already subscribed. WebSocket JSON properties use camelCase while `type` discriminator values use snake_case.

Completing WebSocket `hello` does not select a Session or trigger History.
After handshake or reconnect, the bundled client explicitly subscribes its
current persisted Session, waits for `session_subscribed`, then requests
History. Switching Sessions waits for the old Session's unsubscribe
acknowledgement before subscribing the new Session and loading its History.
The client prepends persisted History before page-local realtime state.
At handshake/reconnect it also fetches the Session list and all locally
acceptable pending approvals, then refreshes both periodically. These are
bundled chat UX choices, not requirements on other Channels.
It derives reasoning controls from the selected model's Catalog facts, orders
known values by the public UI order, hides dimensions with no explicit values,
and treats Default as no Provider-wire override. Model changes preserve each
still-supported explicit dimension and reset only unsupported dimensions.
Message and History summaries are rendered from structured preferences.

The Extension-delivered reference client is one prebuilt Vue 3 application.
Development and installed-package runtime both serve the same bounded
`client/dist` inventory; Extension load/start performs no Client dependency
installation or build. Generated HTML receives runtime WebSocket-path
configuration from the Extension, uses relative hashed assets so nested
`clientPath` values remain valid, and is not a second protocol authority.
Published packages include the generated inventory and exclude Client source,
source maps, Vite configuration, and build-only scripts.

System, Light and Dark are presentation-only appearances in the same component
tree. The origin-local `my-agent.appearance` preference is applied before Vue
mount; with no valid preference, System follows `prefers-color-scheme`. Legacy
`my-agent.theme` values `classic` and `botanical` migrate once to Light, then
the old key is removed. Appearance changes do not reconnect WebSocket or clear
Session state. The retired `/chat2.html`
entry has no alias or redirect.

When Runtime reports `provider_unregistered`, `model_rejected` or `model_not_found`, Channel presentation preserves the classified failure. A catalog-capable interactive client refreshes the current Catalog for explicit reselection; it does not substitute a Provider/Model or resubmit the failed Turn. Other resolution and invocation failures remain ordinary reported failures and retain the user's selection for an explicit retry.

## Tool output presentation

**Accepted on 2026-12-29; implemented locally. Release validation is pending.**

These live events follow Subagent presentation routing, using the original
`sessionId`, `executionId`, `turnId`, and `callId`. Runtime derives the same
live ancestor metadata and Channel audience as for other source-scoped events.
Use the captured Channel bindings while the original Root Turn is active and
current bindings after it ends. Do not retain a Turn or a recipient list.
These are Channel-only events, not application `onAgentEvent` notifications
or a new subscription or replay path.

| Event | Fields in addition to original identity |
| --- | --- |
| `tool_output_delta` | `seq`, `text`, optional `truncated: true` for text removed from this batch by the Host |
| `tool_output_terminal` | `outcome`, `content`, optional `reason`, from the persisted terminal fact |

For each participating execution, the Host keeps at most 8 KiB of pending
UTF-8 text, retaining the latest suffix on overflow. It starts a 100 ms timer
with the first pending chunk and does not reset the timer or flush early on
overflow. Number batches per execution from `1` before fanout. Runtime allows
at most one unresolved preview send per asynchronous Channel binding; skip
previews for that binding while busy. For each WebSocket connection, skip a
preview if `bufferedAmount` plus the serialized frame size would exceed
256 KiB. Do not queue or retry skipped previews. Other targets and terminal
events are not gated by these limits. Report preview send failures through
bounded, coalesced diagnostics, not individual entries in the shutdown
fanout failure ledger. A binding that repeatedly rejects sends must not
accumulate per-batch failure state or affect sibling delivery.

In the conversation, the bundled client updates only the Result text of an already-loaded card
matched by source `sessionId + executionId`, and only while that execution is
running and no terminal result is known. Yield does not stop a running
execution. A preview does not change card status or disclosure state, bind
the active Turn, create a card, or load History. The card keeps at most
32 KiB of recent UTF-8 preview text. A first sequence greater than `1`, a
later gap, or `truncated: true` starts a new visible suffix marked incomplete.
Duplicate or older batches are ignored. Client trimming also marks the
preview incomplete.
Trimming preserves valid Unicode boundaries. The terminal result replaces the
preview, so a final skipped batch needs no separate notification.
Disconnect clears preview text, sequence and incomplete state without
clearing a known terminal result. A History refresh preserves the loaded
card's preview state when it still represents the same running execution,
including when the originating Turn ends after Yield. Do not cache or replay
previews for unloaded cards.

The execution framework dispatches the terminal projection after the existing
terminal append succeeds and before Runner or continuation delivery, without
waiting for Channel sends. An append error, including metadata or ancestor-copy
failure after the source commit, follows existing failure and recovery without
publishing a terminal projection. A later continuation failure does not prevent
presentation. `tool_result` is unchanged. The client reconciles both events in
either arrival order to one result in the original card; the more specific
outcome and reason survive the ordinary result's coarser status. In particular,
`outcome_unknown` is not confirmed cancellation. Once the card knows a
terminal result, later deltas cannot replace it, even if a History update
still describes the execution as running. Do not add a separate terminal cache
or change the existing History wire contract or history-only projection.

## WebSocket Background Tools

After `session_subscribed` or auto-subscription via `session_created`, the
WebSocket Channel sends `{ type: "background_tools", sessionId, tools }` to
that connection. The same full snapshot, including an empty list, is sent to
current subscribers of the exact Session when the list changes. Rows contain
`executionId`, display `command`, and `status` (`running` or `stopping`) for
live, yielded `exec` executions, including silent ones. They leave the list
without waiting for terminal persistence. The bundled client clears the list
on unsubscribe or disconnect and keeps at most five lines of received live
preview for each listed row, within the existing 32 KiB UTF-8 preview bound.
The final result remains on the original Tool Card.

An initialized connection may send `{ type: "abort_tool", executionId }`
without a Session subscription. This requests cancellation of one execution,
not an active Turn or queued work. There is no success acknowledgement;
subscribers observe status changes in the list. An unavailable execution or
failed cancellation dispatch returns a `channel_error` with the attempted
`executionId` only to the requester.

## Bundled WebSocket tool readability

These are presentation rules for the bundled WebSocket client, not requirements
on other Channels or changes to Tool, AgentEvent, or Transcript contracts.
Titles are deterministic projections of existing Tool Calls. Root, recursive
Child, realtime, and History use the same rules; titles never replace call
identity, change execution, or reorder content. No model-generated summaries,
Tool registration metadata, or new configuration is required.

A Tool Card's Input displays the original Model Tool arguments retained in the
Transcript, rendered as JSON. This is the complete `{ input, control? }`
envelope when the Model supplied one, or the legacy flat object otherwise.
Running, terminal, and reloaded History cards show the same original input;
accepted or Hook-transformed effective input does not replace the displayed
value. `control` remains in the merged JSON rather than being flattened into
Tool business parameters or moved into a separate card section.

### Group titles

Replace `LLM call N` with neutral operation counts, such as
`5 file reads, 1 command, 2 searches, 2 other operations`.

| Tool names | Singular / plural count unit |
|---|---|
| `read_file`, `memory_get` | `file read` / `file reads` |
| `file_search`, `grep_search`, `memory_search` | `search` / `searches` |
| `exec` | `command` / `commands` |
| `write_file`, `edit_file`, `apply_patch`, `memory_write` | `file change` / `file changes` |
| `web_fetch` | `web fetch` / `web fetches` |
| `list_dir` | `directory listing` / `directory listings` |
| `process` | `process operation` / `process operations` |
| `task` | `subagent task` / `subagent tasks` |
| `skill` | `skill load` / `skill loads` |

Count calls in the existing reconciled group, not distinct resources, returned
matches, command fragments, or Child-internal calls. Keep the first three known
operation types in first-occurrence order. Combine all remaining calls and
unknown tools into one `N other operation(s)` phrase, omitted when zero.
An unknown-only group shows just that phrase. Counts account for every call
once. New calls update counts without changing group identity or disclosure.

Do not vary tense with execution state or imply success. Remove the redundant
`N tools` badge; retain approval notices and disclosure controls. Do not invent
group membership for old records lacking it.

### Single Tool titles

Select meaningful parameters before applying width truncation. File and
directory operations use the basename, supporting both path separators and
preserving a recognizable root. Full paths remain in details. Search titles
use the query, not all filters; commands exclude separately supplied cwd and
environment fields.

One header projection derives the semantic title and optional Task Agent label
from the same Tool Call. For a canonical `{ input, control? }` envelope it
selects parameters only from the inner business `input`; legacy flat inputs
remain readable directly. `control` never supplies title parameters, and
non-canonical or malformed objects retain the fallback rules below. Rendering
the original envelope unchanged therefore does not change any semantic title.

| Tool / mode | Title |
|---|---|
| `read_file` | `Read <filename>`, optionally followed by a range |
| `list_dir` | `List directory <directory name>` |
| `file_search` | `Find files matching "<query>"` |
| `grep_search` | `Search for "<query>"` |
| `write_file` | `Write <filename>`, without inferring creation versus replacement |
| `edit_file` | `Edit <filename>` |
| `apply_patch` | `Apply patch`, without parsing the patch body |
| `web_fetch` | `Fetch <host><short path>` |
| `exec` | `Run <command>` |
| `process:list` | `List background processes` |
| `process:status` | `Check process status · <runId>` |
| `process:log` | `Read process logs · <runId>` |
| `process:kill` | `Stop process · <runId>` |
| `memory_search` | `Search memory for "<query>"` |
| `memory_get` | `Read memory <filename>`, optionally followed by a range |
| `memory_write:append` or omitted mode | `Append to memory <filename>` |
| `memory_write:overwrite` | `Write memory <filename>` |
| `task` | Original `description` as the main title, with a separate Agent-type label |
| `skill` | `Load Skill <name>` |

URL titles accept HTTP(S) only and show host plus the first two non-empty path
segments, adding `/...` when more remain. Omit protocol, user information,
query, and fragment from the title; preserve the original URL in details.
Do not translate or rewrite Task descriptions or promote the full prompt to
the title. Prefer the actual type from the existing Subagent scope, then the
requested type, then General purpose. This is display selection, not a change
to Agent resolution. Status remains a separate badge.

For `read_file`, two bounds produce `lines 10–20`; a start alone produces
`from line 10`; an end alone produces `lines 1–20`; equal bounds produce
`line 10`. No explicit range means no range suffix, not a claim to have read
the entire file. For `memory_get`, `from=10, lines=5` produces `lines 10–14`;
from alone produces `from line 10`. Without from, omit the suffix even if
lines was supplied, matching current memory-read semantics.

Only valid positive safe-integer ranges are formatted, including safe
calculated ends. Titles describe the input range, not EOF-clipped results.
Missing, empty, or wrongly typed title parameters, invalid or reversed ranges,
unknown action/mode values, and invalid or non-HTTP(S) URLs fall back to the
original tool name. Non-list process actions require a non-empty runId.
Unknown tools keep their original names. Optional missing fields follow
existing tool defaults; presentation fallback does not hide execution errors
or replace execution validation.

### Width and status

Titles remain the same short summary when collapsed and expanded. Use one
line with ellipsis, constrained by both the available container and a uniform
maximum; semantic selection is not fixed-character truncation of raw input.
Current title and Agent-label maxima are `32ch` and `14ch`. Titles may shrink,
while Agent labels, status badges, and disclosure controls remain visible.
Long content must not cause horizontal overflow in narrow or nested cards.
Expansion exposes complete description/input details, not a longer title.
Expansion never rewrites, unwraps, or reorders the displayed original input,
and all generated text is rendered as text.

Tool and Subagent badges use the existing status facts. Success, approval and
aborted states use neutral styling; running is blue and failure or denial is
red. No success or cancellation state is inferred from color.

When adding a tool, explicitly select a verified operation category and title
parameter pattern, with singular/plural and fallback tests. Until mapped, its
group contribution is `other operations` and its single title is the raw name;
never guess semantics from name substrings.

## Failure semantics

Create failure means no instance. Start rejection or pre-readiness completion is `failed/startup`. Unexpected post-handoff transport failure is `failed/runtime` and does not mutate the published Snapshot. Runtime Composition observes each successfully published Channel completion once and records failed outcomes with bounded Channel ID/phase fields rather than raw Error content. A rejected completion Promise is normalized at the Runtime boundary to `failed/runtime`; it does not reject Host or embedded-caller completion observation. Concrete Hosts do not duplicate that failure log. Explicit stop produces `closed/stopped` unless another terminal result won; stop rejection is `failed/shutdown`. Cleanup errors do not erase the root failure.

There is no Channel-specific wall-clock timeout. Bounded aggregate deadlines belong to Runtime Composition.

## Acceptance scenarios

Cover identical Builtin/External staging; invalid/duplicate IDs; staging without creation; mixed contribution atomicity; immutable narrow projections; readiness vs completion; create/start rollback; zero-Channel readiness; close-once; sibling failure isolation; completion-before-readiness; post-start failure; Origin Channel/no-Origin approval; Fanout isolation; and no direct script-owned Channel lifecycle. For the accepted Turn-options amendment, cover valid and invalid `options`, retired flat fields, oversized-but-accepted budgets, and unchanged steering eligibility and active-Turn settings.

## Related authority

[Channels](../architecture/channels.md) owns current facts and [ADR-014](../decisions/adr-014-extension-packages-and-runtime-composition.md) owns the composition decision. Related contracts: [Approval Lifecycle](approval-lifecycle.md), [Attachments](attachments-support.md), and [Multi-client User Messages](multi-client-user-messages.md).

See [ADR-016](../decisions/adr-016-unified-builtin-llm-provider.md) for Built-in
Provider decisions and [ADR-030](../decisions/adr-030-tool-owned-authorization.md)
for Tool-owned authorization.
