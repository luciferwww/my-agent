# Sandbox Image Delivery

> Status: Accepted; SID-1, SID-3 and SID-4 completed, SID-2 in design (ADR-036 Proposed)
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

This is the gate that needs the most design work. The proposed boundary is:

- Qualify protected Agent Home provisioning. A resolved path, a successful
  `realpath`, or a writable-directory check does not establish authority.
- Project the owning Session's `work/<sessionId>/files` as one additive write
  root in the policy the runner already builds, on both Hosts, through one new
  per-run input.
- Validate the granted root at grant time — exact shape, and no link or reparse
  point at any component. On Linux this is load-bearing: the backend resolves the
  rule's source, so a link at the root would become the grant.
- Apply the rule for that launch only. Do not hold a handle or a lease; on
  Windows the container already has no write access above the granted root, on
  Linux the mount is fixed at start.
- Do not replace the grant with a blanket `work` grant or any wider root. If the
  deployment cannot establish the boundary, withhold the grant there rather than
  falling back to a host write.
- Leave nothing behind: check behaviourally that a later run without the rule is
  denied, and report a residue the backend cannot revert.

Recorded evidence and the remaining gaps (fixture leases, handle-relative
acquisition, reparse rejection, Miniconda startup, fixed write helper) stay in
the [Session Work Files research](../../archive/session-work-files/plan.md); the
lease measurements are Windows-scoped, while the reparse rejection now matters on
both Hosts.

[ADR-036](../../../decisions/adr-036-exec-session-files-write.md) fixes the scope:
both Hosts, eligible deployment, validation, fail-closed behaviour and the single
new per-run input. It replaces the earlier Windows-only lease design, which
defended against a principal the trust boundary already excludes; the measured
lease machinery stays in the research record as the reopening fallback.

## Acceptance step

