# Attachments Support Specification

> Status: Stable Authority
> Contract status: Implemented and Validated
> Verified: 2026-12-08 (see validation scope below)
> Authority: Uploaded image ingress, retention, presentation, and model projection

## Scope

User input may be text or ordered content blocks. Version 1 accepts base64 PNG, JPEG, WebP, and GIF images. Channel validates wire shape; Media validates decoded bytes and normalizes content. Text and attachments are atomic: one bad attachment rejects the complete message before queueing, broadcast, persistence, or Provider invocation.

Excluded: URL fetching, documents/PDFs, OCR, generic file reads, server thumbnails, native model image output, and publishing files produced by tools.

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

## History, reads, and retention

- Queue, Transcript, and presentation use references and metadata, not inline bytes or filesystem paths. Forks and retained ancestor presentation reuse references. Compaction does not rewrite them. No migration, retrieval, replay, or placeholder for old inline images.
- Read one image by observing Session, visible entry or live message identity, and Attachment ID. A caller must be able to observe that Session, and the entry must reference that attachment; knowing an ID or being subscribed is not sufficient. Ancestor reads resolve the retained copy, without needing the source Child. Reads add no authentication or isolation beyond the Session observation boundary.
- WebSocket sends stored bytes in a separate correlated response with bounded reads and buffering; history, ordinary events, and logs do not embed them. Preview and zoom share one browser fetch and object URL. Offscreen previews release it when safe, and read failures can be retried. The composer warns before upload about static conversion without blocking. CLI retains a summary.
- Keep snapshots while referenced by retained Transcript branches, ancestor copies, or protected live operations. Background maintenance removes expired Children before attachment reclamation. A stale or incomplete scan cannot delete objects; shutdown drains active maintenance and publication before unlocking Agent Home.

## Model input

- Reserve this Turn's images, including claimed steering, when the selected model accepts images. Missing `mediaKinds` allows image input and replay; an explicit list without `image` excludes images. Required images that cannot fit fail explicitly rather than disappearing.
- Use PNG and JPEG as default model input formats: keep compliant static PNG/JPEG bytes, preserve alpha in PNG, and keep JPEG when resizing or reducing quality. With no confirmed GIF/WebP support, project to static PNG. Provider transport encodes the projection independently of storage.
- Each projected image is at most 2000 px on the longest side and 2 MiB. Each request allows at most 20 image occurrences and 16 MiB of encoded image fields, including data-URL prefixes where present. The model's effective input budget also applies; image token estimates are not exact Provider accounting.
- Automatic replay considers only the previous two user Turns in the retained model history, including text-only Turns. Select newer images first within the remaining budgets, preserve message order, and use short text placeholders when images are omitted. Optional images must not trigger text pruning or compaction. On Provider context overflow, retry without optional images before compacting. The compaction summary request is text-only.

## Validation scope

See the [Stage 1 delivery evidence](../changes/active/image-attachments/plan.md#stage-1-progress) for automated, production build, browser, and live Provider results. Live visual input and history replay were verified using a synthetic PNG on the configured `gpt-6.1-sol` OpenAI Responses route. Live JPEG and other Provider routes were not verified.

## Related authority

[Media](../architecture/media.md) owns current pipeline facts, [Channels](../architecture/channels.md) owns wire validation, [Runner](../architecture/runner.md) owns budgeting/Compaction, and [Multi-client User Messages](multi-client-user-messages.md) owns summary fanout.
