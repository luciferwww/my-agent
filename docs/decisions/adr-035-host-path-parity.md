# ADR-035: Host `PATH` parity for sandboxed Exec

> Status: Accepted; implemented and validated in HPP-1 on 2026-12-13
> Decision date: 2026-12-13
> Owner: Project owner
> Acceptance: The owner accepted this decision and its specification revision on 2026-12-13 and authorized HPP-1. Validation below runs during that item, so acceptance is design acceptance and does not claim those checks were executed.
> Related Plan: [Host PATH Parity](../changes/archive/host-path-parity/plan.md)
> Specifications: [Sandbox Execution](../specifications/sandbox-execution.md)
> Supersedes: none. Amends the `PATH` clauses of [Sandbox Execution](../specifications/sandbox-execution.md); it does not change the structure ADR-031 gives the plan.

## Context

A Sandboxed Exec child receives an environment that Runtime selects, not the Host
environment. `PATH` is part of that selection, and today it is built differently
on the two supported Hosts:

- Windows (`mxc-runner.ts:102`) sets `PATH` to the Runtime Node directory
  followed by `process.env.PATH`, joined with `;`, falling back to
  `%SystemRoot%\System32` only when `PATH` is absent. Runtime separately derives read-only grants for
  the eligible Host `PATH` directories (`dependencies.ts:15-51`): a candidate
  must be an existing resolved directory on a fixed local drive and not a drive
  root; a candidate that contains the user home — the home itself and its
  ancestors, while a directory *inside* the home stays a candidate — is
  excluded, as is one overlapping Agent Home, host temp, or a configured
  `write` or `deny` target in either direction. Surviving candidates are
  deduplicated by path identity.
- Linux (`mxc-runner.ts:82`) sets `PATH` to the Runtime Node directory
  followed by the fixed list `/usr/local/bin:/usr/bin:/bin`. The Host `PATH` is
  discarded and no `PATH`-derived grants exist.

`PATH` is a reserved caller environment name on both Hosts (`bootstrap.ts:12-25`,
`:48-49`), so an Agent cannot compensate. A command that is reachable by name
outside the Sandbox is therefore not reachable by name inside it on Linux —
`/usr/local/sbin`, `/opt/*/bin` and locally installed toolchains, for example.
An absolute invocation still works when that directory is separately mounted, but
a read grant alone never puts a directory on the child `PATH`, so no
configuration restores name resolution.

The same prompt therefore behaves differently per Host, which is what a
Tool-level boundary should not do.

## Decision drivers

- One `PATH` rule per Host, not one Host with a rule and one with a fixed list.
- Keep the single authorization source: the `FilesystemPlan`, unchanged in
  structure, still decides what is readable.
- Never let `PATH` override a configured `deny`.
- Do not widen the caller-controlled surface: `PATH` stays reserved.
- Change Linux only. Windows keeps its child value, candidate set, exclusion
  behavior and fallback; only the code path is consolidated so the two Hosts
  share one derivation.

## Options considered

1. **Inherit the Host `PATH` on Linux and derive grants symmetrically.**
   Chosen. It is the only option that makes a command line behave the same
   inside and outside the Sandbox without adding a second configuration knob.
   The accepted Windows trade-off — Host `PATH` content partially shapes the
   plan — becomes the rule for both Hosts instead of an undocumented asymmetry.

2. **Keep the fixed Linux `PATH` and document the difference.**
   Rejected. Documentation does not make the command work, and `PATH` is
   reserved, so there is no user-side remedy short of editing the Host
   environment.

3. **Ask users to list every tool directory under Sandbox Read.**
   Rejected. A read grant does not put a directory on `PATH`, so this cannot fix
   the reported failure; it would also persist machine-specific paths into
   configuration for a value the Host already publishes.

4. **Allow a caller `environment.PATH` override.**
   Rejected. It creates a second authority beside the Host value, and it would
   have to be mirrored on Windows, producing a new asymmetry rather than
   removing one.

## Decision

- Linux `PATH` is built the way Windows already builds it: the Runtime Node
  directory followed by `process.env.PATH`, joined with `:`, falling back to
  `/usr/local/bin:/usr/bin:/bin` only when `PATH` is absent. Windows keeps its
  current expression, separator and fallback unchanged.
- The derivation function and its single call site change, and nothing else: the
  Linux value in the runner's `environment()`, and the composition call site
  that today derives grants through the Windows-only `getWindowsPathReads`,
  which becomes the shared derivation. That function body is Host-neutral apart
  from its candidate predicate, so the platform guard, the `win32` path
  handling, the drive probe and the name move with it. The value and the grants
  stay separate concerns: grants come from the `PATH` read while composing the
  Sandbox policy, and the child value is built from `process.env.PATH` at
  launch, exactly as Windows already does. The plan supplies read grants and
  never the value.
