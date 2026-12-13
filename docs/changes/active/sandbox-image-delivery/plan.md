# Sandbox Image Delivery

> Status: Proposed; awaiting owner approval
> Type: Architecture Slice
> Origin: remaining gates recorded by [Session Work Files](../../archive/session-work-files/plan.md)
> Owner: Project owner

## Problem

With Sandbox enabled, an Agent can generate an image but cannot deliver it. Two
independent gates still block that path, and each needs its own evidence before
either can be enabled:

- `publish_image` stays disabled with Sandbox enabled because publication from a
  confined Session is not qualified.
- `exec` still has no write access to the owning Session's `files` directory, so
  a command cannot write a deliverable directly.

A third step is acceptance rather than a gate: one real end-to-end Turn that
generates, stores, publishes and previews an image.

## What already changed

[Exec Shared Temporary Directory](../../archive/exec-shared-temp/plan.md) and
[ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) delivered
a narrower path: a sandboxed command writes into one host-visible shared
temporary directory, and a host file tool moves that file into Session files.
This unblocks the deliverable workflow for generated files. It is **not** a
Session grant, and it does not close either gate below: `exec` still cannot
write to Session files directly, and `publish_image` is still disabled with
Sandbox enabled.

## Gate A: publish an existing allowed Session file under Sandbox

The publisher already declares the read, asks for tool authorization, and uses
the handle-relative Windows reader. Before registration is enabled:

- Prove the file opened for publication is the same source admitted by the
  effective Turn policy, not merely a pathname that passed an earlier check.
- Cover allowed files, explicit deny, sibling Session and Fork isolation, and
  that a rejected attempt commits no artifact.
- Do not substitute a generic host file read for the confined reader.
- Keep `publish_image` unregistered with Sandbox enabled until all of the above
  holds.

## Gate B: grant `exec` access to the owning Session directory

This is the gate that needs the most design work. The accepted boundary is:

- Qualify protected Agent Home provisioning. A resolved path, a successful
  `realpath`, or a writable-directory check does not establish authority.
- Have Runtime supply a per-run directory lease to the native runner and own it
  until native teardown is confirmed. The Windows runner already accepts and
  retains such a lease; production composition does not supply one.
- Reject reparse-point layouts on acquisition, and keep the lease when native
  disposal is unconfirmed.
- Do not replace the lease with a blanket `work` grant or a pathname-only
  fallback. If the deployment cannot establish the boundary, leave the grant
  unavailable there rather than falling back to a host write.

Recorded evidence and the remaining gaps (fixture leases, handle-relative
acquisition, reparse rejection, Miniconda startup, fixed write helper) stay in
the [Session Work Files research](../../archive/session-work-files/plan.md); they are
Windows-scoped and are not repeated here.

**Known unresolved area:** the lease design is Windows-only. Linux bubblewrap has
no equivalent per-run directory lease, and no evidence covers a Linux `exec`
Session grant. Either state a Linux design with its own evidence, or keep Gate B
Windows-only and record Linux as unsupported for this grant. That choice belongs
in the ADR for this Change.

## Acceptance step

After both gates pass, run one real prompt through Sandbox-on generation,
Session storage, publication, and browser preview/download. Pillow availability
and Linux `PATH` parity are not yet verified and belong to this step.

## Non-goals

- Re-examining the shared Exec temporary directory, which is decided.
- Granting `exec` any other Session, Fork, delegated-exchange or generic Agent
  Home path.
- Enabling sandboxed image publication before Gate A holds, or enabling the
  Session grant before Gate B holds.
- Changing `cwd`, approval semantics, network policy, or Host selection.

## Readiness before Delivery

This Change is `Proposed` and authorizes nothing. Entering Delivery requires,
per [Development Workflow](../../../governance/development-workflow.md):

- [ ] One Plan Item per gate with explicit acceptance criteria.
- [ ] An Accepted ADR for the Session-grant boundary, including the Linux
      decision above.
- [ ] An Accepted Specification revision for the publisher contract and any
      `exec` Session grant.
- [ ] Spikes for the unknowns only: native source identity for the publisher,
      and the production Agent Home / lease boundary for `exec`.
- [ ] A named deployment layout for the first release, taken from the existing
      eligibility analysis.

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| SID-1: Qualify Sandbox-enabled publication | Not Started | Gate A. Needs an Accepted Spec revision and a Spike for native source identity. |
| SID-2: Deliver the `exec` Session grant boundary | Not Started | Gate B. Needs an Accepted ADR covering Home provisioning, the production lease and the Linux decision. |
| SID-3: End-to-end acceptance | Not Started | Depends on SID-1 and SID-2. One real Sandbox-on Turn from generation through browser preview/download. |

## Related contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md)
- [Attachments Support](../../../specifications/attachments-support.md#published-image-artifacts)
- [ADR-031 Shared Sandbox Filesystem Plan](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
- [ADR-033 Shared Exec Temporary Directory](../../../decisions/adr-033-exec-shared-temporary-directory.md)

Process authority: [Development Workflow](../../../governance/development-workflow.md).
