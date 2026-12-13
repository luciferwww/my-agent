# Specification Revision: Host `PATH` parity for sandboxed Exec

> Status: Implemented; applied to `sandbox-execution.md` on 2026-12-13, validation recorded
> Type: Contract revision for a Stable Specification
> Applies to: `docs/specifications/sandbox-execution.md`
> Acceptance: The owner accepted this revision with [ADR-035](../../../decisions/adr-035-host-path-parity.md) on 2026-12-13. It was applied to the target specification, with the validation scope written from executed evidence, during HPP-1.
> Related decision: [ADR-035](../../../decisions/adr-035-host-path-parity.md)
> Related Plan: [plan.md](plan.md), item HPP-1
> Revision: Host `PATH` parity, proposed on 2026-12-13 and, like the Exec shared temporary directory revision, applied without a number.

## 1. `sandbox-execution.md` — Host file-tool policy, grant derivation

### Previous

> With Sandbox enabled, Runtime builds one immutable `FilesystemPlan` from
> dependency reads plus configured read/write/deny, eligible Windows host
> `PATH` directories, and one `exec-temp` write grant for the shared Exec
> temporary directory on Windows and Linux.

### Proposed

> With Sandbox enabled, Runtime builds one immutable `FilesystemPlan` from
> dependency reads plus configured read/write/deny, eligible host `PATH`
> directories, and one `exec-temp` write grant for the shared Exec temporary
> directory on Windows and Linux.

## 2. `sandbox-execution.md` — Host file-tool policy, `PATH` derivation

### Previous

> On Windows, Runtime snapshots the host `PATH` when composing the Sandbox
> policy. Existing absolute directories on fixed local drives are candidates
> for read-only access. Drive roots, the user home and its ancestors, and paths
> overlapping Agent Home, host temp, or configured write or deny rules are not
> automatically granted; the checks use resolved targets. A command's own
> `env.PATH` cannot create filesystem grants. Configure any additional runtime
> dependencies under Sandbox Read and output destinations under Sandbox Write.
> Linux policy is unchanged.

### Proposed

> On both Hosts, Runtime reads the host `PATH` when composing the Sandbox policy,
> and existing resolved directories in it are candidates for read-only access.
> A Windows candidate must be on a fixed local drive and not a drive root; a
> Linux candidate must not be host `/tmp`, which is the only term the Linux
> predicate adds beyond the shared exclusions below. On both Hosts the user home
> and its ancestors, any directory under or containing Agent Home, any path
> under or containing host temp, and paths overlapping configured write or deny
> rules in either direction are not automatically granted, decided on resolved
> targets with the plan's identity rules; a directory inside the user home
> remains a candidate. `/` and any ancestor of host `/tmp` or of the temporary
> directory are excluded by that rule, not by a Host-specific term. A missing or
> non-directory candidate is skipped, an unreadable one is skipped with one
> warning line for that entry, and any other error still fails startup.
> A command's own `env.PATH` cannot create filesystem grants. Configure any
> additional runtime dependencies under Sandbox Read and output destinations
> under Sandbox Write.

## 3. `sandbox-execution.md` — Trusted bootstrap, child `PATH`

### Previous

No statement; the value was a per-Host implementation detail.

### Proposed

> `PATH` is Host-selected on both Hosts: the Runtime Node directory followed by
> the host `PATH`, joined with the Host delimiter, falling back only when the
> host `PATH` is absent — to the `System32` directory under `SystemRoot` on
> Windows and to `/usr/local/bin:/usr/bin:/bin` on Linux, the values each Host
> uses today. The value is read when the Exec environment is built, not from the
> policy snapshot, so the two reads may differ. The plan supplies read grants
> and never this value. `PATH` remains a reserved
> caller environment name, so parity follows the Host value and never a caller
> override.

## Validation for this revision

To be run during HPP-1; the executed results are recorded in
[the plan](../plan.md#recorded-checks-hpp-1-delivery), and the Linux cases below
are the contract they cover.

- New Linux cases: the child `PATH` equals the Node directory plus the host
  `PATH`; the child value follows the host `PATH` read at launch rather than the
  policy snapshot; a command installed in an eligible host `PATH` directory
  resolves and runs inside a real `bubblewrap` sandbox; none of the following is
  mounted: an entry equal to or above the user home, an entry under or
  containing Agent Home, an entry under or containing a configured `deny`
  target, an entry under the host temporary directory, `/`, host `/tmp`, the
  host temporary directory itself or an ancestor of either; an entry
  overlapping a configured `write` target is not added; an absent `PATH` falls
  back to the fixed list.
- The existing Windows fixed-drive and exclusion cases keep passing unchanged.
- Both Hosts: deny still wins over a `PATH`-derived grant.
- Focused Sandbox suites on Windows and Linux, `npm run lint`, `npm run build`
  and `git diff --check`.
- The owner's acceptance was design acceptance. The revision is applied to
  `docs/specifications/sandbox-execution.md` during delivery of HPP-1, after
  those checks pass, and that document's validation scope is then written from
  the executed evidence.

Process authority: [Development Workflow](../../../governance/development-workflow.md).