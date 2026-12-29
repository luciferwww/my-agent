# Remove Model-Call Limit Plan

> Status: Proposed
> Date: 2026-12-27
> Owner: Project owner
> Type: Small cross-cutting Change
> Decision: [ADR-041](../../../decisions/adr-041-remove-model-call-count-limit.md) (Proposed)
> Specification: [specification.md](specification.md) (Draft)
> Related but independent: [Tool Yield and Cancellation](../../archive/tool-yield-and-cancellation/plan.md) (Archived)
> Authorization: None. This Plan does not authorize code, lint, build or test changes until the owner accepts it and releases implementation.

## 1. Outcome

`agents.maxLlmCallsPerTurn` and the internal Model-call quota/reserve mechanism
no longer exist. Setting the old configuration key gives an explicit error
naming it instead of silently becoming unlimited. No new Run emits the
`max_llm_calls` stop reason, Assistant tag, synthetic Tool result or Child
outcome. Historical records with those values remain readable and inert.
Runner, Delegation, `task`, Settings and WebSocket client each lose only the
plumbing for this removed option.

## 2. Evidence and scope

The setting is not localized: configuration types/loader/editor map it,
Runtime bootstrap and policy state capture it, `RuntimeApp` passes
`maxLlmCalls` to Runner, Subagent request/prepare forward it, and `task`
renders `max_llm_calls`. `AgentRunner` references it in pre-call stopping,
completion-reserve state, optional-image retry refusal, Tool-batch denial,
steering eligibility and orphan repair; Session types/validation and store
accept historical `max_llm_calls` tags/outcomes. Channel client renders and
edits the setting, CLI renders the stop notice, and stable authority docs name
it. A UI-only deletion would leave a hidden quota and stale APIs; keeping a
no-op alias would silently change user-facing behavior. This Change removes
the whole active feature; only read tolerance stays.

Out of scope: Tool Yield, cancellation, approval, Provider token limits,
Compaction budgets, Subagent depth limits, wall-clock/Turn deadlines, any
replacement cost/quota/rate policy or migrating user files.

## 3. Slices and exit criteria

All work is one small Change; slices may be combined in one implementation
commit only if the owner requests it. They are ordered to keep compilable steps.

### RML-1 — Configuration and settings surface

- Remove the setting from `src/platform/config/types.ts`, loader mapping and
  validation paths, editor mapping/deletion, `RunnerConfig` type/validator and
  defaults, Runtime agent execution policy state/projection/bootstrap fields.
- Reject a document containing `agents.maxLlmCallsPerTurn` with a clear
  field-specific error on load and Settings save; do not rewrite or ignore.
  Keep rejection for former invalid values unnecessary beyond naming removal.
  Other unknown-field handling is unchanged.
- Remove the setting from Runtime Settings views, WebSocket server Settings
  policy validation/typing, client `settings.ts`, `SettingsPanel.vue` and
  related server/client tests. Saving other settings no longer includes it.
- Update `README.md` and `config.json.example` only in approved delivery.
- Exit criteria: targeted loader/editor/client/server tests prove absent is
  valid, present always gives the removed-field error and file bytes stay
  unchanged, other settings still save; no active type/UI references remain.

### RML-2 — Runtime, Subagent and task plumbing

- Remove `RunParams.maxLlmCalls` and the optional per-run argument from
  `RuntimeApp`, runtime types, Subagent request/prepared fields and policy
  forwarding (`SubagentExecutor`, `subagent-orchestration`, task dependency
  forwarding). Runtime and Child runs have no max-count argument.
- Remove `max_llm_calls` from active `task` terminal outcome mapping and
  Parent-facing failure notice/comment. Child ok/error/aborted reporting and
  partial-text behavior for other outcomes stay unchanged.
- Exit criteria: typed compile (at approved gate) shows no producer/forwarding
  references; focused Runtime/Subagent/task tests assert no max field is passed
  and ordinary Child outcomes/text still surface; no `max_llm_calls` result can
  be produced by new delegation.

### RML-3 — Runner quota, reserve and recovery

- Delete quota-only branches/state in `AgentRunner`: pre-call cap checks,
  `completionReserveHeld`, `nextCallConsumesReserve`, `lacksCompletionReserve`,
  reserved final Tool-batch unavailable path and quota-gated steering
  conditions. Keep normal completion, Tool wait/steering boundaries, Abort,
  errors and Model invocation behavior unchanged.
- Optional-history-image overflow retry proceeds once under existing
  suppression of optional images; remove only the quota-based "no retry call
  remains" failure. Do not add a new retry count or fallback policy here.
- Do not emit `turnStopReason: 'max_llm_calls'` or stopReason
  `'max_llm_calls'` for new work. Keep a clearly named legacy repair path for a
  historical Assistant already tagged `turnStopReason:'max_llm_calls'` whose
  Tool Results are missing: pair with neutral interrupted/legacy error content
  and leave old metadata unchanged; never start orphaned Tools. Update or
  remove old cap tests and add regression tests for continued Tool rounds,
  normal stop, Abort, optional-image retry and orphan repair.
- Exit criteria: focused Runner tests prove no finite cutoff persists after
  many rounds, a Tool batch is admitted normally with no reserve state, Abort
  and usage accounting unchanged, retry occurs without quota error, historical
  repair pairs each orphan once; `AgentRunner` has no active budget logic.

### RML-4 — Persisted read tolerance, docs and validation

- Keep Session/shared Transcript validators accepting historical
  `turnStopReason:'max_llm_calls'` only on an Assistant message and historical
  `subagent_end.outcome:'max_llm_calls'` where already accepted. Keep store
  field allowance; remove active unions/helpers only where no validator needs
  them. Add tests that old stored records load and new runs cannot write them.
- Channel/CLI presentation may retain read-only handling of historical
  `max_llm_calls` if required to display old records; remove active Settings
  controls/notices for new outcomes and tests that require their production.
- After approved delivery, update owning authority: Configuration schema and
  UI descriptions, Runner Turn Flow (remove quota/reserve section), Subagent
  terminal outcomes, agent-management Settings fields, architecture Runner,
  Runtime, configuration, Channels, README/config example, and ADR-018
  amendment reference. Accepted ADR history is not rewritten beyond explicit
  amendment notation owned by ADR-041.
- Validation at owner-released gate: focused tests above; WebSocket client
  settings tests and build/typecheck for changed workspace; `npm run lint`;
  affected/full unit suites; relevant Host/Runtime integration tests; targeted
  `rg` confirms only historical read-only, docs-amendment and archived hits
  remain. No code validation is performed for this Draft.

## 4. Risks and controls

- **Silent unlimited behavior from old files:** explicit load/save error and
  no-rewrite tests.
- **Hidden quota residue:** search after implementation for both config and
  internal names, including extensions; no alias or fallback count.
- **Runner behavior drift while deleting branches:** keep changes scoped to
  quota predicates/state; normal Tool batching, steering and Abort tests stay
  green. Do not fold optional-image selection into this Change.
- **Stranded old Sessions:** retain read-only tags/outcomes and orphan repair;
  no rewrite.
- **Scope collision with Tool Yield:** no technical dependency; either Change
  may be accepted or delivered independently. If both are implemented at once,
  coordinate edits to shared Runner code as a merge convenience, not a gate.

## 5. Readiness

Ready for owner decision: both affected contracts and all known surfaces are
identified, no unknown external dependency. Not authorized until statuses are
changed by owner approval and implementation gate is released.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
