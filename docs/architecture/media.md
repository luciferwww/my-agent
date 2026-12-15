# Media

> Status: Current Authority
> Authority: Current implemented media behavior
> Verified: 2026-12-14
> Ownership: Inbound image validation and normalization, and model image derivation
> Ownership key: media-validation-and-normalization

---

## 1. Boundary

`src/core/media/` owns inbound image validation, canonical normalization, and model image derivation. Session owns uploaded image files and their durable references. Runtime owns all-or-nothing intake and Session writes; Runner owns model selection, replay, and budgets. Provider adapters own wire conversion.

Channel owns transport and wire shape. Runtime validates and writes the complete inbound image set before broadcasting or queueing a message; failure rejects the entire message. Successful messages persist Session-relative image references, never image bytes. [Prompt](prompt.md) owns Context Hook placement. [Model Resolution](model-resolution.md) validates the resulting requested media kinds.

## 2. Inbound pipeline

```text
Channel image blocks
  -> validate count, encoded/decoded size, declared MIME and actual image bytes
  -> normalize supported animated images to a still image
  -> write the complete validated set under the owning Session's files/
  -> return Session-relative image references and metadata for message persistence
```

Text and image order are preserved. If validation or writing fails, no user message is emitted or queued and no successful partial message is persisted.

Image limits and supported formats are defined by the [Session-Owned Image Files Specification](../specifications/session-owned-image-files.md). Actual bytes are checked rather than trusting the declared MIME type.

## 3. Limits and supported formats

The media implementation centralizes supported PNG/JPEG/WebP/GIF types, upload limits, and image metadata inspection. [Session-Owned Image Files](../specifications/session-owned-image-files.md) owns the durable contract and exact model-projection budgets.

## 4. Image normalization and optimization

Inbound validation checks the image data and normalizes animated images to a still image before Session storage. The original Session file remains the reusable durable source. Runner derives request-only image bytes from the Session-owned file without overwriting it; compatible images can be reused, while other inputs are projected within the model image bounds.

## 5. Drop results

Media returns neutral validation failures for unsupported, mismatched, unreadable, oversized, or unconvertible images. Runtime rejects the message before queueing or successful presentation and reports the Channel-owned `ChannelOperationError` code `ATTACHMENT_REJECTED`.

## 6. Downstream use

Runner reads Session-owned files for the current Model input and eligible recent-Turn image replay, then applies the required-image and optional replay budgets. Model-visible image reads through `read_image` remain subject to the existing Tool authorization. User-facing WebSocket Markdown previews are a separate Channel feature and use the service process's OS file permissions; they do not use Agent Tool authorization or Sandbox policy. The Channel preview contract is documented in [Channels](channels.md).

## 7. Evidence

| Kind | Evidence |
|---|---|
| Source | [Media validation](../../src/core/media/attachment-pipeline.ts), [Model projection](../../src/core/media/model-image.ts), [Session file ownership](../../src/core/session/SessionManager.ts), [Runtime intake](../../src/runtime/RuntimeApp.ts) |
| Tests | [Media validation tests](../../src/core/media/attachment-pipeline.test.ts), [Runtime intake tests](../../src/runtime/RuntimeApp.intake.test.ts), [Session tests](../../src/core/session/SessionManager.test.ts) |
| Controlling authority | [Session-Owned Image Files Specification](../specifications/session-owned-image-files.md), [Model Resolution Specification](../specifications/model-resolution.md) |
