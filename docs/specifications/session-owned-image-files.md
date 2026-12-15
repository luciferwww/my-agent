# Session-Owned Image Files Specification

> Status: Stable Authority
> Contract status: Implemented and validated on the recorded Windows, Ubuntu WSL, and browser scope
> Owner: Project owner
> Related: [Plan](../changes/archive/session-owned-image-files/plan.md), [ADR-038](../decisions/adr-038-session-owned-image-files.md)
> Current implementation: This specification describes the current implementation; [Attachments Support](attachments-support.md) is superseded.

## Purpose and observable outcome

Uploaded image bytes belong to the owning Session's existing work directory
rather than a global attachment repository. The Model receives visual image
blocks only when a request is built, while durable messages retain a reusable
path. The WebSocket client can render an OS-readable local image referenced in
Assistant Markdown regardless of where it is stored.

## Scope

- User-provided PNG, JPEG, WebP and GIF images accepted through existing
  Channel upload flows on every Host that currently accepts them.
- Session-owned storage, message references, model projection/replay, and
  Channel-specific preview of OS-readable local images.
- Removal of the global `AttachmentStore` and `publish_image` snapshot flow.

## Non-goals

- Legacy image-history migration or fallback.
- General file upload/download, URL fetching, PDFs, OCR, native Model output,
  or a persistent media repository.
- Making every Channel render images or applying Agent tool permissions to
  user-facing previews.
- Adding a shared Channel preview API, preview-specific Model output, or a
  publication tool.
- Changing Provider wire formats or replacing transient Model image blocks
  with filesystem paths.

## Boundaries and dependency direction

- **Channel** validates wire shape and owns transport-specific upload and
  display behavior. It never writes uploads directly into Agent Home.
- **Media** validates image bytes, inspects metadata, selects a still frame for
  animation, and derives bounded Model projections. It does not own persistent
  Session paths.
- **Session Manager** owns Session work-directory paths and confined,
  bounded, atomic file operations on each current upload Host. It validates
  Session lifecycle and prevents cleanup from racing active reads/writes.
- **Runtime** admits all-or-nothing messages on every current upload Host.
  User previews do not acquire Agent tool authorization.
- **Runner** selects required and optional images under image and context
  budgets. It does not know Channel HTTP routes.
- **WebSocket Channel** maps eligible local image references to its same-origin
  preview route and reads them using the service process's OS permissions,
  regardless of location. Other Channels may leave the path as text.
- **Vue** renders only safe Channel-resolved URLs; a `file://` URI is never a
  browser fetch target.

## Proposed structural contract

The persisted semantic shape is:

```ts
{
  type: 'image_file';
  path: 'work/<sessionId>/files/attachments/<messageId>-<ordinal>.<ext>';
  mediaType: SupportedImageMime;
  byteLength: number;
  dimensions: { width: number; height: number };
}
```

The path is Agent Home-relative, uses a canonical serialized separator, and is
resolved by Session-owned code against the Session work root. It is not a
grant. Do not persist Base64, an image-specific server ID, or an arbitrary
absolute filesystem path.

## Behavior and invariants

### Upload admission and persistence

1. Allocate the server message ID before storing images. Preserve the current
   PNG/JPEG/WebP/GIF wire allowlist, maximum of 20 images,
   10 MiB decoded per image and total, and current inbound frame bound.
2. Validate every image and prepare every stored representation before the
   message is visible. A malformed image, limit violation, failed conversion,
   or failed file write rejects the complete message. It must not enqueue,
   broadcast successful attachment metadata, or persist a partial message.
3. Preserve still-image bytes. For animation, store only the current
   full-resolution static PNG representation (GIF/WebP first frame; APNG
   default image). Keep input validation independent from Model projection.
4. Store under the existing `work/<sessionId>/files/` root, in a flat
   `attachments/` directory. Use the already allocated server message ID and
   image ordinal in `<messageId>-<ordinal>.<ext>` filenames. This avoids a
   per-message directory while keeping names unique. Derive extension from
   validated stored MIME, not a user-supplied filename. Preserve block order.
5. Persist the relative path and metadata in the user message. The initial
   Model input contains the same visual image block as today and the text hint
   `Image file: <Agent Home-relative path>`. Do not place image bytes in JSONL, ordinary
   realtime/history events, or logs.
6. A path is mutable: a later Model read or preview reads the file's current
   bytes. If it has been removed or replaced, report the read/preview outcome;
   do not silently substitute an old snapshot.

### Model projection, replay, and context

- Keep `read_image` as a separate authorized Model-facing tool. It may read
  local images outside Session files, such as `C:\temp` or `C:\dev\proj1`,
  subject to the existing Agent tool authorization and sandbox policy.
  User preview is a separate operation governed by OS permissions.
- Project file bytes through the existing `prepareModelImage` semantics:
  compatible static PNG/JPEG is reused within limits; other or oversized input
  is bounded to 2000 px longest side and 2 MiB while preserving PNG alpha and
  current JPEG quality behavior.
- Keep limits of 20 image occurrences and 16 MiB encoded image fields per
  Model request, including protocol prefixes where applicable. Keep image
  token estimation based on the projected dimensions and the existing
  conservative context-budget path.
- Required images from the current input remain required and are explicitly
  rejected if they cannot fit; optional history images may not cause text
  pruning or compaction.
