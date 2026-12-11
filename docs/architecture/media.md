# Media

> Status: Current Authority
> Authority: Current implemented media behavior
> Verified: 2026-12-08
> Ownership: Inbound validation and normalization, immutable attachment bytes, and model image derivation
> Ownership key: media-validation-and-normalization

---

## 1. Boundary

`src/core/media/` owns upload validation, immutable attachment bytes, and model image derivation. Runtime owns admission and publication, Session owns authoritative references, and Runner owns model selection budgets. Provider adapters own wire conversion.

Channel owns transport and wire shape. Runtime invokes Media and rejects any failed attachment before broadcast, queueing, persistence, or Provider invocation. On success it broadcasts summaries and chooses queued or steering delivery. [Prompt](prompt.md) owns Context Hook placement. [Model Resolution](model-resolution.md) validates the resulting requested media kinds. Provider adapters own wire conversion.

## 2. Inbound pipeline

```text
string | InboundContentBlock[]
             |
             v
storeInboundMessage(...)
├── text blocks pass through in order
├── image-count and decoded-byte budgets
├── MIME allowlist and header sniffing
├── full-resolution PNG projection for animation
└── store immutable image bytes and return references, or report failures
```

A string is returned unchanged. Array input remains a canonical block array even if it contains only text. Successful blocks keep relative order. If any image fails, the pipeline returns no admissible content and records each detected failure by original block index.

Image count ignores text blocks. The aggregate budget is charged after base64 decode and the per-item check, before MIME/metadata validation and optimization. Node base64 decoding may tolerate invalid characters; unreadable decoded bytes are rejected by metadata sniffing rather than accepted as an image.

## 3. Limits and supported formats

`constants.ts` centralizes supported PNG/JPEG/WebP/GIF types and count, decoded-byte, optimization, and frame limits. `image-metadata.ts` verifies the declared type against sniffed bytes and extracts displayed dimensions. [Attachments Support](../specifications/attachments-support.md) owns exact limits and acceptance semantics.

## 4. Image normalization and optimization

The intake pipeline verifies image bytes and dimensions. Still uploads retain their original bytes; Sharp projects animation to one full-resolution PNG. `AttachmentStore` saves the resulting bytes under Agent Home and coordinates reservations and reads with reclamation. Runtime shares one store across intake, Session publication, Runner, reads, and background maintenance.

`prepareModelImage()` projects separate request bytes without overwriting storage. It reuses compatible PNG/JPEG when within bounds; otherwise it derives a bounded image, preserving PNG alpha and using JPEG quality reduction for JPEG inputs.

## 5. Drop results

The pipeline returns neutral Core failure reasons for
unsupported/mismatched/unreadable media, size/count/aggregate limits, and
failed conversion. Media does not own user-visible wording. Runtime rejects
the message before queueing or successful presentation and reports the Channel-owned
`ChannelOperationError` code `ATTACHMENT_REJECTED`.

## 6. Downstream use

Runtime resolves upload reads through Session observation. For published images, it resolves the committed tool result or retained Presentation copy and streams the validated snapshot; current branch selection affects History, not reads of that committed record. Both paths use the same store. Maintenance first expires eligible Children, then scans all retained Transcript branches and ancestor copies; in-flight operations and incomplete or stale scans cannot permit unsafe reclamation. [Attachments Support](../specifications/attachments-support.md) owns exact read, retention, steering, and model-budget contracts.

## 7. Evidence

| Kind | Evidence |
|---|---|
| Source | [Attachment pipeline](../../src/core/media/attachment-pipeline.ts), [Attachment store](../../src/core/media/attachment-store.ts), [Model projection](../../src/core/media/model-image.ts), [Runtime intake](../../src/runtime/RuntimeApp.ts) |
| Tests | [Attachment pipeline tests](../../src/core/media/attachment-pipeline.test.ts), [Runtime intake tests](../../src/runtime/RuntimeApp.intake.test.ts) |
| Controlling authority | [Attachments Support Specification](../specifications/attachments-support.md), [Model Resolution Specification](../specifications/model-resolution.md) |
