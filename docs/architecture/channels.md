# Channels

> Status: Current Authority
> Authority: Current implemented Channel behavior
> Verified: 2026-12-15
> Ownership: Channel contracts, Host-local CLI, Extension-delivered WebSocket protocol, interaction, image ingress, and client routing
> Ownership key: channel-transport-and-ingress

---

## 1. Boundary

`src/builtins/channels/cli/` owns the Standalone-local CLI adapter and its
Runtime Unit entry. `extensions/websocket-channel/` independently owns the
reusable WebSocket transport, HTTP client delivery, and external Runtime Unit
entry. Canonical Channel and interaction contracts live in
`src/core/channel/`; the Runtime-owned pending-interaction lifecycle lives in
`src/runtime/turn-interaction/`.

Channels own transport and wire validation. They pass accepted `ChannelRunRequest` values to the Runtime; they do not schedule Turns or call the Runner directly. Runtime owns per-session queueing, steering classification, Turn identity, generation capture, interaction routing, and event Fanout. [Media](media.md) owns image validation and normalization after Channel ingress.

Runtime Composition observes each successfully published Channel completion once. A failed completion produces one bounded Runtime warning containing only Channel ID and phase; raw transport errors are not logged at this boundary. Concrete Hosts retain process-liveness and exit policy but do not duplicate Channel failure logs or observe secondary completions only for logging.

## 2. Source layout

```text
src/core/channel/
├── types.ts                  # canonical Channel, interaction, Catalog, and capability contracts
└── index.ts

src/core/settings/
├── types.ts                  # Settings request/result and capability, composed by Channel
└── index.ts

src/builtins/channels/
└── cli/
    ├── CliChannel.ts         # readline transport
    ├── runtime-unit.ts
    └── index.ts

extensions/websocket-channel/
├── WebSocketChannel.ts       # HTTP and WebSocket transport
├── websocket-channel-unit.ts
├── entry.ts                  # Extension factory
└── client/
    ├── src/                  # Vue 3 + TypeScript source
    └── dist/                 # Prebuilt packaged Client

src/runtime/turn-interaction/
├── TurnInteractionManager.ts # Runtime-owned Promise bus
└── index.ts
```

## 3. Inbound, outbound, and capability flows

### 3.1 Bundled WebSocket Client delivery

The WebSocket Extension owns one Vue 3 and TypeScript Client source tree and
ships its prebuilt Vite output under `client/dist`. Source-loaded development
and installed packages serve the same bounded asset inventory. Runtime
Extension load/start never installs Client dependencies, invokes Vite, or
writes installation files.

Generated HTML contains one runtime configuration token. The Extension
replaces it per request with the configured WebSocket path, serves HTML with
`no-store`, and serves hashed assets with immutable caching. Relative asset
URLs preserve configured nested Client paths. Published packages include
`client/dist` and exclude Client source, build configuration, source maps, and
build-only scripts.

The bundled Client has one component tree. Interaction icons use named imports
from locally bundled Lucide Vue SVG components, without an icon font or CDN.
Appearance is selected in Settings > General as System, Light or Dark and is
persisted origin-locally under `my-agent.appearance`. With no valid preference,
the Client follows `prefers-color-scheme`; legacy `classic` and `botanical`
values migrate once to Light and the old preference key is removed. Appearance
changes do not reconnect transport or clear Session state. The retired
`/chat2.html` entry has no alias or redirect and returns 404 unless an operator
explicitly configures that exact path as the primary `clientPath`.

Assistant text is rendered as escaped Markdown with safe external links.
Complete `\(...\)` and `\[...\]` expressions render through KaTeX with trusted
commands disabled. Dollar-delimited expressions remain ordinary Markdown text.
Streaming expressions remain source text until their closing delimiter
arrives, and invalid expressions remain visible rather than interrupting
message rendering.

