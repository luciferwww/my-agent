# Deferred Subagent Evolution

> Status: Deferred — frozen and non-authorizing
> Owner: Project owner
> Activation: A future accepted post-Foundation Plan/Specification must explicitly supersede this input

## Retained direction

This input originated with the blocking Subagent-as-Tool model. Independent
sibling calls, in-Turn supervision and Child observation/retention have since
been delivered; they are not outstanding work. The remaining option is an
explicit manager-coordinated batch/scope, not another Tool execution framework.
Retain real Parent identity, Runtime-owned tree/generation/Abort lifecycle,
isolated Child Sessions/Models, canonical Tool results, bounded ownership and
explicit event correlation.

A future design may evaluate bounded sibling parallelism and manager coordination. It must first define admission, cancellation, Usage/error aggregation, event ordering, Session ownership, limits/backpressure, Shutdown convergence, and interaction/approval routing.

Retained constraints from the retired Child design: raw Child history and Tool
content must not leak into Parent context; bounded terminal results/artifact
references are distinct from user-visible observation. A future batch must
define deterministic aggregation, shared-workspace conflicts and cancellation
before adding collect-all/fail-fast choices. Direct steering of a running Child,
multi-Turn execution, restart recovery, teams and tree-wide budgets remain
separate options, not prerequisites for current sibling concurrency.

## Not authorized

No implementation, detached/background execution, handoff/team semantics,
cross-Turn jobs, shared workspace redesign, scheduler, broad concurrency or
reuse of obsolete Child paths is authorized. Current behavior remains owned by
[Subagent](../specifications/subagent.md),
[Tools and Hooks](../specifications/tools-and-hooks.md) and
[Subagent Model Resolution](../specifications/subagent-model-resolution.md).

## Activation gate

Revalidate against current Runtime composition, Tool ordering, Provider limits, and Subagent tests; choose one explicit concurrency model; produce acceptance and rollback criteria; then obtain project-owner acceptance through [Development Workflow](../governance/development-workflow.md).