- Automatic replay examines only the two immediately preceding user Turns in
  retained Model history. Text-only Turns count, tool rounds do not. Newer
  eligible images get priority while message order remains stable. Optional
  images that are over budget or unavailable use the existing short omission
  placeholder and aggregate notice behavior. Revalidate changed files from
  their actual bytes and dimensions; omit a file that is no longer a valid
  supported image.
- Re-evaluate the exact request after steering, tool-result pruning,
  compaction and overflow retry as current Runner behavior requires. The
  text-only compaction summary remains text-only.

### Channel preview and Markdown

- The Model emits ordinary Markdown image syntax with a local file reference.
  Each Channel decides whether and how to display it. URL mapping and
  transport are internal to that Channel and do not change the stored Markdown.
- WebSocket preview URLs are same-origin. The Channel chooses the URL shape;
  the prefix, path encoding, and presence of a visible Session ID or file
  extension are not part of the contract.
- Markdown image references must resolve to absolute local paths. Relative
  paths are rejected rather than being guessed relative to Session files,
  Agent Home, or a tool's current working directory.
- Read regular local files using the service process's OS permissions, with no
  fixed preview root. Do not invoke Agent tool approval or Sandbox policy for
  user preview. Reject OS read failures, unsupported image formats, and files
  beyond the existing bounded image size. URL encoding is not authorization.
- Return an inline image response with the validated MIME, bounded transfer,
  and browser-safe headers. Determine MIME from the image bytes, not the URL.
  Mutable files should not be cached as immutable snapshots.
- On every Model or preview read, inspect the actual bytes and use their
  current format and dimensions; persisted metadata is not authority for
  projection or MIME.
- Vue's Markdown renderer may emit `<img>` only for a URL returned by its
  Channel mapping. Unresolved or unreadable `file://` references
  do not load. Raw HTML remains escaped and links keep their
  existing safe-protocol policy.
- An Assistant Markdown image reference requests a preview without tool
  approval. No directory scan or implicit publication of every tool output
  occurs.
- CLI output and other Channels may keep ordinary text/path behavior.

## Lifecycle and resource ownership

- Session Manager creates the Session's `files/attachments/` directory only
  for a persisted/live Session. It owns safe path resolution and writes.
- Session-owned upload storage must preserve availability on every Host that
  currently accepts image uploads.
- An admitted read/write of a Session work file must be protected from
  whole-Session-directory cleanup. Cleanup must not reclaim a directory while
  a queued/claimed message, active Turn, Channel read, or write is using it.
  Previewing a file outside Session work does not transfer ownership.
- The existing orphan work-directory sweep remains the only directory-level
  reclamation mechanism in this slice. No separate image-reference index,
  per-file attachment sweep, or attachment-publication drain survives.
- User-uploaded files remain until the owning Session work directory is
  removed. No per-image garbage collection is added.
- Forks do not copy referenced image files. References remain owned by their
  source Session, following existing Fork and Session-deletion behavior.

## Failure, Abort, deadline, and concurrency semantics

- Validation/storage failures are surfaced as the existing Channel rejection
  shape, with the whole message rejected.
- A message is not enqueued or persisted until every image write completes.
  Individual writes are atomic; failed or aborted intake may leave completed
  unreferenced files for normal Session cleanup. No cross-file transaction or
  per-image collector is added.
- A Model read or Channel preview that loses the race to Session removal or
  file replacement fails explicitly; optional history replay may omit the
  unavailable image as it does for other optional projections.
- No broad catch, empty-image fallback, or success-shaped preview response.

## Security and capabilities

- Stored upload references resolve against the owning Session work root and
  use bounded, confined file operations.
- Agent tool approval and Sandbox constrain Agent operations, not user-facing
  previews. The service process's OS account determines which local image
  files can be read; it is not necessarily the browser user's OS identity.
- The existing Channel network/authentication boundary is unchanged and must
  be protected by the deployment. The preview route is available whenever the
  Channel is enabled, with no separate opt-in or request authentication at the
  route. Deployments must protect the HTTP route as well as WebSocket access;
  do not expose the listener to untrusted clients. OS file permissions do not
  authenticate HTTP requesters: anyone able to access the relay could request
  images readable by the service account. Model-generated Markdown can also
  trigger a preview of an OS-readable file that Agent tool policy would deny.
  The relay is image-only, not a general file server or a proxy for remote URLs.

## Compatibility and migration

- Sessions containing old attachment or image artifact records are unsupported
  after cutover. There is no migration, fallback, dual-read/write, or dedicated
  legacy detection or diagnostic. Sessions without those records retain their
  existing behavior.
- Existing `<agentHome>/attachments/` files are left untouched and are not
  read by the new Runtime.
- In-place rollback with new image-bearing Transcripts is unsupported. Restore
  pre-cutover state if rollback is required.

## Acceptance and validation

See the acceptance criteria and validation scope in the
[Plan](../changes/archive/session-owned-image-files/plan.md).
Detailed focused tests will be attached to each Plan Item before Delivery.

## Remaining acceptance gates

The [Plan](../changes/archive/session-owned-image-files/plan.md) records the
focused tests and the Ubuntu WSL browser upload, live-preview, and history
reload smoke test. All acceptance gates for this Change were validated and
owner-approved for closeout on 2026-12-15; none remain open.