Thinking remains expanded on completion until subsequent text or a Tool Call
arrives. If that content arrives before `thinking_end`, completion folds the
Thinking block instead; preceding content alone does not trigger this fold.

### 3.2 Client to Runtime

```text
CLI or WebSocket input
  │ ChannelRunRequest
  ▼
channel.onMessage(handler)
  ▼
RuntimeApp.handleInboundChannelMessage
  ├─ atomic Media normalization; reject the whole message on any failure
  ├─ normalize optional Model reference
  ├─ emit user_message
  └─ append to the per-session FIFO → scheduler or active-Turn claim
                                      ▼
                                 startQueuedTurn
                                 ├─ create request gate and turnId
                                 ├─ register origin Channel/client route
                                 └─ execute Root Turn
```

- A queued request receives a `requestId` and `originMessageId`, but its request gate and `turnId` are created only when that queue item starts. Queue waiting therefore allocates no Turn-level completion or routing state.
- `clientId` remains transport routing metadata in `MessageRouteContext`; it is not added to `RunTurnParams`.
- `user_message` records accepted intake without predicting delivery. Standalone execution carries its ID as `originMessageId`; steering claim emits `user_message_bound`.
- A user message may carry strictly validated options: a raw reasoning preference and an optional `inputTokenLimit`. Runtime validates the budget again before media processing, snapshots the resolved reasoning policy and caller budget with the queued request, and includes only the raw reasoning preference in `user_message` for presentation. The budget is not an event field or Session preference; it reaches Runner only if that item starts a new Root Turn.
- Any image validation or Session-file write failure rejects the complete inbound message before `user_message` emission or Runtime routing. WebSocket reports `ATTACHMENT_REJECTED`; no partial content is admitted.
- Text and multimodal input use the same FIFO. Claim compatibility uses the active resolved Model's media facts.
- Root user messages are submitted through Channels. `RuntimeApplication` does not expose a direct `runTurn()` bypass.

### 3.3 Runtime to clients

```text
AgentEvent
  ▼
Runtime Builder Fanout
  ├─ each selected ChannelRuntimeBinding.send(event)
  └─ RuntimeAppOptions.onAgentEvent(event)
```

Fanout selects captured-generation Channel bindings for events with a live `turnId`; events without Turn correlation use current bindings. Each synchronous throw or asynchronous rejection is contained and logged so one Channel or observer failure does not stop other deliveries or alter Turn execution. Terminal Fanout promises are tracked for bounded Shutdown convergence.

Most events route by `sessionId`. WebSocket audience membership is explicit per
connection and Session: subscribe validates a Runtime-known ordinary Pending
or persisted Session, unsubscribe removes only that membership, and disconnect
or same-client socket replacement clears the displaced connection's
memberships. Session creation joins its creating connection before
acknowledgement, including while the Session is still Pending. `run_turn`
requires existing membership and does not change it. History, permission,
metadata, and pending-state operations do not join an audience.

Runtime reuses the active Subagent presentation route to supply frozen ancestor
Session IDs and the owning Root Turn ID alongside native Child events. Child
delivery uses the Root Turn's captured Channel generation. WebSocket sends once
to the union of explicit source and ancestor audiences, including recursive
descendants; this does not add membership or grant Child control. The route
remains until terminal ancestor persistence and accepted Fanout settle.
A queued `request_end` has no Session ID, so WebSocket resolves its audience
from the earlier `user_message` through `originMessageId`; an uncorrelated
event is not sent. `user_message.attachmentSummaries` exposes image type, name,
MIME and byte count, but never raw Base64 or image bytes. The persisted
Session-relative image reference is used for model projection, not a separate
Channel attachment-read operation.

### 3.4 Runtime capabilities

Before `start()`, candidate activation may call:

```text
bindRuntimeCapabilities({ modelCatalog, abort, sessions, approvals })
```

