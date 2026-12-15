# ADR-038: Store Images as Session-Owned Files

> Status: Accepted; implementation delivered and validated on the recorded scope
> Decision date: 2026-12-14
> Owner: Project owner
> Acceptance: Design accepted after re-review; Delivery was subsequently authorized on 2026-12-14.
> Related Plan/Specification: [Session-Owned Image Files Plan](../changes/archive/session-owned-image-files/plan.md), [Session-Owned Image Files Specification](../specifications/session-owned-image-files.md)
> Supersedes at cutover: [ADR-032](adr-032-immutable-image-attachments.md) and [ADR-034](adr-034-sandboxed-image-publication.md)

## Context

The current image architecture persists user uploads and explicitly published
outputs in a global immutable `AttachmentStore`. Transcript and presentation
records reference server-issued IDs; Runtime coordinates reservations,
history retention and sweeping; Channels add separate image reads; published
outputs use a snapshot and artifact route.

This serves snapshot and cross-Session retention guarantees, but it duplicates
the existing Session work-file lifecycle. The Model's ability to see and
replay images is separately implemented by Runner projection, image-specific
request budgets, token estimation and selection of recent history. Reverting
those features to inline Base64 Transcript storage is not required to remove
the global store.

## Decision drivers

- Keep image files under the lifecycle owner that already owns Session work.
- Retain visual Model input and recent history replay without storing image
  bytes in JSONL.
- Let a capable Channel preview local images using the service process's OS
  permissions, independently of Agent tool approval and Sandbox.
- Remove the separate attachment and publication implementations rather than
  keep fallback paths.
- Make mutable-file, Fork, old-history and cutover consequences explicit.

## Options considered

1. Keep `AttachmentStore` and add a Markdown preview route. This preserves
   existing snapshot/retention complexity and does not address the user's
   request to remove the attachment architecture.
2. Return to Base64 image blocks in persisted Transcripts. This avoids
   `AttachmentStore`, but makes durable history and whole-file JSONL reads
   carry image bytes, and does not provide reusable paths.
3. Store uploaded image bytes in the owning Session's `files/` directory and
   persist path references in the Transcript. Runner reads/projects these files
   only when a Model request needs images. This reuses the existing Session
   work-directory lifecycle but makes upload references mutable and ties them
   to Session retention. Preview access is independent of storage.

## Decision

Choose option 3.

- Persist Session-owned upload paths and validated metadata, never Base64 image
  payloads or image-specific attachment IDs.
- Keep model projections and Provider image blocks transient; paths do not
  replace visual Model input.
- Keep `read_image` for authorized Model reads, but remove `publish_image` and
  immutable image artifact snapshots.
- The Model emits ordinary Markdown images. Each Channel owns rendering;
  there is no shared preview API. The WebSocket Channel relays OS-readable
  local images over same-origin HTTP without limiting previews to Session
  files or invoking Agent tool authorization or Sandbox policy. The route uses
  the existing listener without an additional access check or enablement
  switch. Inbound access protection remains a deployment responsibility.
  Other Channels may display paths as text.
- History containing old image attachment/artifact records is unsupported.
  No compatibility, migration, or dedicated detection is added.
- Leave existing `<agentHome>/attachments/` files untouched and unused; do not
  delete them automatically.
- Session files are mutable and follow the owning Session lifecycle; no
  global attachment-retention graph or cross-Session file retention is added.
- Forks do not copy image files; references remain owned by their source
  Session under existing Fork and Session-deletion behavior.
- Preserve image uploads on every Host that currently accepts them by adding
  confined Session-file writes where needed.

The preview URL shape is a WebSocket implementation detail. Existing
`<agentHome>/attachments/` files remain untouched and unused by the new Runtime.

## Consequences

### Positive

- Session owns uploaded images; previewing an existing file does not copy it
  or change its owner.
- JSONL remains small; text-only history and compaction do not load image
  payloads.
- The Model can re-read a path with the existing authorized image reader.
- The WebSocket UI can render Assistant Markdown images without carrying
  Base64 through ordinary events.
- `AttachmentStore` reservation, reference scan and snapshot publication
  machinery can be removed after all callers migrate.

### Negative

- A path may be overwritten or deleted; replays and previews then observe
  current bytes or fail rather than retaining a publication-time snapshot.
- Deleting the owning Session removes its files. Forks keep references to
  source-owned files without copying them or adding a retention mechanism.
- A new read/write and preview boundary must be correct across supported
  Hosts and races with whole-Session cleanup.
- Old attachment-backed image history will not work after the cutover. A
  previous build may not understand new Transcript references.
- OS file permissions apply to the service account, not the HTTP requester.
  Anyone who can reach the endpoint may request images that account can read;
  a Model-generated Markdown reference can also trigger a preview outside the
  Agent's tool permissions. Protect the existing Channel network boundary.

## Validation

The owner authorized Delivery on 2026-12-14. SIF-2 through SIF-6 are delivered
and validated on the recorded scope. Validation covers unchanged image
projection/replay budgets, complete-before-enqueue Session uploads,
OS-permission-based WebSocket live/history preview, and Windows/Linux
Session-file lifecycle behavior.

## Migration and rollback

No old image references are migrated or served. Do not retain both
AttachmentStore and Session-path implementations as compatibility paths.

Existing global attachment bytes remain untouched. In-place rollback with
new image-bearing Transcripts is unsupported; restore pre-cutover state if
rollback is required. Record the cutover and verify the supported history
scope before release.

## Follow-up

Current Architecture and the replaced parts of
[Attachments Support](../specifications/attachments-support.md) are being
aligned under SIF-6. ADR-032 and ADR-034 are superseded at this cutover.

Process authority: [Development Workflow](../governance/development-workflow.md).
