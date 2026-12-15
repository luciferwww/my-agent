# Attachments Support Specification

> Status: Stable Authority
> Contract status: Superseded by [Session-Owned Image Files](session-owned-image-files.md)
> Historical authority: Image uploads, published image Artifacts, and their former storage, presentation, and model projection
> Superseded at cutover: [ADR-038](../decisions/adr-038-session-owned-image-files.md)

## Scope

User input may be text or ordered content blocks. Version 1 accepts base64 PNG, JPEG, WebP, and GIF images. Channel validates wire shape; Media validates decoded bytes and normalizes content. Text and attachments are atomic: one bad attachment rejects the complete message before queueing, broadcast, persistence, or Provider invocation.

Excluded: URL fetching, documents/PDFs, OCR, generic file publishing, server thumbnails, and native model image output. Explicit publication of one local image is described below.

## Contracts

```ts
type InboundContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: 'image/png'|'image/jpeg'|'image/webp'|'image/gif'; data: string } };
```

## Admission and storage

- A message admits at most 20 images and 10 MiB of decoded images, both per image and in aggregate. The inbound WebSocket frame ceiling is 15 MiB. Charge decoded bytes before MIME and metadata checks. Preserve block order and report failures by original index.
- Store still images byte for byte. For GIF/WebP animation store only the first frame as a full-resolution PNG; for APNG use its default image, which can be a separate cover. Reject conversion failure or a static PNG exceeding the 10 MiB stored-image limit. Do not retain the animated upload or a model-sized derivative.
- Store by server-issued Attachment ID in Agent Home, outside Session work files. Validation or storage failure rejects the complete message before queueing or successful presentation; WebSocket reports `ATTACHMENT_REJECTED`. Upload reservations cover admission through ownership transfer or cleanup.

## Upload history, reads, and retention

- Queue, Transcript, and presentation use references and metadata, not inline bytes or filesystem paths. Forks and retained ancestor presentation reuse references. Compaction does not rewrite them. No migration, retrieval, replay, or placeholder for old inline images.
- Read one image by observing Session, visible entry or live message identity, and Attachment ID. A caller must be able to observe that Session, and the entry must reference that attachment; knowing an ID or being subscribed is not sufficient. Ancestor reads resolve the retained copy, without needing the source Child. Reads add no authentication or isolation beyond the Session observation boundary.
- WebSocket sends stored bytes in a separate correlated response with bounded reads and buffering; history, ordinary events, and logs do not embed them. Preview and zoom share one browser fetch and object URL. Offscreen previews release it when safe, and read failures can be retried. The composer warns before upload about static conversion without blocking. CLI retains a summary.
- Keep snapshots while referenced by retained Transcript branches, ancestor copies, or protected live operations. Background maintenance removes expired Children before attachment reclamation. A stale or incomplete scan cannot delete objects; shutdown drains active maintenance and publication before unlocking Agent Home.

## Model input

- Reserve this Turn's images, including claimed steering, when the selected model accepts images. Missing `mediaKinds` allows image input and replay; an explicit list without `image` excludes images. Required images that cannot fit fail explicitly rather than disappearing.
- Use PNG and JPEG as default model input formats: keep compliant static PNG/JPEG bytes, preserve alpha in PNG, and keep JPEG when resizing or reducing quality. With no confirmed GIF/WebP support, project to static PNG. Provider transport encodes the projection independently of storage.
- Each projected image is at most 2000 px on the longest side and 2 MiB. Each request allows at most 20 image occurrences and 16 MiB of encoded image fields, including data-URL prefixes where present. The model's effective input budget also applies; image token estimates are not exact Provider accounting.
- Automatic replay considers only the previous two user Turns in the retained model history, including text-only Turns. Select newer images first within the remaining budgets, preserve message order, and use short text placeholders when images are omitted. Optional images must not trigger text pruning or compaction. On Provider context overflow, retry without optional images before compacting. The compaction summary request is text-only.

## Published image Artifacts

- On Windows and Linux, the built-in `publish_image` is available in eligible root Chat Turns with a system prompt, with or without Sandbox. It accepts one relative image path in that Session's `work/<sessionId>/files/` directory under Agent Home. Relative paths follow the Host's own separators and reserved characters, so a backslash is an ordinary filename character on a POSIX Host and a name that Windows rejects may still be publishable there. It uses existing Manual approval and confined file reads. The declared read is admitted against the Turn's effective filesystem policy by pathname, and configured deny rules remain final. The read itself is drive-anchored on Windows and filesystem-root-anchored on a POSIX Host, refuses reparse traversal on Windows and symbolic-link traversal on a POSIX Host, refuses files with more than one link on both, and the bytes it returns are what the snapshot commits; no file identity is compared against the admission decision. The read dispatch holds no platform allowlist, so another POSIX Host reaches the same walk and only its own native capability decides; Linux is the only POSIX Host verified. Absolute/external paths and delegated Turns are not enabled, and no other Host registers the tool today because it does not prepare Session work directories. If work-directory preparation fails, Runtime logs the failure and omits the tool for that Turn.
- In full and minimal modes, the root Chat system prompt reports session files alongside Agent Home in one `Environment` section. It gives the absolute path only after preparing the directory in the supported configuration and does not change `exec`'s default working directory. If the directory is unavailable, the section says so without giving a path. If tool policy hides `publish_image`, the section can still describe a prepared directory but does not offer publication. The section grants no filesystem access.
- A successful tool terminal commits a reference to an immutable snapshot. Still images retain their original bytes; animations use the same full-resolution static PNG conversion and 10 MiB size limits as uploads. Changing the source file does not change the snapshot. The model gets text only, and History carries metadata and references, not image bytes or local paths.
- Tool cards in History follow the active branch. A published reference retained by a Fork or ancestor resolves to the same snapshot through that Session's own record. The browser previews and downloads via a stable HTTP address for a committed record with a suffix matching the stored image format, without a WebSocket connection, token, or link expiry. Switching branches does not invalidate an existing address; removing the addressed record does. The route cannot read uploaded images or arbitrary local files and adds no per-user access controls.

## Validation scope

Live upload visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified for upload replay. The Windows publishing tool was verified with still PNG and animated GIF work files using a fixture model, with Sandbox disabled. Chrome decoded the published PNG and saved a byte-identical copy via native download. Sandbox-enabled publication was verified by contract tests on Windows and Linux for an allowed Session work file with a byte-identical round trip, deny precedence with no committed artifact, and rejection of absolute and escaping paths, and the reader boundaries — a link at an intermediate or final component, a second link, and the byte limit — were verified by the Session lifecycle matrix on both Hosts, with Linux also refusing a symbolic link and a second link as the source. Sandbox-enabled publication was also verified by one live Turn on each Host: on Linux a Turn through the CLI channel generated a PNG in the Session work directory and published it with a byte-identical committed artifact, and on Windows a Turn through the WebSocket client did the same while Chrome decoded the published image and saved a byte-identical copy through its native download. Both live Turns reached the Session work directory through a configured `write` grant, because `exec` still has no per-run Session grant under Sandbox. A Linux browser preview and download of the sandboxed path is not yet verified.

## Related authority

[Media](../architecture/media.md) owns current pipeline facts, [Channels](../architecture/channels.md) owns wire validation, [Runner](../architecture/runner.md) owns budgeting/Compaction, and [Multi-client User Messages](multi-client-user-messages.md) owns summary fanout.
