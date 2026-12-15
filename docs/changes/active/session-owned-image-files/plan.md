# Session-Owned Image Files

> Status: Accepted; Architecture Slice delivered and closed on 2026-12-15; not archived.
> Owner: Project owner
> Accepted design: [ADR-038](../../../decisions/adr-038-session-owned-image-files.md)
> Accepted contract: [Specification](../../../specifications/session-owned-image-files.md)
> Process: [Development Workflow](../../../governance/development-workflow.md)

## Purpose

Replace the global immutable image `AttachmentStore` and the separate
`publish_image` snapshot flow with image files owned by each Session's existing
work directory. The goal is to keep image paths reusable by the model, render
eligible local images in the WebSocket client's Markdown replies, and remove
the parallel attachment/artifact storage and retention system.

This is a design Change, not a rollback to the old inline-Base64 Transcript
implementation. Base64 remains a transport representation at the inbound
Channel boundary and, where required, in transient Provider requests. It is not
the durable image reference.

## Owner-confirmed direction

- Remove `AttachmentStore`, its attachment-ID persistence/read/retention path,
  and `publish_image` with its immutable artifact snapshots.
- Do not migrate or replay old attachment/artifact image records. No legacy
  image fallback or dual-read/write path is planned. Sessions containing
  those records are unsupported; no dedicated legacy detection or diagnostic
  is required. The operator handles old Sessions before cutover.
- Preserve the current model-facing image capabilities: projection, token and
  request budgets, required-current-image behavior, and optional recent-Turn
  replay. The storage change must not roll these back.
- Keep `read_image` able to read authorized local images outside Session files
  (for example `C:\temp` or `C:\dev\proj1`), subject to the existing file
  authorization and sandbox policy. Model reads and user previews are
  separate operations.
- D-2 resolved: The Model emits ordinary Markdown image syntax. Each Channel
  decides how to render it; there is no shared preview API or publication tool.
- WebSocket preview is an image-only relay for a local personal assistant.
  It reads under the service process's OS account, without Agent tool
  authorization, Sandbox policy, or a separate preview approval. The Session
  directory is where uploads are stored, not a preview allowlist. The relay
  uses the existing listener without a new access check or opt-in; deployment
  owns inbound access protection.
- Forks do not copy image files; references remain owned by their source
  Session under existing Fork and Session-deletion behavior.
- Preserve image-upload availability on every Host that currently accepts
  image uploads. Add the required confined Session-file writes on those Hosts
  rather than silently disabling upload.
- Existing `<agentHome>/attachments/` files are left untouched on upgrade.
  The new Runtime does not read or migrate them; no automatic deletion is
  added.
- Do not add a per-image garbage collector or cross-file transaction. Do not
  enqueue or persist a message until all its image writes have completed;
  failed writes may leave unreferenced files for normal Session cleanup.

## Current evidence

The following are source-verified facts (`[V]`); they describe the current
implementation, not the target contract.

| Area | Current behavior and source |
|---|---|
| Upload wire format | WebSocket sends ordered text/image blocks; image bytes arrive as Base64 (`extensions/websocket-channel/client/src/App.vue`, `src/core/channel/types.ts`). |
| Admission | `storeInboundMessage` validates count, decoded sizes, MIME and headers, converts animated uploads to a full-resolution still PNG, and stores each image (`src/core/media/attachment-pipeline.ts`). Runtime rejects the entire message on validation/storage failure (`src/runtime/RuntimeApp.ts`). |
| Durable reference | Transcript records contain `image_attachment` metadata with a server-issued `attachmentId`, not image bytes or a file path (`src/core/media/attachment-store.ts`, `src/core/session/transcript.ts`). |
| Model projection | Runner loads current and selected history images from `AttachmentStore`, then creates transient Provider image blocks via `prepareModelImage` (`src/core/runner/AgentRunner.ts`, `src/core/media/model-image.ts`). |
| Recent replay | Optional replay considers the preceding two user Turns (text-only Turns count; tool rounds do not), prioritizes newer candidates, and respects request and context budgets (`src/core/runner/AgentRunner.ts`, `src/core/runner/context/model-image-budget.ts`, `src/core/runner/context/token-estimation.ts`). |
| Session lifetime | `SessionManager` already prepares `work/<sessionId>/files/` and sweeps a whole work directory only after its owning Session disappears and no active execution tree protects it (`src/core/session/SessionManager.ts`, `src/runtime/composition/runtime-builder.ts`). |
| Upload preview | WebSocket history/live previews currently use an ID-correlated attachment read and browser object URLs (`extensions/websocket-channel/WebSocketChannel.ts`, `extensions/websocket-channel/client/src/client/attachment-reads.ts`, `extensions/websocket-channel/client/src/components/HistoryAttachment.vue`). |
| Published preview | `publish_image` snapshots a work file into the same store; an HTTP artifact route and `ArtifactActions` expose it (`src/runtime/session/publish-image.ts`, `extensions/websocket-channel/WebSocketChannel.ts`, `extensions/websocket-channel/client/src/components/ArtifactActions.vue`). |
| Existing image reader | `read_image` reads an authorized local path and supplies image content to the model. Its model-image projection currently imports attachment-specific types/constants; it is not the publication tool (`src/builtins/tools/environment/filesystem/read-image-tool.ts`, `src/core/media/model-image.ts`). |
| Markdown | Vue currently escapes Markdown image syntax to its alt text. The browser cannot fetch a `file://` URL from an HTTP page; the spike confirmed an approved HTTP mapping works (`extensions/websocket-channel/client/src/client/markdown.ts`). |

