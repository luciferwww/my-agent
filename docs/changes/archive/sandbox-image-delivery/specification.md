# Specification Revision: Sandboxed image publication

> Status: Accepted; revisions 1, 2 and 3 applied to `docs/specifications/attachments-support.md` on 2026-12-13, revision 4 applied to `docs/specifications/sandbox-execution.md` on 2026-12-13
> Type: Contract revision for a Stable Specification
> Applies to: `docs/specifications/attachments-support.md`, `docs/specifications/sandbox-execution.md`
> Related decisions: [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md), [ADR-036](../../../decisions/adr-036-exec-session-files-write.md)
> Related Plan: [plan.md](plan.md), items SID-1, SID-2, SID-3 and SID-4
> Revision 2: Linux availability, accepted by the owner on 2026-12-13 and applied to the authority document on 2026-12-13 during the SID-4 delivery.
> Revision 3: validation scope after the two live Turns, accepted by the owner and applied to the authority document on 2026-12-13 during the SID-3 delivery.
> Revision 4: the Session files write grant for Sandboxed `exec` and the Exec projection sentence that carries it, accepted by the owner on 2026-12-13 and applied to the authority document on 2026-12-13 per [ADR-036](../../../decisions/adr-036-exec-session-files-write.md).

## 1. `attachments-support.md` — Published image Artifacts, availability

### Previous

> On Windows with sandboxing disabled, the built-in `publish_image` is available
> in eligible root Chat Turns with a system prompt. It accepts one relative image
> path in that Session's `work/<sessionId>/files/` directory under Agent Home. It
> uses existing Manual approval and confined file reads. Absolute/external paths,
> delegated Turns, sandboxed publication, and other Hosts are not enabled. If
> work-directory preparation fails, Runtime logs the failure and omits the tool
> for that Turn.

### Proposed

> On Windows, the built-in `publish_image` is available in eligible root Chat
> Turns with a system prompt, with or without Sandbox. It accepts one relative
> image path in that Session's `work/<sessionId>/files/` directory under Agent
> Home. It uses existing Manual approval and confined file reads. The declared
> read is admitted against the Turn's effective filesystem policy by pathname,
> and configured deny rules remain final. The read itself is drive-anchored,
> refuses reparse traversal and multiply linked files, and the bytes it returns
> are what the snapshot commits; no file identity is compared against the
> admission decision. Absolute/external paths, delegated Turns, Linux and other
> Hosts are not enabled. If work-directory preparation fails, Runtime logs the
> failure and omits the tool for that Turn.

## 2. `attachments-support.md` — Validation scope

### Previous

> The Windows publishing tool was verified with still PNG and animated GIF work
> files using a fixture model. Chrome decoded the published PNG and saved a
> byte-identical copy via native download.

### Proposed

> The Windows publishing tool was verified with still PNG and animated GIF work
> files using a fixture model, with Sandbox disabled. Chrome decoded the
> published PNG and saved a byte-identical copy via native download.
> Sandbox-enabled publication was verified by contract tests for an allowed
> Session file, deny precedence with no committed artifact, and rejection of
> absolute and escaping paths; its live browser acceptance is not yet verified.

## Validation for revision 1

- Contract tests listed in [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md) under Validation, executed while delivering SID-1.
- Documentation diagnostics, link checks and `git diff --check`.
- The live Sandbox-on browser acceptance belongs to item SID-3 and does not gate
  this revision.

## 3. `attachments-support.md` — Published image Artifacts, availability (revision 2)

### Previous

> On Windows, the built-in `publish_image` is available in eligible root Chat Turns with a system prompt, with or without Sandbox. It accepts one relative image path in that Session's `work/<sessionId>/files/` directory under Agent Home. It uses existing Manual approval and confined file reads. The declared read is admitted against the Turn's effective filesystem policy by pathname, and configured deny rules remain final. The read itself is drive-anchored, refuses reparse traversal and multiply linked files, and the bytes it returns are what the snapshot commits; no file identity is compared against the admission decision. Absolute/external paths, delegated Turns, Linux and other Hosts are not enabled. If work-directory preparation fails, Runtime logs the failure and omits the tool for that Turn.

### Proposed

> On Windows and Linux, the built-in `publish_image` is available in eligible root Chat Turns with a system prompt, with or without Sandbox. It accepts one relative image path in that Session's `work/<sessionId>/files/` directory under Agent Home. Relative paths follow the Host's own separators and reserved characters, so a backslash is an ordinary filename character on a POSIX Host and a name that Windows rejects may still be publishable there. It uses existing Manual approval and confined file reads. The declared read is admitted against the Turn's effective filesystem policy by pathname, and configured deny rules remain final. The read itself is drive-anchored on Windows and filesystem-root-anchored on a POSIX Host, refuses reparse traversal on Windows and symbolic-link traversal on a POSIX Host, refuses files with more than one link on both, and the bytes it returns are what the snapshot commits; no file identity is compared against the admission decision. The read dispatch holds no platform allowlist, so another POSIX Host reaches the same walk and only its own native capability decides; Linux is the only POSIX Host verified. Absolute/external paths and delegated Turns are not enabled, and no other Host registers the tool today because it does not prepare Session work directories. If work-directory preparation fails, Runtime logs the failure and omits the tool for that Turn.

