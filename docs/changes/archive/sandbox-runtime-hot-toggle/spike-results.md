# Sandbox Runtime Hot Toggle Spike Results

> Status: Completed
> Date: 2026-12-14
> Owner: Project owner
> Execution authorization: owner authorized the Spike experiment on 2026-12-14
> Decision unlocked: [Spike Specification](spike-specification.md) — whether the applied Sandbox can be toggled without a Host restart, and whether the `FilesystemPlan` switches immediately or at a Turn boundary

Verdict: **the hypothesis holds for the Exec and policy layer.** One process can
build a sandboxed runtime, run under it, switch to host-direct execution, build a
second independent sandboxed runtime, and keep the first one usable — with no
registry generation and no restart. The `FilesystemPlan` should switch at a Root
Turn boundary; the P5 probe shows the alternative contradicts the system prompt
already sent for the current Turn.

## Method

A temporary integration probe (not committed) ran on Windows and under WSL
Ubuntu 24.04 through the real `createMxcCommandRunner`, `createFilesystemPlan`
and `createExecTool` entry points, in a throwaway workspace with a synthetic
Agent Home. It built each runtime twice in the same process and interleaved a
host-direct instance, then read the plan-time facts that the system prompt
consumes.

Producing commands were plain `node -e` one-liners running under the native
backend, so the observed denial is the containment's, not a parser's.

## Recorded evidence

| Probe | Windows (MXC BaseContainer) | WSL Ubuntu 24.04 (bubblewrap) |
| --- | --- | --- |
| First runner creation | 92–120 ms | 854–872 ms |
| Second runner creation, same process | 3–4 ms | 17–19 ms |
| Write into a configured deny path, sandboxed | Failed (`EPERM` in the child) | Failed |
| Write into a configured grant, sandboxed | Success | Success |
| Same deny path, host-direct instance in the same process | Success | Success |
| Read the deny path under the second sandboxed runtime | Failed | Failed |
| First sandboxed runtime still usable after the second exists | Success | Success |
| `FilesystemPlan` identical across the two builds | Yes | Yes |
| Enable the Host cannot satisfy (Linux `outbound-and-loopback`) | n/a — mode is Windows-only | Rejected at runner creation, no host-direct fallback |
| `createFilesystemPlan(enabled)` vs `(disabled)` | Defined vs `undefined` | Same |
| Host temp writable under the enabled plan | `false` | `false` |

## Findings

1. **The runtime is fully parameterized, not global.** Two independent runtimes
   coexist in one process; the older one keeps working after the newer is
   created. Nothing in the Exec layer requires a registry generation change or a
   restart, which answers the hypothesis' first half in favour of the reference
   swap over re-publishing `builtin-environment`.
2. **Repeatability is real but the first enable is not free.** The native SDK
   and host probe cost 92–120 ms on Windows and 854–872 ms on Linux, then drop
   to single-digit milliseconds. A Settings save can therefore prepare the
   runtime synchronously enough to report a truthful result, but Linux needs a
   visible pending state rather than an instant toggle.
3. **Failure is explicit.** An unsupported configuration fails at creation. There
   is no path that silently degrades to host-direct execution, which keeps the
   existing contract.
4. **`FilesystemPlan` should switch at a Turn boundary.** The plan decides
   `hostTempDirectory` and the shared Exec temporary grant, and both are baked
   into the system prompt at Turn admission. Applying a new plan mid-Turn would
   have the prompt describe host-direct execution while the next tool call runs
   contained — a divergence no client can display coherently. The plan is
   therefore part of the same Turn-captured runtime as the rest of the policy.
5. **Already issued decisions stay valid.** Because nothing global changes when a
   runtime is published, an admitted Turn or a delivered approval keeps the
   runtime object it captured, which is exactly the owner's decision that issued
   evaluations and pending approvals stay unchanged.

## Limits

- The probe exercised the Exec/policy layer directly, not a live Runtime with
  Sessions, Settings and channels. Wiring the reference into `RuntimeApp`, the
  approval filesystem check and the Settings application path remains delivery
  work, with its own tests.
- No probe covered a Settings save rollback, channel-visible status wording, the
  declared-mode fold, or the native backend under long-lived concurrency.
- Timing numbers are single-host observations, not a latency budget.

## Recommendation

Proceed with an Architecture Slice using the reference-swap design:

- one frozen `SandboxRuntime` value published by a reference switch, captured per
  Root Turn like `AgentPolicyState`;
- enable prepares dependency reads, the eligible host `PATH` reads, the shared Exec
  temporary directory, the plan and the runner before publishing, and reports
  failure without changing the applied runtime;
- disable publishes a disabled generation; the folded effective mode reads
  `manual` for new Turns, while admitted Turns keep the generation and mode they
  captured, so no Session state is rewritten;
- contract revisions in [sandbox-execution.md](../../../specifications/sandbox-execution.md)
  (startup-only wording, publication and capture, mode/prerequisite rules),
  [runtime-composition.md](../../../specifications/runtime-composition.md) (an
  internal sandbox reconfiguration entry next to `applyLlmConfiguration`) and
  [approval-lifecycle.md](../../../specifications/approval-lifecycle.md) (declared
  mode, folded effective mode and pending-entry behaviour), plus review of
  ADR-031, ADR-033, ADR-035 and ADR-036.

## Addendum: repeated-toggle accumulation probe (P6)

The plan's revision 2 identified one question the first run left open: a
`CommandRunner` is a bare function with no disposal contract, so every
publication creates a new runner and an obsolete generation stays alive while an
admitted Turn uses it. Two runtimes coexisting was proven; growth over many
toggles was not.

A second temporary probe (not committed) published twenty successive runners in
one process, each forced to run one contained command, and read creation time and
process RSS per cycle. The first runner was reused after the twentieth
publication.

| Observation | Windows (MXC BaseContainer) | WSL Ubuntu 24.04 (bubblewrap) |
| --- | --- | --- |
| Runner creation, mean of cycles 1–10 | 3.9 ms | 28.7 ms |
| Runner creation, mean of cycles 11–20 | 3.5 ms | 28.2 ms |
| Per-cycle RSS delta | 0 MB | 0 MB |
| Retained RSS after 20 cycles | 88 MB | 101 MB |
| Contained command outcome, all 20 cycles | Success | Success |
| First runner still usable at cycle 20 | Success | Success |

Reading:

1. **No observable accumulation over twenty toggles.** Creation time is flat
   between the first and second ten cycles on both hosts, and the per-cycle RSS
   delta reads as zero. Precision: the delta was read at 1 MB granularity, no
   baseline RSS was captured before cycle 1, and Node exposes no handle count
   here. This bounds accumulation to "not visible at 1 MB per cycle over twenty
   cycles"; it does not prove that container handles are released.
2. **Steady state is about 29 ms; the 0.85 s first activation is a one-off.**
   The same construction that took 854–872 ms at first use in the earlier run took
   about 29 ms per cycle here. What the one-off consists of is not isolated by this
   probe: it ran with the SDK already imported, so SDK load and first container or
   image setup are not separated. The decision only needs the worst case, which is
   recorded.
3. **Consequence for finding 2 above.** Its inference that Linux "needs a visible
   pending state" is superseded: the worst case is a single 0.85 s first
   activation inside a Settings save that already blocks on a runtime apply, and
   the client request budget is 60 s. The plan's revision 2 applies inline with no
   new state.
