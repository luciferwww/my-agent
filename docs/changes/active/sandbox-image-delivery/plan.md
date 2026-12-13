# Sandbox Image Delivery

> Status: Accepted; SID-1 completed, SID-4 in progress, SID-2 awaiting design
> Type: Architecture Slice
> Origin: remaining gates recorded by [Session Work Files](../../archive/session-work-files/plan.md)
> Owner: Project owner
> Acceptance: The owner approved this Change on 2026-12-13 and authorized delivery of SID-1 after accepting [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md) and its specification revision.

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
write to Session files directly, and `publish_image` was still disabled with
Sandbox enabled at that point.

## Gate A: publish an existing allowed Session file under Sandbox

**Decided.** [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md)
keeps the pathname-level read preflight, declines object-identity binding, and
lets the confined read's actual bytes decide what is published. No Spike was
needed: the publisher, the policy check and the confined reader already exist,
and the decision turned on whether to add machinery rather than on an unknown
external behavior.

Delivery of this item therefore consists of one registration condition plus
contract tests for:

- An allowed file publishing with byte-identical round-trip.
- A configured deny failing the call with `policy_denied` and committing no
  artifact.
- Absolute and escaping paths rejected before any read.
- Unchanged behavior with Sandbox off.

Reader boundaries (reparse traversal, `..`, byte limit) are already covered by
the Session lifecycle test and are not repeated here. That test is Windows-only;
SID-4 supplies the read port and the Linux side of the matrix.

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
in the ADR for this gate.

## Acceptance step

After both gates pass, run one real Windows prompt through Sandbox-on generation,
Session storage, publication, and browser preview/download. Pillow availability is
not yet verified and belongs to this step. Linux `PATH` parity and the Linux
acceptance Turn belong to SID-4.

## Non-goals

- Re-examining the shared Exec temporary directory, which is decided.
- Granting `exec` any other Session, Fork, delegated-exchange or generic Agent
  Home path.
- Enabling a Session grant for `exec` before Gate B holds.
- Changing `cwd`, approval semantics, network policy, or Host selection.
- Adding file-identity binding to publication, which ADR-034 declined.

## Readiness before Delivery

Per [Development Workflow](../../../governance/development-workflow.md), each
item needs its own readiness. SID-1 is ready and delivered; SID-4 is ready, with
its ADR amendment and specification revision accepted on 2026-12-13, and its
delivery is in progress; SID-2 is not ready.

| Readiness check | SID-1 | SID-4 | SID-2 |
| --- | --- | --- | --- |
| Plan Item with explicit acceptance criteria | Yes | Yes; the [Amendment 1 validation matrix](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read) | Yes |
| Non-goals and boundaries | Yes | Yes | Yes |
| Accepted ADR | [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md) | [ADR-034 Amendment 1](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read), accepted 2026-12-13 | Missing; must include the Linux decision |
| Accepted Specification revision | [Applied](../../../specifications/attachments-support.md#published-image-artifacts) | [Revision 2](specification.md), accepted 2026-12-13 and [applied](../../../specifications/attachments-support.md#published-image-artifacts) during delivery | Missing |
| Spikes for remaining unknowns | None needed | [Complete](spike-results.md) | Native source identity and the production Home/lease boundary |
| Named deployment layout for the first release | Not applicable | Not applicable | Missing |

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| SID-1: Qualify Sandbox-enabled publication | Completed | Gate A. Registration condition plus the contract tests above, per ADR-034; owner confirmed completion on 2026-12-13. |
| SID-2: Deliver the `exec` Session grant boundary | Not Started | Gate B. Needs an Accepted ADR covering Home provisioning, the production lease and the Linux decision. |
| SID-3: End-to-end acceptance | Not Started | Depends on SID-1 and SID-2. One real Windows Sandbox-on Turn from generation through browser preview/download. Linux acceptance belongs to SID-4. |
| SID-4: Publish an image on Linux | In Progress | Same Gate A guarantee for Linux through a shared confined-read port. Spike completed on 2026-12-13; ADR-034 Amendment 1 and specification revision 2 accepted on 2026-12-13 and implemented: shared `readConfinedFile` port, POSIX walk selected by capability, Host-specific relative-path shape rule, dual-Host contract matrices. `tsc --noEmit` passes; the focused lifecycle and intake suites pass on Windows and Linux, apart from one pre-existing Linux Sandbox `/tmp` validation failure. Live Linux acceptance Turn and Linux `PATH` parity remain. |

## Related contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md)
- [Attachments Support](../../../specifications/attachments-support.md#published-image-artifacts)
- [ADR-031 Shared Sandbox Filesystem Plan](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
- [ADR-033 Shared Exec Temporary Directory](../../../decisions/adr-033-exec-shared-temporary-directory.md)
- [ADR-034 Sandboxed Image Publication](../../../decisions/adr-034-sandboxed-image-publication.md)

Process authority: [Development Workflow](../../../governance/development-workflow.md).