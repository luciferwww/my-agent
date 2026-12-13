# Specification Revision: Sandboxed image publication

> Status: Accepted; revision 1 applied to `docs/specifications/attachments-support.md` on 2026-12-13
> Type: Contract revision for a Stable Specification
> Applies to: `docs/specifications/attachments-support.md`
> Related decision: [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md)
> Related Plan: [plan.md](plan.md), items SID-1 and SID-4
> Revision 2: Linux availability, accepted by the owner on 2026-12-13; applied to the authority document with the SID-4 delivery.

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

> On Windows and Linux, the built-in `publish_image` is available in eligible root Chat Turns with a system prompt, with or without Sandbox. It accepts one relative image path in that Session's `work/<sessionId>/files/` directory under Agent Home. Relative paths follow the Host's own separators and reserved characters, so a backslash is an ordinary filename character on Linux and a name that Windows rejects may still be publishable there. It uses existing Manual approval and confined file reads. The declared read is admitted against the Turn's effective filesystem policy by pathname, and configured deny rules remain final. The read itself is drive-anchored on Windows and filesystem-root-anchored on Linux, refuses reparse traversal on Windows and symbolic-link traversal on Linux, refuses files with more than one link on both, and the bytes it returns are what the snapshot commits; no file identity is compared against the admission decision. Absolute/external paths, delegated Turns, and other Hosts are not enabled. If work-directory preparation fails, Runtime logs the failure and omits the tool for that Turn.

## 4. `attachments-support.md` — Validation scope (revision 2)

### Previous

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests for an allowed Session file, deny precedence with no committed artifact, and rejection of absolute and escaping paths; its live browser acceptance is not yet verified.

### Proposed

> Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests for an allowed Session file, deny precedence with no committed artifact, and rejection of absolute and escaping paths. Linux publication will be verified by the same contract tests, run on Linux, including the reader boundaries: a link at an intermediate or final component, a second link, and the byte limit. Live browser acceptance of the sandboxed path is not yet verified on either Host, and this sentence is rewritten in the past tense only once those tests have run.

## Validation for revision 2

- The shared contract-test matrix in [ADR-034 Amendment 1](../../../decisions/adr-034-sandboxed-image-publication.md#amendment-1-linux-confined-read), to be executed on Windows and Linux while delivering SID-4.
- Documentation diagnostics, link checks and `git diff --check`.
- Acceptance is design acceptance. The revision is applied to `docs/specifications/attachments-support.md` together with the delivery, after those tests pass, and its validation sentence is then written from the executed evidence, exactly as revision 1 was handled.
- Live browser acceptance of the sandboxed path remains with the plan items and does not gate this revision.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
