# Sandbox Runtime Hot Toggle Spike

> Status: Completed. Spike Spec; executed with owner authorization on 2026-12-14.
> Date: 2026-12-14
> Owner: Project owner
> Decision unlocked: whether `agents.sandbox` enable/disable can apply without a Host restart, and whether the `FilesystemPlan` switches immediately or at a Turn boundary.
> Outcome: hypothesis holds — see [Spike Results](spike-results.md). The reference-swap design is recommended with a Root Turn boundary for the plan.

The owner answered the three semantic questions raised by the research on
2026-12-14:

- **Session modes on disable.** Live `smart` and `allow_all` Sessions revert to
  `manual`.
- **Issued evaluations and pending approvals.** Unchanged. They keep running
  under the sandbox runtime they were issued with.
- **`FilesystemPlan` timing.** Immediate application is preferred; applying it
  at a Turn boundary like the other hot settings is an acceptable fallback.

## Decision question

Can one live Runtime turn the applied Sandbox on or off without a Host restart,
while every already admitted Turn and every already delivered approval keeps the
Sandbox policy it started with?

Today the contract forbids it: [sandbox-execution.md](../../../specifications/sandbox-execution.md)
states `agents.sandbox` is "global, file-backed and startup-only", passes
"immutable startup facts", and requires that "edits require a Host restart;
running commands retain their original policy; Settings section saves preserve
the value without applying it live".

## Falsifiable hypothesis

One frozen `SandboxRuntime` value — normalized config, `FilesystemPlan`,
`CommandRunner`, dependency reads and the shared Exec temporary directory — can
be published through a single reference swap at a Root Turn boundary, with:

1. no registry generation change, and
2. no re-admission of already running Turns.

If a probe shows that `exec` or the file tools cannot read the swapped reference
without recreating their registry unit, the hypothesis is false and the
alternative is a re-published `builtin-environment` candidate through
[RuntimeCompositionControl](../../../specifications/runtime-composition.md).

## Scope and non-goals

In scope:

- Turning an applied Sandbox on while the Runtime is idle, and turning it off.
- Reading the swapped facts per Root Turn by `exec`, the host file tools, the
  approval filesystem check, the Session files grant and the Smart Reviewer
  inputs.
- Mapping the outcome to the `agents:sandbox` Settings section status instead of
  the current startup-difference `restartRequired` marker.
- Reverting live `smart`/`allow_all` Sessions to `manual` on disable, and
  leaving issued evaluations and pending approvals untouched.

Out of scope:

- Any MXC SDK, bubblewrap, Node or Host capability change.
- Extension, Memory or LLM enablement toggles.
- Rewriting a system prompt mid-Turn, or changing how Running commands behave.
- Client redesign; only status wording and any required control state.
- Production dependency installation or credential access during the Spike.

## Method

Admitted code paths to prove, in a throwaway workspace with a synthetic agent
home:

- **P1 — disable while idle.** Start with the Sandbox applied, disable it, and
  show that a new Root Turn runs `exec` host-direct, loses the Session files
  relative root and reports no `exec-temp` grant, while the previous Turn kept
  its sandboxed facts.
- **P2 — enable while idle on Windows.** Start host-direct, enable at runtime,
  and show that a new Root Turn runs `exec` under MXC BaseContainer and that a
  configured deny path is rejected at creation time.
- **P3 — enable while idle on Linux.** Same as P2 under WSL bubblewrap,
  including one failure probe where a required helper is unavailable, to prove
  the Runtime fails explicitly instead of falling back to host-direct.
- **P4 — in-flight Turn and pending approval.** Toggle during a Turn that has an
  approved command pending, and confirm the issued approval resolves under the
  old runtime while the next Root Turn uses the new one.
- **P5 — `FilesystemPlan` timing.** Apply the swap immediately rather than at a
  Turn boundary and record what the same Turn then observes, to settle the
  third owner question with evidence instead of argument.

## Required evidence

- The `exec` result of each probe, with the native backend actually in use
  (probe marker, not a claim), and the deny-path rejection behaviour.
- The `FilesystemPlan` in effect per tool call, including the Session files grant
  and the shared Exec temporary directory.
- The Settings section status for a successful swap, a rejected swap (unknown
  or unavailable Host capability) and a reverted value.
- For P5, the exact divergence between the system prompt facts built at
  admission ([RuntimeApp.ts](../../../../src/runtime/RuntimeApp.ts) builds
  `hostTempDirectory` and `execTempDirectory` into the prompt once per Turn) and
  the facts a later tool call would use under immediate application.

## Success, failure, and stop conditions

Success requires P1 to P4 with every already admitted Turn and every pending
approval unchanged, plus explicit failure (never host-direct fallback) when the
Host cannot satisfy an enable request.

Failure is a probe that cannot avoid recreating the registry unit, or that lets
an admitted Turn observe two different sandbox policies.

Stop immediately on any probe that changes the policy of a command that already
started, or that requires running without the configured containment.

## Constraints and safety

- No production code or dependency change is authorized by this document; the
  owner must authorize the experiment first.
- Probes run in an independent temporary workspace with a synthetic agent home;
  no real project data or credentials.
- Keep the existing Host-Capability checks: an enable that the Host cannot
  satisfy must fail, never degrade to host-direct execution.
- Running commands keep their original policy; a disable must not abort them
  silently as a side effect of publication.

## Deliverables

- [Spike Results](spike-results.md) after execution, including the P5 finding.
- A recommendation on the third owner question: immediate or Turn-boundary
  `FilesystemPlan` application.
- If successful, the shape of an Architecture Slice: the `SandboxRuntime`
  reference, the Settings application path, the Session-mode revert, the
  contract revisions this needs in
  [sandbox-execution.md](../../../specifications/sandbox-execution.md),
  [runtime-composition.md](../../../specifications/runtime-composition.md) and
  [approval-lifecycle.md](../../../specifications/approval-lifecycle.md), and
  the affected ADRs.

## Sources

- [Sandbox Execution](../../../specifications/sandbox-execution.md) — startup-only
  facts, backend availability, Host file-tool policy.
- [Runtime Composition](../../../specifications/runtime-composition.md) —
  generation capture, reload and retirement.
- [Agent Management](../../../specifications/agent-management.md) — the
  reference-switch pattern and subsequent-Turn application already used for
  Agent policy.
- [Approval Lifecycle](../../../specifications/approval-lifecycle.md) — modes
  that require the applied Sandbox, pending-entry settlement.
- [runtime-builder.ts](../../../../src/runtime/composition/runtime-builder.ts) —
  the startup facts this Spike wants to make swappable.