`modelCatalog.getSnapshot(signal?)` is an asynchronous query over the current
published Provider registrations. Core reads and validates each Provider
without retaining a catalog cache. CLI and the bundled WebSocket Client keep
only presentation state: they check a 60-second completion timestamp when
displaying models and refresh after explicit `provider_unregistered`,
`model_rejected` or `model_not_found` errors, without polling or invocation retry.
An empty model picker remains openable so a later display can recover. A
correlated WebSocket catalog-query failure uses the existing `channel_error`
envelope, clears the pending query and records its completion time.
Expected Relay discovery outages instead appear as empty model lists with
server warnings, not a new availability protocol.

`abort.querySessionsNeedingAbort()` and
`abort.abortTurn(sessionId)` form the abort capability; aborting a session can
terminate its active Turn and drop ordinary queued requests. `sessions`
exposes Session lifecycle, permission, and read-only paginated History
operations without exposing Transcript internals. Channel model selection
consumes the Catalog for presentation and early checks, but Model Resolution
remains the final authority.

`approvals.getPending(sessionId?)` reads detached public pending views, globally
or by exact audience Session ID. Runtime wraps each Channel binding to filter
Origin eligibility before applying the shared whitelist projection.
`projectApprovalRequest()` is the common SDK projection helper; neither Origin
fields nor the original Tool input are public view fields. Shared Session
entries are unchanged; Session indicators and refresh cycles are Client UX.

The required `sandbox` capability projects the global applied Sandbox state
owned by Runtime Builder's `SandboxRuntimeState`. `getMode()` reads that
state's current generation, and `onModeChanged` registers one process-lifetime
listener with an unsubscribe function. After a successful configuration
publication, Builder updates the existing permission-fold state first, then
notifies mode listeners only if the applied mode changed. Listener failures
are isolated and logged by the state owner; publication and permission
updates are not rolled back. The capability introduces no per-client,
per-Session, or per-Turn Sandbox state and does not change Turn capture.

WebSocket subscribes once in `start()` and unsubscribes in `stop()`. After
sending `hello_ack`, it unicasts the current mode as the initial global
`sandbox_mode_changed` snapshot. Runtime mode notifications are broadcast to
all current `hello`-bound sockets through the Channel's existing client
registry, independently of Session audience membership. No client request,
subscription, or acknowledgement is involved.

## 4. Canonical contracts

`src/core/channel/types.ts` owns `ChannelRunRequest`, `ChannelInstance`,
completion, interaction, Runtime-capability, and `ChannelOperationError`
types. Runtime normalizes owner-internal Session and Media failures into that
bounded Channel-facing error instead of exposing their concrete classes
through the Extension API. The adapter-facing send boundary is
`send(event: AgentEvent): void | Promise<void>`. A Unit stages
`ChannelContribution` factories; Runtime publishes only immutable narrow
`ChannelRuntimeBinding` projections. [Channel Specification](../specifications/channel.md)
owns the stable contract.

## 5. Approval and interaction lifecycle

`TurnInteractionManager` is the Runtime-owned in-memory Promise bus. Each
request has an independent ID, `callId`, `executionId` and Session/Turn
correlation; one Tool execution may have multiple pending requests. Runtime
retains Origin Channel/Client IDs internally. An Origin Channel ID targets only
that binding; without one, all Channels are candidates. The interaction adapter is required;
unsupported Channels explicitly return unavailable. Each Channel decides
whether it can make a request actionable, and at least one must accept.
Response ingress preserves the source binding for Runtime validation.

Origin Client is not a Runtime eligibility or disconnect-settlement condition.
The dedicated unavailable callback chain is removed. Human choices and Session
elevation to `allow_all` are candidates, not final authorization. Runtime
revalidates and journals the result before completion. Only requests actually
delivered to a human Channel emit closure, carrying request ID and native result.
Channels clean existing presentations by that ID even if currently unable
to accept new requests. [Approval Lifecycle](../specifications/approval-lifecycle.md)
owns settlement and failure semantics.

## 6. CLI Channel