### Why not restore inline Base64 history

The earlier inline path couples durable Transcript size to image bytes and
causes text-only operations to read/parse those bytes. The current two-stage
design instead persists a small reference and constructs image blocks only
when a model request needs them. Preserve that separation while changing the
reference from an attachment ID to a Session-owned path.

## Proposed design

The accepted contract is linked above; the sequence below is the proposed
implementation approach.

1. Allocate the existing server message ID before writing, then store
   validated uploads below the existing Session work root, initially
   `work/<sessionId>/files/attachments/<messageId>-<ordinal>.<ext>`. Keep the
   directory flat; use the existing server message identity and content-block
   order rather than minting an image-specific ID or a directory per message.
   Derive the extension from the validated stored MIME.
2. Persist a typed path reference and safe metadata in the user-message
   Transcript. Do not persist Base64. The model-facing projection supplies the
   image block and a text hint `Image file: <Agent Home-relative path>`, so the
   model can call `read_image` again later.
3. Keep still-image bytes unchanged and retain only the existing normalized
   still frame for animation. Continue to apply the model-specific projection
   independently when constructing each Provider request.
4. The WebSocket Channel accepts absolute local paths and absolute `file://`
   references in Markdown. Reject relative paths rather than guessing whether
   they are based on Session files, Agent Home, or a tool's current directory.
   Serve OS-readable local images through a same-origin HTTP route with bounded
   reads and image validation. Do not restrict preview to Session files or use
   Agent tool authorization. The Channel chooses the URL shape.
5. Render eligible Markdown image references as `<img>` in Vue. A failed
   read does not fall back to a raw `file://` URL. Other
   Channels may keep displaying the path as text.
6. Remove explicit `publish_image` publication. A readable image referenced
   in an Assistant Markdown reply can be previewed without creating an
   immutable snapshot or a separate Tool Result artifact.

## Keep / replace / remove

| Disposition | Scope |
|---|---|
| **Keep** | Upload format allowlist, count/decoded-byte limits, atomic message rejection, MIME/header validation, animation-to-still normalization, and order preservation. |
| **Keep** | Model image capability selection, 2000 px / 2 MiB per projected image limits, 20 image / 16 MiB encoded request limits, image token estimation, context overflow behavior, and optional replay of the preceding two user Turns. |
| **Keep** | `read_image` as an authorized model-facing file reader. Decouple its shared image projection and raw-byte limit from `AttachmentStore` naming/types. |
| **Keep and extend** | Session work-directory preparation and whole-directory lifecycle cleanup. Add Session-owned confined upload writes; do not expose a message until all its image writes complete. |
| **Replace** | `image_attachment` / `attachmentId` Transcript references with a Session-relative image-file reference. A message's first model input includes both the visual block and its reusable path. |
| **Replace** | ID-correlated WebSocket upload-image reads and browser object-URL cache for persisted previews with Channel-owned Markdown image rendering and an OS-permission-based local-image relay. Keep draft-local browser object URLs before upload. |
| **Replace** | Vue's alt-text-only Markdown image handling with safe rendering for Channel-resolved image URLs. Preserve current HTML/link safety and block raw `file://` loading. |
| **Remove** | Global `AttachmentStore` runtime use, reservations/publication drain/reclaimer, transcript retention scans, and attachment-only Runtime/bootstrap/Runner wiring. Leave existing Agent Home `attachments/` data untouched; the new Runtime does not read it. |
| **Remove** | `publish_image`, its explicit approval/publication path, immutable output snapshot/artifact references, artifact-only HTTP route/UI, and prompt instructions advertising the publisher. |
| **Remove** | Old `image_attachment` and artifact decoding/replay compatibility. No migration from old attachment IDs to files and no old-image replay fallback. |
| **Remove** | The unused inline image optimization helper and `ATTACHMENT_INLINE_THRESHOLD_BYTES`; retain upload validation and animated-image normalization coverage. |