## 4. `attachments-support.md` — Validation scope (revision 2)

### Previous

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests for an allowed Session file, deny precedence with no committed artifact, and rejection of absolute and escaping paths; its live browser acceptance is not yet verified.

### Proposed

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests for an allowed Session file, deny precedence with no committed artifact, and rejection of absolute and escaping paths. Linux publication will be verified by the same contract tests, run on Linux, including the reader boundaries: a link at an intermediate or final component, a second link, and the byte limit. Live browser acceptance of the sandboxed path is not yet verified on either Host, and this sentence is rewritten in the past tense only once those tests have run.

## Validation for revision 2

- The shared contract-test matrix in [ADR-034 Amendment 1](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read), to be executed on Windows and Linux while delivering SID-4.
- Documentation diagnostics, link checks and `git diff --check`.
- Acceptance is design acceptance. The revision was applied to `docs/specifications/attachments-support.md` during delivery of SID-4, after those tests passed, and its validation sentence records the executed evidence, exactly as revision 1 was handled.
- Live browser acceptance of the sandboxed path remains with the plan items and does not gate this revision.

## 5. `attachments-support.md` — Validation scope (revision 3)

### Previous

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests on Windows and Linux for an allowed Session work file with a byte-identical round trip, deny precedence with no committed artifact, and rejection of absolute and escaping paths, and the reader boundaries — a link at an intermediate or final component, a second link, and the byte limit — were verified by the Session lifecycle matrix on both Hosts, with Linux also refusing a symbolic link and a second link as the source. Live browser acceptance of the sandboxed path is not yet verified on either Host.

### Proposed

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests on Windows and Linux for an allowed Session work file with a byte-identical round trip, deny precedence with no committed artifact, and rejection of absolute and escaping paths, and the reader boundaries — a link at an intermediate or final component, a second link, and the byte limit — were verified by the Session lifecycle matrix on both Hosts, with Linux also refusing a symbolic link and a second link as the source. Sandbox-enabled publication was also verified by one live Turn on each Host: on Linux a Turn through the CLI channel generated a PNG in the Session work directory and published it with a byte-identical committed artifact, and on Windows a Turn through the WebSocket client did the same while Chrome decoded the published image and saved a byte-identical copy through its native download. Both live Turns reached the Session work directory through a configured `write` grant, because `exec` still has no per-run Session grant under Sandbox. A Linux browser preview and download of the sandboxed path is not yet verified.

## Validation for revision 3

- The two live Turns recorded in [the plan](plan.md#live-windows-acceptance-turn-sid-3) and
  [the SID-4 record](plan.md#live-linux-acceptance-turn-sid-4).
- Acceptance is design acceptance. The owner accepted the revision and it was applied to the
  authority document on 2026-12-13 during the SID-3 delivery.

## 6. `sandbox-execution.md` — Session files write grant (revision 4)

### Previous

> The grant does not override configured read-only or denied paths, does not apply to delegated Turns, and is never projected into the `exec` plan.

### Proposed

> The grant does not override configured read-only or denied paths and does not apply to delegated Turns. When Sandbox is enabled, `exec` for a root Chat Turn also receives that Session's `work/<sessionId>/files` as one additive write root for that run. Runtime resolves the root from Agent Home, requires that exact shape, and rejects a link, junction or other reparse point at any component. The rule applies for the launch only: nothing is recorded on the directory, and no handle or lease is held. If the root fails validation the grant is not applied, the command still runs under baseline policy, and the result reports that Session files were unavailable.

## 7. `sandbox-execution.md` — Exec projection boundary (revision 4)

### Previous

> ...the Exec adapter projects its MXC filesystem request from the same plan. ... the shared temporary directory is the single native exception, authored in the plan so host tools and Exec consume one grant.

### Proposed

> ...the Exec adapter projects its MXC filesystem request from the same plan, plus at most one per-run Session files root that is checked against the plan before it is projected. ... the shared temporary directory is the single native exception, authored in the plan so host tools and Exec consume one grant, and the per-run Session files root is the single per-run exception, projected for that launch only.

## Validation for revision 4

- The backend behaviour measured for [ADR-036](../../../decisions/adr-036-exec-session-files-write.md) on 2026-12-13: writes inside the granted directory, denial above it, no rename of the granted directory or its parent from inside the sandbox, no residue after the run, and neither Host handing the grant to a replacement directory.
- Acceptance is design acceptance. The owner accepted the revision and it was applied to the authority document on 2026-12-13 before implementation.
- The Exec projection sentence changed with it, because [ADR-031](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md) made the plan the only authored model; [ADR-036](../../../decisions/adr-036-exec-session-files-write.md) records that amendment in its own front matter.
- The live Turns that qualify the delivered grant remain with [the plan](plan.md), item SID-2, and do not gate this revision.
- Delivery evidence on 2026-12-13, recorded in [the plan](plan.md#recorded-checks-sid-2-delivery): the focused unit and real-sandbox integration cases, and one live Turn on each Host with an empty `write` list that wrote into and read back `work/<sessionId>/files`.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
