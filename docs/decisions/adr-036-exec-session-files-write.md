# ADR-036: Per-run Session files write for sandboxed `exec`

> Status: Proposed
> Decision date: 2026-12-13
> Owner: Project owner
> Acceptance: Not accepted yet. Drafted at the owner's request from the [Session Work Files research](../changes/archive/session-work-files/plan.md#deferred-native-sandbox-research); implementation stays unauthorized until the owner accepts this decision.
> Related Plan: [Sandbox Image Delivery](../changes/active/sandbox-image-delivery/plan.md), item SID-2
> Specifications: [Sandbox Execution](../specifications/sandbox-execution.md), [Tools and Hooks](../specifications/tools-and-hooks.md)
> Supersedes: none. It fixes the Host scope and the eligible deployment that the "Gate B" description left open.

## Context

A Sandboxed `exec` command cannot write into the owning Session's
`work/<sessionId>/files` directory. [ADR-033](adr-033-exec-shared-temporary-directory.md)
delivered a handoff instead: a host-visible shared temporary directory that
survives the command, from which a host file tool can move a file into Session
files. That is not a Session grant and does not close this gate.

The policy projection is already the right place: the runner builds one policy
object per launch from the Agent Home, the plans and the configured rules, and
the native backend enforces it. What it does not have is a per-run input for the
owning Session's directory — the runner is composed once with an immutable base
plan, and the only per-run channel today is the lease option this decision
withdraws. That channel is the substance of clause 9.

### Prior art

Four shipping agents solve the same problem. None of them keeps a name stable
against rename or replacement; each makes the grant a property of the sandbox
that starts, and relies on the authorized principal holding no write access above
the granted root.

| Agent | Linux | Windows | What the grant hangs on |
| --- | --- | --- | --- |
| Codex CLI | `bwrap` with `--ro-bind / /` and `--bind <root> <root>` per writable root; protected subpaths re-applied read-only | n/a | The mount, fixed when the sandbox starts |
| Claude Code (`srt`) | `bwrap` path rules (`allowWrite` / `denyWrite`) | A dedicated `srt-sandbox` local account plus explicit ACEs stamped per path | SID and ACL |
| Gemini CLI | `sandbox-exec` profile, or a Docker/Podman workspace mount | A Low Mandatory Level set with `icacls` | Label and identity |
| This project (MXC) | `bubblewrap` containment with path rules; a link at the granted root is followed | `processcontainer` containment on Windows BaseContainer with a native path policy, applied without stamping an ACE on the directory (measured) | The rule for that launch, plus the container's absence of write access above the granted root |