## Source impact inventory

This is the initial direct-caller inventory (`[V]`), not a permanent file
deletion checklist. Delivery must rerun symbol searches and follow callers.

| Owner | Current attachment responsibilities to migrate/remove |
|---|---|
| Media | `src/core/media/attachment-store.ts`, `attachment-pipeline.ts`, `model-image.ts`, `constants.ts`, and their tests. Keep image sniffing, animation handling, projection, and request-relevant constants independent of storage. |
| Runtime intake | `src/runtime/RuntimeApp.ts`, `src/runtime/summarize-assembled.ts`, `src/runtime/types.ts`, `src/runtime/composition/bootstrap.ts`, `src/runtime/composition/runtime-builder.ts`; queue reservations and live-attachment cleanup. |
| Runner | `src/core/runner/AgentRunner.ts`, `src/core/runner/types.ts`, model-image budget/token-estimation tests; history image selection and actual Provider blocks must remain behaviorally equivalent. |
| Session | `src/core/session/types.ts`, `SessionManager.ts`, `transcript.ts` and lifecycle/presentation tests; image reference validation, branch projections, ancestor publication, retained-reference scans, and terminal artifact handling. |
| Tools/prompt | `src/runtime/session/publish-image.ts`, `src/core/tools/execution.ts`, `src/runtime/subagent-orchestration.ts`, Environment contribution/Runtime composition, and `src/core/prompt/SystemPromptBuilder.ts`. Retain `read_image`; remove publication-only state. |
| Channel/client | `src/core/channel/types.ts`, Runtime observation capability, `extensions/websocket-channel/WebSocketChannel.ts`, websocket constants, client attachment read/cache/history components, `App.vue`, `MessageItem.vue`, and `client/markdown.ts`. Keep draft upload UI and Base64 wire input; replace only persisted-file reads and display references. |
| Authority/docs | `docs/specifications/attachments-support.md`, `docs/architecture/media.md`, `channels.md`, `runner.md`, Runtime/builtin-tool architecture pages, `ADR-032`, and `docs/changes/README.md`. Update authoritative docs only after the ADR/contract is accepted and delivered. |

## Plan Items

| Item | State | Gate |
|---|---|---|
| SIF-1: Accept ADR/spec | Completed (2026-12-14) | Design re-review passed after the owner confirmed the relay and legacy-history boundaries. |
| SIF-2: Store uploads as Session-owned files and persist path references | Completed (2026-12-14) | Session-owned atomic writes, lifecycle protection, path validation, and all-or-nothing intake are implemented and covered by focused tests. |
| SIF-3: Preserve model projection, budget, token estimate, and recent replay | Completed (2026-12-14) | Runner projects current and recent Session image files from confined reads, validates actual bytes, and preserves budget/replay behavior. |
| SIF-4: Deliver Channel-resolved Markdown previews | Completed (2026-12-14) | Absolute OS-readable local images can be served inside or outside Session files; relative paths are rejected; live/history WebSocket replies render through the same-origin Channel route with MIME sniffing and bounded reads. |
| SIF-5: Remove AttachmentStore and `publish_image` paths | Completed (2026-12-14) | Legacy store, publication, attachment-read, artifact, and inline-image compatibility paths are removed; callers use Session-owned image files. |
| SIF-6: Validate cutover and synchronize authority | Completed (2026-12-15) | Windows-focused upload, Session lifecycle, CLI, and WebSocket server/client tests passed (229 passed, 1 skipped); authority docs are aligned; a local browser smoke test verified previews in reloaded History and a live reply through the actual WebSocket Channel and route. Isolated Ubuntu WSL with Node 24 and Linux Koffi passed Session image write/read, symlink/hardlink/path rejection, abort and deletion/orphan-cleanup checks. A subsequent Ubuntu WSL smoke test installed dependencies with Linux npm, loaded Koffi's Linux native module, and passed the production build and Host audit (446 files). The built standalone Host served the client (HTTP 200), accepted a WebSocket image upload, persisted the Session-owned image reference without Base64 in history, and projected the image through the Linux confined-read path to a local OpenAI-compatible mock endpoint; the mock returned a response. An additional browser-driven WSL test uploaded a 320x180 PNG through the client UI; the Assistant's live Markdown preview loaded at 320x180, and the same preview loaded after reloading the page and reopening the Session. The Host shut down cleanly on SIGINT (exit code 0). WSL Host and browser smoke tests used a local mock endpoint; the owner separately confirmed the Windows manual upload and preview using the Windows Agent. Full unit, integration, and fitness regressions passed on rerun: 2260 passed/12 skipped, 53 passed/5 skipped, and 16 passed. One initial run had transient 5-second timeouts; isolated retries and the complete reruns passed. Owner approved closeout; Change remains unarchived. |