`CliChannel` is a single-session, turn-at-a-time readline transport. Runtime
supports Steering independently, but the CLI does not submit local Steering
messages while a Turn is active.

```text
CliChannelConfig {
  input?: NodeJS.ReadableStream   # default process.stdin
  output?: NodeJS.WritableStream  # default process.stdout
  prompt?: string                 # default "> "
  interactionReady?: Promise<void> # default allows immediate interaction
  approval?: boolean              # default false
}
```

### 6.1 Presentation

CLI streams Thinking in a distinct dimmed section, restores normal styling at
Thinking end or before body/Tool output, presents bounded
Tool/Compaction/Subagent status, and renders terminal Tool state as success,
error, denied, or aborted. It suppresses local input echo and lets the input
loop print failures once. It renders `max_llm_calls` as a generic configured-limit notice
based on the existing `run_end` result. The HTML client renders Thinking
as escaped plain text, expands live readable content, collapses completed
Thinking before body/Tool output, restores History collapsed, removes empty
cards, and converges unfinished cards to partial on terminal failure. Tool
Result preview limits affect presentation only, never the result passed to the
Model. CLI input is text-only; it can display an image-summary count received
from Runtime, but it does not upload or render images.

### 6.2 Commands, input gate, and lifecycle

When `--cli` is present, the standalone Host writes an immediate startup
notice, passes an input-readiness gate to `CliChannel`, and releases that gate
only after `RuntimeApp.create()` has completed. It writes the elapsed-time
`Ready` notice before releasing the gate, so the first ordinary prompt cannot
precede Runtime readiness. Direct `CliChannel` construction defaults to an
already-resolved gate.

`/help` groups Model, reasoning, Session, permission, and process controls.
`/model`, `/session`, `/permission`, `/thinking`, and `/effort` open numbered
selectors without arguments and retain direct command forms. Model and
reasoning selection uses the current Catalog, rejects unsupported or
conflicting values locally, reconciles stale selections after Model/Catalog
changes, and omits default reasoning from `ChannelRunRequest`. Display escaping
never changes opaque Model identity.

Selecting a persisted Session displays up to 20 recent records in chronological
order within a bounded terminal budget; older or truncated content is marked,
and a presentation failure does not roll back the Session selection. A new CLI
conversation initially has no Session ID. Its first ordinary message calls the
Runtime Session capability and immediately submits the message with the
returned server-issued UUID; merely selecting new-Session state does not create
a Pending Session.

The CLI tracks paired `run_start`/`run_end` events across all visible Sessions.
While any Turn is active, it cancels an outstanding ordinary question, discards
its partial line, keeps Runtime presentation live, and does not open another
message, command, selector, or command-confirmation prompt. The final
`run_end` restores a fresh prompt. Runtime-requested Approval remains an input
exception because the Turn is waiting for that decision. Ctrl+C continues to
delegate active/queued Abort through Runtime capabilities before the existing
double-press Channel close path; process exit policy remains Host-owned.

Approval intake is concurrent, while prompts are FIFO. Answered request IDs
remain correlated until their own closure; closing one never answers or closes
another request.

`/permission manual`, `/permission smart` and `/permission allow_all` change
the current Session mode. Allow All requires the actually applied
Sandbox mode to be enabled (`permissive` or `strict`; `off` is rejected). Allow All requires confirmation after a warning about Shell,
external filesystem, integrity, and disconnect behavior.

## 7. WebSocket Channel

```text
WebSocketChannelConfig {
  host: string
  port: number
  webSocketPath: string
  clientPath: string
  maxClients?: number
  approval: boolean
  openBrowser: boolean
}
```

The Extension Descriptor supplies defaults after explicit enablement:
`127.0.0.1:8787`, WebSocket path `/ws`, client path `/`, approval enabled,
and browser launch disabled. The Extension owns its 15 MiB maximum frame size.
A socket must complete `hello` before business messages.