Sources: [Codex linux sandbox](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/README.md),
[`srt`](https://github.com/anthropic-experimental/sandbox-runtime) and its
[Windows backend](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/windows-sandbox-utils.ts),
[Gemini CLI sandboxing](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/sandbox.md),
and the [ProcessContainer filesystem guide](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/filesystem.md).
Codex records Landlock as a legacy path and rejects it for new filesystem
policies; Landlock is also an inode-hierarchy rule, so it belongs to the same
family rather than to name checking.

The reason none of them needs a rename defence is that the authorized principal
holds no write access to the ancestors of the granted root, so it cannot rename
or replace the root in the first place. That is an ACL property of the
deployment and of the sandbox identity, not something the grant itself maintains
by watching names.

### What was measured here

- The Windows runner accepts a host-owned per-run lease
  (`NativeSessionFilesLease`), validates that it resolves to
  `work/<sessionId>/files` under the canonical Agent Home, asserts the directory
  binding, refuses a lease the plan restricts, projects it as one additive write
  root, and retains it until native exit **and** disposal are confirmed. Production
  composition supplies no lease.
- Disposable fixtures showed that lifecycle works, including a handle-relative
  acquisition that rejects a junction in the prefix, at an intermediate component
  and at the final component natively.
- Those spikes did not make an arbitrary Agent Home trustworthy: shared
  ancestors above the fixture were checked but not held, and the runner still
  passes path strings to MXC. The archive records the same conclusion.

Disposable fixtures run on 2026-12-13 through the MXC SDK, without a lease,
measured what the backend already does with one granted root:

| Check | Windows (`processcontainer`) | Linux (`bubblewrap`) |
| --- | --- | --- |
| Write inside the granted root | Allowed | Allowed |
| Write above the granted root | Denied | Denied |
| Rename the granted directory | Denied | n/a (see below) |
| Rename the granted directory's parent | Denied | n/a |
| Create a junction inside the granted root | Denied | n/a |
| Write through a link inside the granted root that points outside it | n/a | Denied |
| Link **at** the granted root | n/a | Followed: the grant applies to the resolved target |
| Host-side rename of the granted directory while the run is live, with a replacement created | The original directory still received writes through the granted path; the replacement did not | The replacement was not visible inside the sandbox and the granted path still reached the original directory |
| ACL or mount left behind after the run | None; a second run without the rule was denied | None |
| Grant seen as a persistent property of the directory | No | No |

The Windows rows mean the grant already has the containment the lease was
written for: the container cannot rename the chain it was granted, so it cannot
move the grant, and a host-side rename plus a replacement directory mid-run did
not hand the grant to the replacement — the original directory kept receiving
writes through the granted path. Linux behaves the same way from the other
direction: the sandbox's view of the parent is fixed at start, so the replacement
was never visible and the granted path still reached the original directory.
The Linux rows also mean one thing the Windows rows do not: because `--bind`
resolves its source, a link at the granted root **is** the grant target, so
rejecting links before projection is load-bearing rather than cosmetic.

The lease buys protection against a process that runs as the same Runtime
account and can rewrite an ancestor of the granted root. The recorded trust
boundary already excludes that attacker: the Runtime account, Windows
administrators and the OS are trusted, and the eligibility rules below require
that nothing else can write the ancestors. A per-run handle lease therefore
defends outside the modelled boundary at the cost of a Windows-only feature, a
cross-layer lifetime contract and a Linux gap that has no security content.

## Decision

1. **Scope: both Hosts, one rule shape.** The grant is one additive write root
   in the native policy that the runner already builds, for both the Windows and
   Linux backends. macOS Seatbelt is out of scope; it is not a supported Host
   here, and the grant is unavailable rather than approximated.

2. **Eligible deployment.** The grant exists only for a dedicated Agent Home
   whose ancestors are writable by the trust boundary alone.

   - Windows: a fixed local NTFS volume, provisioned for the Runtime identity,
     with a protected path from the volume to Home, and with no write ACE for
     `ALL_APPLICATION_PACKAGES` — the group the container is in — on any
     ancestor of Home. The default user-profile Home, an override under that
     profile, a shared checkout or common writable parent, network or removable
     volumes, drive aliases and redirected paths are **not** eligible in this
     release.
   - Linux: a fixed local filesystem, owned by the Runtime identity, with no
     group or other write bit on any ancestor of Home.

   Eligibility is decided by provisioning, not by `realpath`, a
   writable-directory check or a path prefix.

3. **Grant shape.** The rule grants `work/<sessionId>/files` for the owning
   Session only. It never becomes a `work` grant, a sibling or Fork grant, or a
   generic Agent Home grant. If the plan denies a path inside or above that
   root, or a read-only rule would be overridden, the grant is **withheld** and
   configured deny stays final; the command still runs under baseline policy.

4. **Grant-time validation.** Runtime resolves the granted root from the
   canonical Agent Home, requires the exact `work/<sessionId>/files` shape and
   rejects a symlink, junction or other reparse point at any component before
   the rule is projected. On Windows this keeps a mis-provisioned or drifting
   layout out; on Linux it is load-bearing, because the backend resolves the
   rule's source path and would otherwise grant whatever a link at the root
   points to.

5. **The grant belongs to the run, and the container cannot move it.** The rule
   is applied natively for that launch — a process-scoped path policy on
   Windows, a mount on Linux — and is never recorded on the directory itself.
   Two properties follow from the measurements. On Windows the container holds
   no write access above the granted root, so it cannot rename or replace the
   chain that leads to it, and the grant cannot be pointed elsewhere from inside
   the sandbox. On Linux the backend resolves the rule's source, so a link at the
   granted root would be the grant target; clause 4 rejects that before
   projection, and a link *inside* the root stays inside the rule. No handle,
   lease or delete-sharing restriction is held. On Windows this makes one
   requirement of clause 2 sharper: a write ACE for `ALL_APPLICATION_PACKAGES`
   on any ancestor of Home would let the container rename the chain itself, so
   such an ACE disqualifies the deployment.

6. **Fail closed, and say so.** Eligibility is a property of the deployment, so
   it is decided once when the Runtime resolves the Agent Home; the prompt
   advertises the directory only for an eligible Home. The per-run path is then
   validated again at grant time, and any failure there **withholds the grant**
   rather than aborting the command: no fallback to a host write or to a weaker
   rule is taken, baseline tool policy and sandbox-off behaviour are unchanged,
   and the run result reports that Session files were unavailable so the model
   does not treat a denied write as a mystery.

7. **Lifetime is the native process.** The rule exists only for that launch, so a
   background command keeps it after the Turn ends, and it disappears with the
   process. Nothing may make the rule persistent; a backend that leaves residue
   (a policy entry, a mount, a label) must revert it on teardown. The operational
   check is behavioural — a later run without the rule must be denied — because
   residue need not appear as an inspectable artifact. A residue that cannot be
   reverted is reported in the run result and logged, never ignored.

8. **The grant is per run.** It is not attached to the tool call or the Turn, and
   never to the Session as a long-lived property.

9. **One new input reaches the runner.** The runner is composed once with an
   immutable base plan, and today the only per-run channel is the lease option
   being withdrawn. The decision therefore requires an explicit replacement: the
   Session context supplies a validated Session files root on the run options,
   the runner re-checks it against the canonical Home and the plan, and it is the
   only thing that adds a write root per run. Production composition must supply
   it; without it, the behaviour is today's.

## Consequences

- The change is one per-run input, eligibility validation and one policy entry,
  and it is the same on both Hosts. There is no new lifetime contract, no
  Windows-only branch, and no Linux exclusion.
- The per-run handle lease and its runner hook become dead machinery. They are
  removed with the gate rather than kept as an unused option; the archive keeps
  the measurements that justified them so a future reopening does not repeat
  the work.
- Producing an image directly inside Session files becomes possible on both
  Hosts without an operator-configured `write` rule, which the live acceptance
  Turns needed. That rule remains a legitimate explicit configuration, not a
  substitute for this grant.
- A residual window remains between validation and the backend resolving the
  rule. It is bounded by eligibility clause 2: only a principal that can write an
  ancestor of Home could redirect it, and none may exist outside the trust
  boundary. On Linux the window is what a link at the granted root would exploit,
  which is why clause 4 rejects one before projection.
- The granted root keeps nothing after the run: the fixtures showed no ACL entry,
  mount or recorded property on either Host, and a second run without the rule
  was denied.
- An Agent Home on a volume or path shape the eligibility rules exclude keeps
  today's behaviour.

## Reopening triggers

- **A maintainer-backed MXC contract that lets a caller hand over an
  already-verified directory object instead of a path.** That would close the
  residual window rather than bound it by eligibility. This is the same ask as
  the recorded upstream follow-up.
- Evidence that a principal inside the trust boundary can rewrite an ancestor of
  an eligible Home, or a deployment that needs an ineligible layout.
- A product need to grant `exec` another Session, Fork or delegated path, or a
  macOS grant.
- Evidence that a backend leaves a rule in force after teardown.

## Alternatives considered

- **A per-run handle lease with rename blocked.** Measured and works on Windows,
  but it is Windows-only, needs a cross-layer lifetime contract, and defends
  against a principal the trust boundary already excludes. Not adopted; the
  measurements stay in the archive as the reopening fallback.
- **A dedicated local account for the sandbox (as `srt` does).** Moves the
  boundary to identity but requires install-time account provisioning, the
  Secondary Logon service and launching the whole agent as that account. Too
  large for this gate.
- **A Low Mandatory Level label on the granted tree (as Gemini CLI does).**
  Labels are sticky on disk and awkward to revert, which conflicts with clause 7.
- **A blanket `work` grant.** Grants every Session and every child directory at
  once and cannot be scoped per run. Rejected.
- **Relying on the shared temporary directory alone.** Already delivered by
  ADR-033 and insufficient: a deliverable still needs a host file-tool write.
- **Configuring a static write rule for the Session work directory.** It works
  and the two live acceptance Turns used it, but it is operator configuration,
  applies to every command and every Session, and needs a known path up front.

## Verification required before this is reported as delivered

- A live Turn on each Host whose `exec` writes into the owning Session `files`
  through the grant, with the file then published and previewed.
- Sibling Session, Fork and Agent Home root unchanged; an explicit deny and an
  explicit read-only ancestor still withhold the grant and are not overridden,
  and the command still runs under baseline policy with that reported.
- An ineligible Home, an unsupported backend and a rejected layout (a link in
  the prefix, at an intermediate component, or at the final component) each
  leave no grant, no prompt advertisement and no host-write fallback.
- Two concurrent Sessions: each command writes only its own `files`.
- Teardown is checked behaviourally on a real Agent Home: a later run without
  the rule is denied. The fixtures already showed no ACL entry, mount or
  recorded property and the same denial.
- A host-side rename of `files`, or a replacement created after launch, does not
  hand the grant to the replacement. Both fixtures already showed this; repeat it
  on a real Agent Home.
- Windows: an audit of every ancestor of the eligible Home reports no write ACE
  for `ALL_APPLICATION_PACKAGES`, and a seeded one makes the deployment
  ineligible instead of silently widening the grant.
- Linux: a link at the granted root is rejected before projection, and a link
  inside the granted root that points outside it stays denied.
- The ineligible-deployment paths above produce today's behaviour, verifiable on
  a Home under a shared checkout and on a redirected path.

Process authority: [Development Workflow](../governance/development-workflow.md).