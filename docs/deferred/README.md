# Deferred Inputs

> Status: Deferred Input Index — non-authorizing
> Authority: Non-authorizing

Deferred documents preserve bounded options and constraints that are not approved work. They cannot override Current Architecture, Decisions, stable Specifications, or an active accepted Change.

Activation requires a new owner-accepted Plan/Specification that revalidates the proposal against current facts and explicitly supersedes the deferred input.

- [Subagent Evolution](subagent-evolution.md)
- [Subagent Concurrency](subagent-concurrency.md)

## Retained research options

The options below replace the unaccepted parts of the retired research drafts.
They are a bounded reference, not a delivery backlog, accepted design, promise
to implement, or authorization to resume experiments. Revalidate each selected
option against current source and authority before preparing a new Change.
Delivered Session identity, Settings, Skills, asynchronous Tools, Child
observation/retention, Approval and Thinking controls are not pending work.

### Automation

- Separate persistent Job intent from occurrence-specific Run state and from
  the private Session message scheduler. A candidate firing starts a fresh
  top-level Session using the shared Agent registry; it is not a Child or a new
  Agent kind. Job edits must not mutate an admitted Run.
- Atomically admit at most one Run identity per job/occurrence and advance the
  schedule; reread persisted state after timer wakeup. Overlap, missed runs,
  timezone/DST, one-shot retention and Host residency still need decisions.
  Do not replay interrupted side effects or claim external exactly-once.
- Reuse current Tool policy, Sandbox and call-specific Approval. Approval
  cannot override deny; waiting remains nonterminal. Reuse existing
  Session-addressed query/observation rather than inventing a second pending
  registry, global inbox or shared Session attention field.
- First consider `run now` and `at`; recurring schedules, notifications,
  webhooks, continued Sessions and cross-restart execution recovery require
  separately accepted scope. Process-local pending calls do not resume.

### Host-coordinated restart

Settings persistence and manual restart guidance are delivered. A future
restart action would need Host-owned admission/draining, closure of the old
Runtime, fresh configuration loading, reconnect and explicit startup-failure
handling. Dismissing a notice must not mark saved-but-inactive settings active;
dynamic-apply failure must not silently become a restart fallback.

### Special Markdown rendering

Retain the KaTeX reuse plus Mermaid option, not a general rendering framework:
explicitly closed syntax renders during streaming; incomplete syntax remains
source even at terminal. Keep instance identity separate from a bounded result
cache key; preserve raw Markdown and reject stale asynchronous results after
source/theme/Session changes. Formulas must not wait behind diagram layout.
Mermaid would be a locally bundled, lazily loaded official dependency, not a
CDN/service. Version/API, nested fence detection, SVG/config safety, external
resource blocking, queue/complexity limits, DOM IDs, scrolling and packaging
remain unverified. Promise timeout is not cancellation of synchronous layout.

### Default behavior and capability-specific Tool instructions

Extend the existing Builder only if behavior evaluation justifies it.
Runtime should select maintained instructions using trusted current-Turn
contribution identity/capabilities, not arbitrary matching Tool names.
Keep deterministic composition, Root/Child visibility and generation capture;
do not persist generated instructions as user facts or overwrite user files.
`none` remains empty; changing `minimal` requires an explicit behavior decision.
Tool descriptions must agree with guidance. External text, insertion order and
Prompt claims cannot grant policy/Approval/OS permissions. No parallel Prompt
framework, automatic Extension system injection or per-loop reminder is implied.

### Web transport alternatives

REST management plus retained Chat WebSocket, and HTTP commands plus SSE
replacing Chat WebSocket, are different unaccepted alternatives, not one plan.
Keep one Runtime/application fact owner. Before either migration, define
principal/capability checks, Origin/CSRF/CORS, mutation ordering/idempotency,
bounded snapshot/delta gap recovery, slow-client behavior and old-path removal.
Do not treat EventSource reconnect as execution recovery or infer universal
lower overhead from transport names. A dedicated observation socket is optional;
disconnect/unsubscribe must not implicitly cancel execution.

### Browser tools

A possible first integration is an Extension-private Playwright adapter,
not another Agent loop or a universal MCP framework. Limit it to navigation,
fresh structural snapshots, restricted actions, bounded condition waits and
close; isolate temporary BrowserContexts by Session, serialize actions and
release resources on Abort/stop. Old refs must be invalidated after changes.
Arbitrary JS, credential/profile import, uploads/downloads and private-network
access are not implied. Origin/network enforcement and side-effect Approval
need explicit design; browser subprocesses are not a Sandbox.

### Infrastructure boundaries

The Settings/scheduler/layout extractions have delivered owners. The remaining
option is evidence-driven Memory adapter composition with one lifecycle owner.
Do not infer a full Core/Session/Media rewrite, one Port per filesystem call,
shared-types dumping ground or extra forwarding layers from an old directory
proposal. Revalidate actual dependencies and benefit before any extraction.

### Anthropic Thinking replay

Chat/Responses capture and generation controls are delivered. Anthropic
thinking/signature/redacted replay remains a separate option: preserve the
entire applicable Tool loop, distinguish wire/source compatibility from local
identity, and verify any model-specific system/tools/messages prefix rule.
Synthetic replay and local hashes prove neither signatures nor upstream
acceptance. The strict-prefix prototype is not a universal persistence contract.

### Sandbox extensions

Current Windows/Linux behavior belongs to
[Sandbox Execution](../specifications/sandbox-execution.md). Removing explicit
System32 reads, PATH discovery, a default cwd, new executable layouts, macOS or
alternative isolation backends require their own demonstrated need and target
validation. Do not widen grants, infer OS ACLs as configured deny, or present
software path checks as kernel enforcement. The old single-machine System32
comparison is not grounds to remove the grant without new target validation.

## Provenance

External source reviews and old local observations are no longer maintained as
a separate collection. Full historical drafts remain in commit
`89777ae307d9848711a88a9cf432021d804006ce`, under its former
`docs/research/` tree. Use `git show <commit>:<old-path>` when an original
discussion is genuinely needed; do not restore obsolete drafts as current rules.