The bundled HTML is a minimal reference/debugging client. A production website
may run elsewhere and connect to the endpoint directly. Authentication, TLS,
Origin/Host policy, and public-network hardening are deliberately outside this
Channel and belong to the operational proxy/gateway boundary.

The same listener serves Markdown image previews through
`GET /_my_agent/preview/image?path=...`. The query must contain an absolute
local path; relative paths and non-image bytes are rejected. The Channel reads
under the service process's OS account, sniffs the actual image MIME, and
returns the image to the same-origin bundled client. This is a user-facing
preview relay, not an Agent Tool read: it does not use Tool authorization or
Sandbox policy, and OS file permissions apply to the service account rather
than the HTTP requester. Reads are bounded. The existing listener/deployment
boundary remains responsible for who can reach the endpoint. There is no
global AttachmentStore, published-image artifact route, or image download API.

### 7.1 Protocol and routing

After `hello`, WebSocket accepts Session creation and management, explicit
single-Session History queries, permission query/change, Turn submission,
approval resolution, global or Session-filtered pending Approval queries,
Abort, and Catalog queries. History is never sent merely
because `hello` completed; the bundled client requests it only after selecting
a persisted Session. `get_session_history` is socket-local, request-correlated,
and does not join a Session audience. All JSON property names use camelCase;
snake_case is reserved for `type` discriminator values such as
`create_session` and `run_turn`. `create_session` carries a `requestId` and
optional `permissionMode`; `session_created` returns the same `requestId`,
server-issued `sessionId`, and authoritative permission state after the
creating connection has joined its audience. `get_session_permission_mode` and
`set_session_permission_mode` use `sessionId`; the setter additionally requires
`mode: 'manual' | 'smart' | 'allow_all'`. Successful queries and changes reply
directly with `session_permission_mode_changed`. Changes are also broadcast
to the Session audience.
Before a Session ID exists, the Client uses
`validate_session_permission_mode` with `requestId` and `mode`. It returns
`session_permission_mode_validated` with the same `requestId` and `mode`
without creating a Session or changing a permission grant. Neither request
requires a Session subscription. Both reject `allow_all` without
the applied Sandbox with `channel_error` and `SANDBOX_REQUIRED`, leaving the
current mode unchanged. The Client waits for a successful reply before
showing the requested mode, and before sending the first message if draft
permission validation is pending.

