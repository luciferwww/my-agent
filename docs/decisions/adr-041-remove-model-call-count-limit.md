# ADR-041: Remove the Model-Call Count Limit

> Status: Proposed
> Decision date: 2026-12-27
> Owner: Project owner
> Related Plan/Specification: [Remove Model-Call Limit Plan](../changes/active/remove-model-call-limit/plan.md), [Remove Model-Call Limit Specification](../changes/active/remove-model-call-limit/specification.md)
> Amends [ADR-018](adr-018-unified-async-tool-execution-and-completion-delivery.md) decisions 36 and 44 only

## Context

`agents.maxLlmCallsPerTurn` is an optional global positive integer applied
independently to every Root and Child Turn. Runtime also accepts an internal
per-Run `maxLlmCalls`, Subagent delegation forwards `maxLlmCallsPerTurn`, and
the implementation counts Model calls, holds one call in reserve for the final
Tool batch completion, truncates returned Tool use into `max_llm_calls`, and
routes a Child outcome with the same name through `task` and presentation.

The setting is unrelated to Tool supervision, Yield, cancellation or approval.
It has its own configuration, UI, Runner branching, delegation plumbing,
terminal result and documentation. It also makes a silent background Tool's
useful work compete with a per-Turn call count for no safety benefit. Keeping
it would force unrelated edits in the Tool Yield Change, and leaving it in
place has a real cost only if any owner depends on it.

The owner decided to propose removing the limit completely instead of
deprecating it indefinitely or migrating it. This ADR is separate from the
Proposed Tool Yield and Cancellation decision (ADR-040). Neither Change is a
prerequisite or acceptance gate for the other; if both are implemented at once,
coordinate edits to shared Runner code as a merge convenience.

## Decision drivers

- One behavior for every Model call: no per-Turn numeric cutoff or completion
  reserve; normal stopping, Abort, deadline and errors remain.
- Remove the entire vertical for the setting, not just its UI.
- No silent reinterpretation: old config and old transcripts are deliberate
  compatibility cases.
- Small independent Change with focused validation.

## Options considered

1. **Keep the setting and hide it in Yield work.** Rejected: unrelated control
   path and tests would remain coupled to Runner/Tool call counts.
2. **Keep a no-op compatibility alias or silently ignore it.** Rejected:
   silently changes a user-visible limit to unlimited without telling the owner
   and leaves misleading configuration. Aliasing it to a different limit would
   silently change its meaning.
3. **Remove configuration, internal API and produced outcomes together, with
   explicit legacy rejection/tolerance.** Selected.

## Decision

1. Remove `agents.maxLlmCallsPerTurn` from the configuration schema, defaults,
   loader/editor path, Settings `agents:execution` views and client controls,
   Runtime bootstrap/policy state, and examples. No replacement setting,
   environment override or default finite cap is introduced.
2. A configuration document that still contains
   `agents.maxLlmCallsPerTurn` is rejected for that field on load and Settings
   save with a clear error naming `agents.maxLlmCallsPerTurn` and stating that
   it was removed and must be deleted. No automatic rewrite, silent ignore or
   alias is permitted. An absent field is valid. Existing unknown-field rules
   otherwise remain unchanged.
3. Remove internal inputs and plumbing: `RunParams.maxLlmCalls`,
   `RunTurnParams.maxLlmCalls` / any equivalent reservation argument,
   `SubagentExecutionRequest.maxLlmCallsPerTurn`, dependency/policy fields and
   forwarding from Runtime, SubagentExecutor, task delegation or policy state.
   Agent runs are bounded by existing normal Model completion, Abort, total
   Tool deadline and error semantics, not by a hidden numeric Model-call cap.
4. Remove quota-only Runner state and branches: `maxLlmCalls` pre-call checks,
   completion-reserve tracking (`completionReserveHeld`,
   `nextCallConsumesReserve`), the reserved-final-call Tool denial path, the
   optional-image overflow retry's no-call-remaining rejection, and quota-based
   steering eligibility. The optional-image retry still omits history images
   and retries once under existing overflow handling; normal Tool batches and
   steering continue under existing boundaries.
5. No new run will produce `stopReason: 'max_llm_calls'`,
   `turnStopReason: 'max_llm_calls'`, synthetic "Model call limit" Tool results
   or a Child `max_llm_calls` outcome. Remove the Child outcome branch and
   Parent-facing notice from `task`; Child completion/reporting still returns
   ordinary ok/error/aborted results.
6. Historical persisted Assistant messages carrying
   `turnStopReason: 'max_llm_calls'` and historical subagent terminal
   outcomes named `max_llm_calls` remain readable without rewriting. The
   recorded field is inert historical metadata and never imposes a limit or
   affects a later run. Existing orphan Tool Call repair must still repair a
   historical tagged Assistant that lacks its paired Tool Results, producing a
   neutral/legacy interrupted pairing rather than stranding the Session or
   executing the orphaned call. No new message receives this tag.
7. Stable authority documents that own the runner, configuration/subagent
   specifications and Channel/UI descriptions are amended after approved
   implementation; accepted ADR-018 is amended only as recorded above.

## Consequences

### Positive

- Removes one cross-cutting option across platform, Runtime, Runner,
  Subagent and client; Runner no longer reserves or denies a final Tool batch
  or throttles steering by a numeric call budget.
- Root work that continues across Turns has no unrelated per-Turn Model-call
  cutoff.
- The Tool Yield Change can alter Tool lifetime without also changing budget
  semantics.

### Negative

- A Root or Child Agent can make more Model calls in a Turn until it stops or
  is aborted/fails; cost or loop bounds previously supplied only by this
  setting disappear. Users relying on it need an explicit future feature if
  another bounded-work policy is justified; none is smuggled in here.
- Existing config files containing the setting fail validation until the key
  is removed; this is intentional and visible.
- Historical Transcripts/outcomes must retain read-only tolerance and tests;
  `task` result shapes lose one failure case.

## Validation

On approved implementation: focused configuration loader/editor and Settings
save tests for present/absent/invalid old values with no file rewrite;
policy/bootstrap absence; Runner tests that repeated Model/Tool rounds and
optional-image retry no longer stop due to a call cap, Abort and normal
completion unchanged; Subagent/task tests for no max field/outcome and
unchanged ok/error/aborted results; transcript legacy tag/subagent outcome
read tolerance and historical orphan repair; client settings panel no field;
then lint and affected/full suites per Plan. No real Provider call is required.

## Migration and rollback

- User action: delete `agents.maxLlmCallsPerTurn` from existing configuration;
  loader/Settings error gives the field path. No silent migration is added.
- Historical records unchanged. No database/file migration or schema bump.
- Before release, reverting restores the setting and Runner reserve path; no
  persisted format changed. After release, restoring the old limit would need
  a new decision; old Transcript tags are not a reason to restore it.
- Acceptance of ADR-040 is not implied or required to implement this Change.
- ADR-018 decisions 36 (Model-call reserve) and 44 (`max_llm_calls`
  final-batch result policy) are removed by this ADR; Provider
  pairing, unified Tool execution and all unrelated decisions remain.

## Follow-up

- [Plan](../changes/active/remove-model-call-limit/plan.md) and
  [Specification](../changes/active/remove-model-call-limit/specification.md)
  own delivery, validation and authority updates. No alternate cost policy is
  proposed here.

Process authority: [Development Workflow](../governance/development-workflow.md).