- Read grants come from one derivation for both Hosts. It keeps today's Windows
  rules and adds one Linux candidate predicate:
  - Windows candidate: an existing resolved directory on a fixed local drive
    that is not a drive root.
  - Linux candidate: an existing resolved directory that is not host `/tmp`.
    That is the only term this predicate adds. `/` and every ancestor of host
    `/tmp` or of the temporary directory already contain the shared host temp
    target, so the rule below excludes them. The term is redundant when
    `tmpdir()` is `/tmp` and needed when `TMPDIR` relocates the temporary
    directory, which leaves `/tmp` outside the shared set.
  - Shared exclusions: as described in the Context — the user home and its
    ancestors, Agent Home, host temp, and any overlap with a configured `write`
    or `deny` target, decided on resolved targets with the plan's identity
    rules. A candidate overlapping a `deny` is already dropped there, so no
    additional launch check is added.
- Failure handling keeps today's classification: a missing or non-directory
  candidate is skipped, an unreadable one is skipped with one warning line for
  that entry, and any other error still fails startup. No new error
  classification, cap or retry is introduced. Linux now reaches that path, so a
  `PATH` entry that fails with any other code — a symbolic-link loop, for
  example — fails Runtime startup there as it already does on Windows.
- `PATH` remains a reserved caller environment name. Parity is about the Host
  value, not a caller override.
- Nothing else changes: `HOME`, `TMPDIR`/`TEMP`, the private cache, offline npm
  settings, reserved-name rules and their matching rules stay as accepted.
- The `FilesystemPlan` remains the single authorization source for host file
  tools and Exec, using the existing `host-path` grant source. Linux gains
  candidates in that source; no new grant kind, source or deny bypass is added.

## Consequences

### Positive

- A command in an accepted host `PATH` directory is reachable by name inside
  the Sandbox on Linux, without per-project configuration. The host `/tmp` root
  itself is never granted, and the temporary directory with everything below it
  stays unreachable by design.
- One derivation replaces a Windows-only special case, so the two Hosts cannot
  drift on exclusion rules.
- The excluded set stays the accepted one: Agent Home, host temp and configured
  `write`/`deny` never become readable through `PATH`.

### Negative

- The Linux host-tool read surface grows by whatever eligible directories the
  Host `PATH` contains. Windows already accepted this trade-off; Linux inherits
  it, including Host `PATH` directories that live inside the user home, because
  home descendants are already candidates on Windows.
- An existing but unreadable `PATH` directory keeps its place in the value,
  because the value is the Host `PATH` unfiltered; the derivation reports it as
  a skipped grant, and using it still fails at resolution time.
- Derivation cost is one `realpath` and one `stat` per candidate, plus one
  canonicalization of each exclusion root per derivation: user home, Agent Home,
  host temp, and each configured `write` and `deny`. It is paid once per
  Runtime generation and bounded by the Host `PATH` length times the configured
  rule count.
- The plan becomes partially dependent on ambient Host state. This is already
  true on Windows and is now documented for both Hosts.

## Validation

Executed during HPP-1 and recorded in the plan's
[Recorded checks](../changes/archive/host-path-parity/plan.md#recorded-checks-hpp-1-delivery).
The owner's acceptance was design acceptance and did not wait for them.

- New Linux cases: the child `PATH` equals the Node directory plus the Host
  `PATH`; the value follows the launch-time `PATH` read rather than the policy
  snapshot; a command installed in an eligible Host `PATH` directory resolves and
  runs inside a real `bubblewrap` sandbox; none of the following is mounted: an
  entry equal to or above the user home, an entry under or containing Agent
  Home, an entry under or containing a configured `deny` target, an entry under
  the host temporary directory, `/`, host `/tmp`, the host temporary directory
  itself or an ancestor of either; an entry overlapping a configured `write`
  target is not added; an absent `PATH` falls back to the current fixed list.
- Existing cases: the current Windows fixed-drive and exclusion assertions keep
  passing unchanged. They do not cover home-ancestor or unreadable-entry
  handling, so this decision does not claim that coverage.
- Both Hosts: a configured `deny` still wins over a `PATH`-derived grant.
- Focused Sandbox suites on Windows and Linux, `npm run lint`, `npm run build`,
  and `git diff --check`.

## Migration and rollback

No configuration, persisted state, or caller migration. Rollback restores the
fixed Linux list and the Windows-only derivation call site; nothing else in the
plan changes shape.

## Follow-up

- The Linux acceptance Turn for [Sandbox Image Delivery](../changes/archive/sandbox-image-delivery/plan.md)
  runs after this decision, because a realistic acceptance command depends on
  the name resolution it establishes.

Process authority: [Development Workflow](../governance/development-workflow.md).