The Windows Turn ran on 2026-12-13 with Sandbox on and is recorded
[below](#live-windows-acceptance-turn-sid-3): generation, Session storage,
publication, Chrome preview and a byte-identical native download. It used the
Node runtime that Sandboxed `exec` already has on `PATH` instead of Pillow, so
Pillow availability is no longer needed by this step. The Turn wrote into the
Session work directory through a configured `write` grant; it does not depend on
the per-run Session grant that Gate B would add. The Linux acceptance Turn
belonged to SID-4 and ran on 2026-12-13 after [Host PATH Parity](../../archive/host-path-parity/plan.md),
because a realistic acceptance command depends on that parity; it is recorded
[below](#live-linux-acceptance-turn-sid-4) with the CLI channel instead of a browser.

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
delivery is in progress; SID-2 is not ready — its ADR is Proposed and its
deployment layout is unvalidated.

| Readiness check | SID-1 | SID-4 | SID-2 |
| --- | --- | --- | --- |
| Plan Item with explicit acceptance criteria | Yes | Yes; the [Amendment 1 validation matrix](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read) | Yes |
| Non-goals and boundaries | Yes | Yes | Yes |
| Accepted ADR | [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md) | [ADR-034 Amendment 1](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read), accepted 2026-12-13 | [ADR-036](../../../decisions/adr-036-exec-session-files-write.md) is Proposed on 2026-12-13 and covers both Hosts; acceptance outstanding |
| Accepted Specification revision | [Applied](../../../specifications/attachments-support.md#published-image-artifacts) | [Revision 2](specification.md), accepted 2026-12-13 and [applied](../../../specifications/attachments-support.md#published-image-artifacts) during delivery | Missing |
| Spikes for remaining unknowns | None needed | [Complete](spike-results.md) | Complete for the proposed design: MXC grant behaviour measured on both Hosts on 2026-12-13 |
| Named deployment layout for the first release | Not applicable | Not applicable | Drafted in ADR-036 clause 2; provisioning not yet validated |

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| SID-1: Qualify Sandbox-enabled publication | Completed | Gate A. Registration condition plus the contract tests above, per ADR-034; owner confirmed completion on 2026-12-13. |
| SID-2: Deliver the `exec` Session grant boundary | In Progress | Gate B. [ADR-036](../../../decisions/adr-036-exec-session-files-write.md) is drafted and **Proposed**: one additive write root for the owning Session `files` on both Hosts through one new per-run input, limited to a provisioned Agent Home with protected ancestors, validated at grant time, withheld on conflict or ineligibility. Design only: implementation is not authorized until the owner accepts the ADR. |
| SID-3: End-to-end acceptance | Completed | One real Windows Turn with Sandbox on, run on 2026-12-13 through the WebSocket client: `exec` generated the PNG, `publish_image` published it, Chrome previewed the artifact and its native download was byte-identical. Recorded [below](#live-windows-acceptance-turn-sid-3). The Turn reached the Session work directory through a configured `write` grant, because `exec` still has no per-run Session grant, so this satisfies the acceptance step without qualifying Gate B; the dependency on SID-2 is therefore narrowed to the automatic grant. |
| SID-4: Publish an image on Linux | Completed | Same Gate A guarantee for Linux through a shared confined-read port. Spike completed on 2026-12-13; ADR-034 Amendment 1 and specification revision 2 accepted on 2026-12-13 and implemented: shared `readConfinedFile` port, POSIX walk selected by capability, Host-specific relative-path shape rule, dual-Host contract matrices; the checks executed for that delivery are recorded [below](#recorded-checks-sid-4-delivery). The live Linux acceptance Turn completed on 2026-12-13 and is recorded [below](#live-linux-acceptance-turn-sid-4); the Linux `PATH` parity it depends on moved to [Host PATH Parity](../../archive/host-path-parity/plan.md). |

## Recorded checks (SID-4 delivery)

Run on 2026-12-13 while delivering the SID-4 implementation commit; the Linux
rows were re-confirmed on the same date when this table was written. The counts
are each run's output.

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | Passed |
| `npx vitest run --config vitest.unit.config.ts src/core/session/SessionManager.lifecycle.test.ts src/runtime/RuntimeApp.intake.test.ts` on Windows | 72 passed, 1 skipped (73). The skip is the Linux-only case in `SessionManager.lifecycle.test.ts`. |
| The same command on Linux (WSL Ubuntu 24.04) | 72 passed, 1 failed (73): the pre-existing `keeps scratch files out of Session files when Sandbox policy permits host temp writes` case, which fails in `resolveSandboxConfig` with `Invalid sandbox configuration: write[0]` and is unchanged by this work. |
| The same two files on Linux with `-t publish` | 6 passed, 67 skipped: the png and gif publication cases, Sandbox-enabled publication with escaping-path rejection, the unregistered and disabled publisher scenarios, and the Fork reclamation-scan case. |
| `git diff --check` | Clean |

The Linux failure in that table was a test-scenario defect, not a product defect: the case
configured the host temp root, which Linux rejects. It was fixed with [Host PATH
Parity](../../archive/host-path-parity/plan.md#recorded-checks-hpp-1-delivery), whose three-directory run
now has no failing case on either Host.

Live browser acceptance of the sandboxed path remains unverified on both Hosts.

## Live Linux acceptance Turn (SID-4)

Run on 2026-12-13 inside WSL Ubuntu 24.04 with `bubblewrap`, Node 24.21.0 and
the built-in provider pointed at `http://127.0.0.1:4011/v1`
(`deepseek-v4.1-flash`, `openai-chat-completions`). The agent home was started
with `agents.sandbox = { enabled: true, network: 'none', read: [], write:
["<agent home>/work"], deny: [] }`, so the Turn could reach only the Session
work directory, the shared Exec temporary directory and the derived dependency
reads.

| Check | Result |
| --- | --- |
| The Turn really ran sandboxed | Inside `exec`, `readlink /proc/self/ns/pid` returned `pid:[4026532270]` against `pid:[4026532265]` on the same Host; `/tmp` listed only `my-agent-exec-*` and `my-agent-tmp`; `HOME` was `/tmp/my-agent-exec-…/home`; `/` was the trimmed sandbox root; `TMPDIR` was `/tmp/my-agent-tmp` per [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) |
| Agent Home is not mounted whole | `ls <agent home>` inside `exec` showed only the granted `work/` directory, and a script placed directly in the agent home was not readable there |
| Generation | `exec` wrote `accept.png` into `work/<sessionId>/files/`; the file starts with `89 50 4e 47 0d 0a 1a 0a` and is 70 bytes |
| Publication | `publish_image` with the relative path `accept.png` returned `Published image: "accept.png"` after Manual approval, and the Session record carries `image_attachment`, `image/png`, 70 bytes, 1×1 |
| Committed bytes | The artifact under `attachments/<id>` is byte-identical to the work file (`cmp`) and starts with the same signature |
| Not exercised | The Turn ran through the CLI channel, so Linux had no browser preview or download; that remains unverified on both Hosts and stays with SID-3 for Windows |

The same probe showed that `exec` can read `/etc/shadow` as the runtime user.
That is the OS baseline access the sandbox already reports rather than something
this Change introduced.

## Live Windows acceptance Turn (SID-3)

Run on 2026-12-13 on Windows with the compiled host, the built-in provider on
`http://127.0.0.1:4011/v1` (`deepseek-v4.1-flash`, `openai-chat-completions`) and
the WebSocket client on `127.0.0.1:8787`. The agent home started with
`agents.sandbox = { enabled: true, network: 'none', read: [], write:
["<agent home>/work"], deny: [] }`.

| Check | Result |
| --- | --- |
| Sandbox environment | `exec` saw `TEMP=<host temp>\my-agent-tmp`, the shared Exec temporary directory of [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md), and resolved `node` on `PATH` to the Runtime Node directory |
| Generation | `exec` wrote `accept.png` into `work/<sessionId>/files/` in 70 bytes using that Node runtime; no Pillow was needed |
| Publication | `publish_image` with the relative path `accept.png` returned `Published image: "accept.png"` after Manual approval, and the Session record carries `image_attachment`, `image/png`, 70 bytes, 1×1 |
| Client rendering | The WebSocket client listed the Session, expanded the publication, and its preview loaded the artifact at 1×1 |
| Chrome | Chrome decoded the preview (`naturalWidth`/`naturalHeight` 1×1) and its native download of the artifact produced 70 bytes with the PNG signature |
| Byte identity | The work file, the committed attachment and the Chrome download are the same 70 bytes |
| Not exercised | Sandboxed preview and download on Linux, which no Turn has covered |


## Related contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md)
- [Attachments Support](../../../specifications/attachments-support.md#published-image-artifacts)
- [ADR-031 Shared Sandbox Filesystem Plan](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
- [ADR-033 Shared Exec Temporary Directory](../../../decisions/adr-033-exec-shared-temporary-directory.md)
- [ADR-034 Sandboxed Image Publication](../../../decisions/adr-034-sandboxed-image-publication.md)

Process authority: [Development Workflow](../../../governance/development-workflow.md).