Dependencies: SIF-2 precedes SIF-3 and SIF-4. SIF-5 follows both migrations.
SIF-6 follows all implementation items. Items remain independent of unrelated
tooling and deployment changes.

2026-12-15 Windows manual follow-up (owner confirmed): PNG upload, model
description, live Markdown preview, and preview after reopening Session
history passed. The preview URL referenced the original upload under
`work/<sessionId>/files/attachments/`. On one follow-up turn the model used
search and directory listing before returning the correct image.

2026-12-15 package follow-up: restored the explicit WebSocket Extension and
Client paths in the package allowlist. `npm pack --dry-run` included the
Extension manifest and client assets; `npm run verify:package` passed with
519 files, including installed-package startup and client serving.

## Acceptance criteria

- A valid upload is stored only under its owning Session work root; partial
  validation or write failure cannot enqueue a message or leave a successful
  partial message.
- Transcript, realtime/history metadata and ordinary logs contain no image
  Base64. They carry a relative file reference and only the metadata needed by
  UI/model projection.
- The initiating Model request receives the same ordered required images and
  reusable paths. Authorized `read_image` can reread a path while it exists.
- The current image projection and budgets retain their measured semantics:
  compatible PNG/JPEG reuse; otherwise bounded 2000 px / 2 MiB projection;
  up to 20 projected occurrences and 16 MiB of encoded image fields; image
  tokens included in context estimation; required images fail explicitly if
  they cannot fit.
- Optional image replay considers only the preceding two user Turns, counts
  text-only Turns, prefers newer images while preserving message order, and
  cannot cause text pruning/compaction. Missing/unavailable optional files are
  omitted explicitly; they are not silently replaced by unrelated files.
- The WebSocket Channel renders OS-readable local Markdown images with bounded
  reads, MIME sniffing, and the correct response MIME, regardless of location.
  OS read failures are reported. CLI has no image-rendering requirement.
- Assistant Markdown can reference an image without calling `publish_image`.
  Preview does not invoke Agent tool approval or Sandbox policy.
- Old image attachment IDs/artifact snapshots are not migrated, replayed, or
  given compatibility reads. No new code depends on them.
- Session deletion continues to govern Session work-file lifecycle. No
  AttachmentStore sweep or extra per-image persistence index remains.

## Remaining acceptance gates

All acceptance gates were validated and owner-approved for closeout on
2026-12-15. The full standalone Host and browser upload/live-preview/history
reload path was smoke-tested under Ubuntu WSL with a local mock model endpoint;
the Host shut down cleanly afterward. This Change is closed and remains
unarchived.

## Compatibility, rollback, and non-goals

- No old image-reference/artifact compatibility or migration is planned.
- Leave pre-existing `<agentHome>/attachments/` files untouched. They are
  unused by the new Runtime and require no automatic cleanup in this Change.
- Do not restore inline Base64 in JSONL. Provider request serialization remains
  Provider-owned and may encode transient image blocks as Base64/data URLs.
- Do not turn the Channel HTTP route into a general file server. Preview only
  validated images. OS permissions govern file reads, not HTTP requester
  identity; the existing Channel network boundary remains operationally
  responsible for who can reach the endpoint.
- Do not add a generic media backend, per-image retention database, derived
  image cache, publication snapshots, or automatic scanning of tool output.
- In-place rollback with new image-bearing Transcripts is unsupported.
  Restore pre-cutover state if rollback is required.

## Validation scope

Define focused behavioral cases per Plan Item before Delivery. At minimum:
existing upload atomicity/limits and animation cases; exact path persistence
with no Base64 in Transcript; current and historical image Provider blocks;
required and optional image context/budget boundaries; concurrent intake,
Runner reads using actual image bytes; Session deletion and cleanup races on
each current upload Host;
HTTP previews of OS-readable and unreadable images inside and outside Session
files; MIME handling; live/reloaded Markdown
rendering; and unsupported-host behavior.
Retain unrelated existing Session lifecycle tests. Remove storage-only tests
when their behavior no longer exists rather than translating them mechanically.