Global applied Sandbox availability uses a separate passive protocol, not a
Session subscription or permission query. After `hello_ack`, WebSocket sends
`{ type: 'sandbox_mode_changed', mode }` with the applied `off`, `strict`, or
`permissive` mode. Later Runtime mode changes broadcast the same event to
every current `hello`-bound socket, whether or not it subscribes to any
Session. The bundled client stores this globally, treats unknown or `off` as
unavailable, and disables only Allow All until a fresh snapshot enables it.
Allow All shows `Runs tools without asking` while available and replaces that
subtitle with the danger-colored `Sandbox required` while unavailable.
Disconnect/reconnect resets that transient knowledge.
The existing `SANDBOX_REQUIRED` response and all permission authorization remain
unchanged. See [Applied Sandbox mode projection](../specifications/channel.md#applied-sandbox-mode-projection).

Runtime capabilities keep these concerns separate: `chatSessions` contains
ordinary Chat creation, lifecycle, discovery, and permission operations;
`sessionObservation` contains cross-kind `resolveSession` and History reads
for Chat, Subagent, and future observable Session kinds.
`get_session` returns the Runtime `resolveSession` result. Its stable `kind`
identifies the Session domain (`chat` or `subagent` today), while an omitted
kind-specific `entry` explicitly means the identity is Pending and its
Transcript has not materialized. Materialized results carry the corresponding
`SessionEntry` or `SubagentSessionEntry`. Pending Chat Sessions remain absent
from `list_sessions` and have empty History.

Settings uses the same acknowledged socket through `settings_action` and
`settings_action_result`. Channel validates only the envelope, delegates generic
action/input to Runtime Settings and unicasts its result, never importing
SettingsManager or publishing an Agent event. Existing frame limits apply.
Unexpected failures return safe correlated errors without input/upstream dumps.
The bundled editor owns section drafts and explicit credential intents, with
independent saves, model/default actions and server-derived restart indicators.
It preserves returned rollback revisions and distinguishes unconfirmed file or
application outcomes. Disconnect/missing replies are not replayed; stale views
require explicit reload. Persistence and credential editing belong to the
[Configuration Specification](../specifications/configuration.md#section-editing-primitives).

`run_turn` continues to require `sessionId`, so the Channel never treats an
omitted ID as an implicit create. It also emits acknowledgements, Catalog and
History responses, correlated `AgentEvent` values, approval lifecycle
messages, and requesting-socket errors. Wire validation owns JSON and
transport shape; Media owns image-byte validation.

The bundled client renders Child content recursively inside the actual Parent
Tool Call, in the Parent's call order, reusing native per-source message,
Thinking, Tool and Approval state. Complete lifecycle links can wait for the
real Parent card instead of inventing one. The independent Child panel/modal
and its extra subscriptions are removed: the focused ancestor subscription and
its retained History `items`/`scopes` restore the tree even after Child cleanup.
The read-only Child History API, explicit membership and lifecycle/TTL policy
remain unchanged.

Each actual `llm_call` starts a source-local Tool group; each Assistant History
entry marked with `llmRound` independently restores a group. Round is a display
hint, not a unique key, so retry resets do not merge calls. Adjacent grouped
Tools share a wrapper without moving text or Thinking. Groups default to
expanded, completion does not collapse them, and explicit choices survive
running refresh and terminal History takeover. Missing call facts are not
guessed. Root-addressed Child Approvals attach by delegation plus Child
Turn/Call identity and continue submitting only the existing Approval ID.

The conversation follows new output while the user is at the bottom, and pauses
following after a manual scroll away. Switching Sessions resets follow mode and
positions the newly selected Session at the bottom; latest History and image
loads adjust to the bottom only while follow mode remains active. Manual upward
browsing and earlier History scroll-anchor restoration are preserved.

The bundled client's non-modal approval deck replaces the focused Session's
normal composer input, model/reasoning selectors, and attachment controls, outside the scrolling
conversation. Its right-aligned footer contains Stop and the only Allow/Deny
controls, without the normal message-entry hint. Stop uses the existing Turn
Abort action and composer button style. Pending approval hides model and
reasoning selection, while conversation history and Session switching remain
accessible; resolving the last request restores the Session's draft and
attachment controls. The deck
shows one pending request for the focused audience Session, with previous/next
navigation, position/count, source context, Tool name, and scroll-bounded input.
Tool slots retain status but no duplicate decision buttons. New requests do not
replace a selected request, steal focus, or scroll the conversation. Canonical
closure removes a request and advances the deck; no pending requests means no
deck. Disconnection disables decisions and Stop, and recovery uses the existing pending
query independently of whether the corresponding Tool slot is loaded.

`run_turn` carries optional `options`, a plain object accepting only its own
`modelReference`, `reasoning`, and `inputTokenLimit` keys; `{}` means no choices.
Unknown keys or non-plain values fail before Runtime intake. Top-level
`modelReference` and `reasoning` are rejected as retired fields, and top-level
`inputTokenLimit` is rejected as unsupported. `options.inputTokenLimit` must be
a positive safe integer; an oversized value is accepted but can only tighten
the Runner's model-derived input budget. `options.reasoning` accepts only own
`thinking` and `effort` fields with the public enum values; unknown fields,
inherited/non-plain objects, and conflicting combinations fail before Runtime
routing. Catalog DTOs expose cloned reasoning capability arrays. The bundled
client orders options independently of Provider metadata, starts at Default,
preserves supported selections across model switches, resets only unsupported
dimensions without a reset notice, snapshots the preference at send time, and
sends its existing Model and Reasoning choices under `options`. It renders
message/History summaries from structured reasoning fields. Dimensions with no
explicit capability are hidden. The image picker (`+`) and dropdowns showing
the model name and current reasoning values sit below the message input,
opposite the action buttons. The input has a short, single-line placeholder
that mentions Shift+Enter for a new line, without attachment limits. This first
delivery adds no composer input-budget control, tier default, or custom-number
entry. These preferences are stored independently in page-local Session state.
A new Session inherits a copy of the current selections, including across its
first `session_created` transition. Switching Sessions restores and reconciles
the saved selections against the current Catalog. Valid selections survive a
socket reconnect; refreshing the page resets them. No server or browser-storage
persistence is involved.

Clients should treat “new Session” as local state only. When the user submits the first message, the client issues `create_session` with the selected initial permission mode, waits for `session_created`, and immediately issues `run_turn` with the returned ID. This makes initial elevation atomic and avoids abandoned UI create actions producing even a Pending registration. For an existing Session, the HTML client queries Runtime truth on selection/reconnect, stores no grant locally, requires confirmation before Allow All, shows a persistent warning while elevated, and can revoke to Manual for future calls.

A successful `create_session` registers the creating client in that Session's
audience. Other existing Sessions require `subscribe_session` before
`run_turn`. The relationship is many-to-many: one logical `clientId` may work
in multiple Sessions concurrently, and one Session may have multiple connected clients.
The Channel maintains forward and reverse audience maps so disconnect cleanup
is proportional to that client's sessions. The bundled reference client keeps
independent in-memory draft, attachment, Turn, Approval, permission, and
waiting state for each Session, so switching the visible Session does not
cancel or hide another Session's active work. This state is page-local and is
not replayed after a refresh or reconnect. A non-empty focused Session remains
send-disabled until its subscription acknowledgement succeeds.

Pending Approval data is recovered separately: the bundled clients fetch the
Session list and full locally acceptable pending collection after handshake
and reconnect, then every 10 seconds while connected. Each query has 8-second
timeout recovery, retains last-successful data on error, and is deduplicated.
Refreshing does not close menus, switch Sessions, reload History, or interrupt
composition. Session switching loads History and filters the local collection;
Session indicators derive from that collection, not a shared Runtime flag.
Realtime request/closure updates reconcile by Approval ID and exact
Session/Turn/Call identity even when historical Tool cards are not loaded.
Manual and `run_end` list refresh are removed; `run_end` History refresh stays.
This polling policy is bundled chat UX, not a Channel-wide requirement.
Page-local system/error bubbles (including aborted, call-limit, and compaction
notices) are transient. New user or assistant content, a new Turn, or a Tool
result clears them only in that Session; persisted History is unchanged.
During active/pending Turns, History and realtime content are reconciled by
messageId within the source Session, not by equal text or streamed prefixes.
Committed message bodies/Thinking replace their live duplicates; Tool
Call/execution identities retain later status and Approval overlays.
Uncommitted messages remain visible. Legacy records without identities are
not assigned fabricated mappings. Retained descendant records are projected
by source before merging.

Tool group titles are deterministic English operation counts, capped at three
known categories plus other operations, without a repeated total-count badge.
Single Tool titles select the meaningful object or range; Task shows a separate
Agent-type label and description. Titles keep the same compact width when open
or closed, and aborted badges are amber rather than success green. Current
formatting lives in the client
[tool-presentation.ts](../../extensions/websocket-channel/client/src/client/tool-presentation.ts);
durable rules are in the
[Channel Specification](../specifications/channel.md#bundled-websocket-tool-readability).
These projections do not change execution, History identity, or folding.

Terminal Root takeover requires an actual Root terminal event followed by a
fresh History response with all descendant scopes converged; Child run_end or
an earlier in-flight snapshot cannot retire the Root. Queued latest refreshes
drain after either History success or error. Complete-Turn pages remain intact,
may exceed the requested threshold, and loading older Turns preserves the
reading anchor.
Stop/Steer presentation derives from the Session's active Turn ID, set by
`run_start` and cleared only by matching `run_end` or Turn error. Sending uses
a separate local in-flight flag cleared by the originating Client's echoed
`user_message`, start, or send failure; queued cancellation does not clear a
running Turn. Disconnect clears both. Ordinary content does not infer running
state, and missed-start recovery remains outside this Client behavior.

A newer socket using the same `clientId` supersedes and closes the old socket;
the old socket's late close cannot remove the replacement. Approval is no
longer indexed or authorized by Origin Client. Authenticated Clients submit
decisions for canonical Runtime validation; a different Client in the eligible
Channel may decide the same request. Disconnect only cleans transport/audience
state and leaves Runtime pending requests intact.

`get_session_approvals { requestId, sessionId? }` returns
`session_approvals { requestId, sessionId?, approvals }`, using the same public
views as live delivery, without Origin fields or original Tool input. Errors use a correlated `session_approvals_error`. Supplied Session
validation precedes a synchronous snapshot read/send. Realtime
`approval_requested` retains existing Session audience routing.
`approval_closed` contains only `type`, request `id` and native `result`, and
broadcasts to all bound Clients so queried but unopened Sessions also receive
closure. Clients retain per-request correlation and multiple requests per Tool;
a Tool terminal never fabricates an approval result or replaces its original
input. User approval uses source `user`; Session policy approval uses
`session_allow_all`. No additional canonical Channel registry or notification
subsystem is introduced.

For the queued terminal event
whose canonical `AgentEvent` has no Session ID, the Channel resolves the
Session from `originMessageId` and adds that Session correlation to the
WebSocket payload.

Runtime Model Resolution errors retain their category. The HTML client refreshes the Catalog after an unavailable exact selection and requires explicit reselection; it does not substitute a model or resubmit the failed Turn. WebSocket Abort completion remains visible through correlated Turn events.

## 8. Runtime composition

Runtime creates and starts candidate Channel instances before publication, binds the Runtime host and capabilities before readiness, and keeps ingress closed until publication. Candidate create/start failure rolls back all sibling Channels in that Unit. Root Turn trees retain their captured generation's Channel bindings; reload does not reroute in-flight events to newer instances. `waitForChannelCompletion(id)` exposes terminal Channel completion.

Standalone supplies no Host-local Channel by default and supplies only the CLI
Unit when `--cli` is present. WebSocket is loaded only through generic
Extension Acquisition after an explicit `extensions.entries.websocket-channel`
entry. The Host does not import or identify that Extension. The global Agent
configuration has no general Channel-selection namespace.

## 9. Evidence

| Kind | Evidence |
|---|---|
| Source | [Core Channel types](../../src/core/channel/types.ts), [Runtime intake](../../src/runtime/RuntimeApp.ts), [WebSocket Extension](../../extensions/websocket-channel/WebSocketChannel.ts), [Bundled client](../../extensions/websocket-channel/client/src/App.vue) |
| Tests | [Runtime intake tests](../../src/runtime/RuntimeApp.intake.test.ts), [WebSocket Extension tests](../../extensions/websocket-channel/WebSocketChannel.test.ts), [Client core tests](../../extensions/websocket-channel/client/src/client/client-core.test.ts) |
| Controlling authority | [Channel Specification](../specifications/channel.md), [ADR-020: Session-addressed Presentation Subscription and Ephemeral Child Observation](../decisions/adr-020-session-addressed-presentation-subscription-and-ephemeral-child-observation.md), [Approval Lifecycle Specification](../specifications/approval-lifecycle.md), [Multi-client User Messages Specification](../specifications/multi-client-user-messages.md) |
