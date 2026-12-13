# Specification Revision: Sandboxed image publication

> Status: Accepted; applied to `docs/specifications/attachments-support.md` on 2026-12-13
> Type: Contract revision for a Stable Specification
> Applies to: `docs/specifications/attachments-support.md`
> Related decision: [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md)
> Related Plan: [plan.md](plan.md), item SID-1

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

## Validation for this revision

- Contract tests listed in [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md) under Validation, executed while delivering SID-1.
- Documentation diagnostics, link checks and `git diff --check`.
- The live Sandbox-on browser acceptance belongs to item SID-3 and does not gate
  this revision.

Process authority: [Development Workflow](../../../governance/development-workflow.md).
