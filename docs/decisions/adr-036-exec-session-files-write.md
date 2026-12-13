# ADR-036: Per-run Session files write for sandboxed `exec`

> Status: Accepted
> Decision date: 2026-12-13
> Owner: Project owner
> Acceptance: Accepted by the owner on 2026-12-13. Contract revision 4 of [Sandbox Execution](../specifications/sandbox-execution.md) records the grant in the authority document.
> Related Plan: [Sandbox Image Delivery](../changes/archive/sandbox-image-delivery/plan.md), item SID-2
> Specifications: [Sandbox Execution](../specifications/sandbox-execution.md), [Tools and Hooks](../specifications/tools-and-hooks.md)
> Supersedes: none; amends the Exec projection boundary in [ADR-031](adr-031-shared-sandbox-filesystem-plan.md) by allowing one validated per-run Session files root outside the plan

## Context

A Sandboxed `exec` command cannot write into the owning Session's
`work/<sessionId>/files` directory. [ADR-033](adr-033-exec-shared-temporary-directory.md)
delivered a handoff instead: a host-visible shared temporary directory that
survives the command, from which a host file tool can move a file into Session
files. That is not a Session grant and does not close this gate. Both live
acceptance Turns for this Change needed an operator-configured `write` rule to
get a file into Session files.

An earlier draft of this ADR proposed a Windows-only per-run directory lease:
Runtime holds read-capable directory handles without delete sharing from before
launch until native teardown, which blocks rename. It was measured and works, but
it is Windows-only, needs a cross-layer lifetime contract, and -- as the
measurements below show -- buys nothing the backend does not already enforce.

### Measured behaviour

Disposable fixtures run on 2026-12-13 through the MXC SDK, granting one directory
and no lease:

| Check | Windows (`processcontainer`) | Linux (`bubblewrap`) |
| --- | --- | --- |
| Write inside the granted directory | Allowed | Allowed |
| Write above the granted directory | Denied | Denied |
| Rename the granted directory, or its parent, from inside the sandbox | Denied | Denied |
| Create a junction inside the granted directory | Denied | n/a |
| Write through a link inside the granted directory that points outside it | n/a | Denied |
| Link **at** the granted directory | n/a | Followed: the grant applies to the resolved target |
| Host renames the granted directory mid-run and creates a replacement | Original directory kept receiving writes; the replacement got none | The replacement was invisible inside the sandbox; the granted path still reached the original directory |
| Configured deny on a path inside the granted directory | Denied; the rest of the directory stayed writable | Not tested |
| Anything left on the directory after the run | Nothing; a later run without the rule was denied | Nothing; a later run without the rule was denied |

Two consequences follow. Blocking rename from the host side is unnecessary: the
grant is applied for one launch and is not recorded on the directory. And
rejecting a link at the granted directory is not cosmetic on Linux, because the
backend resolves the path it is given.

### Prior art

Codex CLI, Claude Code (`srt`) and Gemini CLI all grant write access the same
way: a rule for the sandbox that starts, plus the fact that the sandbox identity
has no write access above the granted directory. None of them holds the name
fixed or watches for rename. Codex uses `bwrap --ro-bind / /` with `--bind` per
writable root; `srt` uses `bwrap` path rules on Linux and explicit ACEs for a
dedicated local account on Windows; Gemini CLI uses a seatbelt profile or a
container mount on Linux, and a Low Mandatory Level on Windows.

## Decision

1. **One additive write root, both Hosts.** `exec` receives
   `work/<sessionId>/files` for the owning Session as one more entry in the
   native policy the runner already builds. It never becomes a `work` grant, a
   sibling or Fork grant, or a generic Agent Home grant. No new backend path and
   no new lifetime contract is introduced.

2. **Validated at grant time.** Runtime resolves the root from the canonical
   Agent Home, requires the exact `work/<sessionId>/files` shape, and rejects a
   link, junction or other reparse point at any component before the rule is
   projected.

3. **No lease, no handle.** The rule applies for the launch and disappears with
   the process. Nothing is written to the directory, and a background command
   keeps the rule only while it runs. The `NativeSessionFilesLease` option and
   its runner hook are removed rather than left unused.

4. **Withheld only on validation failure, and never an override.** If the root
   fails validation the grant is not applied: the command still runs under
   baseline policy and the run result says Session files were unavailable.
   Configured policy needs no special treatment, because the grant only adds a
   writable root and deny keeps its existing precedence — an ancestor deny or a
   deny on a path inside the directory both keep denying, the latter measured on
   Windows.

5. **One per-run input.** The runner is composed once with an immutable base
   plan, so the Session supplies a validated Session files root on the run
   options; the runner re-checks it and is the only thing that adds a write root
   per run. Production composition must supply it. Without it, behaviour is
   today's.

Host protection is a deployment property, not a precondition this decision
enforces: the trust boundary is the Runtime account, the OS and administrators,
and the residual window between validation and launch is exploitable only by a
principal that can already write above Agent Home. That is the same window the
comparable agents accept.

## Consequences

- The change is one per-run input, one validation and one policy entry, the same
  on both Hosts. Linux stops being an exclusion.
- Producing a file directly inside Session files works without an
  operator-configured `write` rule. That rule remains legitimate configuration.
- The lease machinery and its tests are deleted. The archive keeps the
  measurements, so a future reopening does not repeat them.
- macOS is out of scope and gets no grant.

## Alternatives considered

- **A per-run handle lease with rename blocked.** Measured; Windows-only, a
  cross-layer lifetime contract, and defends against a principal the trust
  boundary already excludes.
- **A dedicated local account for the sandbox, as `srt` does.** Requires
  install-time account provisioning and the Secondary Logon service. Too large.
- **A Low Mandatory Level label, as Gemini CLI does.** Labels are sticky on disk
  and awkward to revert.
- **A blanket `work` grant.** Cannot be scoped per run.
- **A static `write` rule in configuration.** Works and was used by both live
  Turns, but applies to every command and every Session and needs a known path.

## Verification required before this is reported as delivered

- A live Turn on each Host whose `exec` writes into the owning Session `files`,
  with the file then published and previewed.
- Sibling Session, Fork and Agent Home root unchanged, and an explicit deny still
  denies while the command keeps running.
- A link or reparse point at any component of the granted path leaves no grant.
- Two concurrent Sessions write only their own `files`.
- A later run without the rule is denied, on both Hosts.

Process authority: [Development Workflow](../governance/development-workflow.md).