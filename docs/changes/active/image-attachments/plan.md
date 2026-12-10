# Image Attachments Plan

> Status: Accepted
> Owner: Project owner
> Design: [ADR-032](../../../decisions/adr-032-immutable-image-attachments.md), [Stage 1 design record](stage-1-specification.md)
> Current contract: [Attachments Support](../../../specifications/attachments-support.md)
> Process: [Development Workflow](../../../governance/development-workflow.md)

## Goal and scope

Keep immutable uploaded images available for history and model reuse without embedding their bytes in transcripts or presentation events. Preserve still uploads as-is and keep only a full-resolution still image for each animated upload. No migration of old inline images, server thumbnails, native model attachment output, generic file API, or storage-backend abstraction.

## Plan Items

| Item | State | Outcome and gate |
| --- | --- | --- |
| IA-1: Deliver uploaded image attachments | Completed | Stage 1 accepted for closeout on 2026-12-08 after browser and live PNG replay validation. Durable contracts and current behavior were transferred to their owning documents. |

## Stage 1 progress

- Original-byte intake validation and the local attachment store are available as internal building blocks. Focused media and Runtime intake tests and TypeScript checks passed.
- Runtime admission preserves still uploads byte for byte and stores only a full-resolution PNG for animated uploads (GIF/WebP first frame; APNG default image). Focused media tests cover all three animated formats, including a separate APNG cover wider than the model limit.
- The browser uses a bounded local probe for GIF, WebP and PNG. It shows a definite or conditional pre-send hint when appropriate and does not convert or block the upload.
- Session can persist and reload typed image references, retain them through Fork and ancestor Presentation, and resolve them only in the observing Session's active History. Focused Session, Runner and reviewer tests and TypeScript checks passed.
- Model image preparation enforces the single-image geometry and byte limits without changing the stored image. Media tests cover byte-for-byte reuse, resizing with PNG transparency, and static projection for GIF.
- Runner projects required images for initiating inputs and claimed steering. Session receives the references; the Provider receives prepared image blocks. With the attachment reader configured, Runner enforces the count and encoded-byte limits and selects optional images from the two immediately preceding user Turns after the text baseline fits. A Provider context overflow with optional images retries without them before compacting. Channels show an aggregate notice for budget omissions; unchanged skips are not emitted again on continuation calls.
- Runtime and WebSocket can serve a stored image by a visible queued message or persisted Session entry and attachment ID, with a separate correlated response, bounded concurrent reads, and a send-buffer limit. The browser lazily loads both live and history images, shares one object URL between the list and zoom, and releases it offscreen when not zoomed.
- Runtime intake coverage uploads a real animated GIF while a Turn is busy and checks the same static PNG in the queue, model request and persisted history. The realtime event and history carry references instead of bytes.
- Existing Sessions can be removed manually before cutover. Old inline images are not migrated, displayed, or replayed; no compatibility placeholder is provided. Compaction sends a text-only summary request; normal calls and continuation retries apply the image budgets to the actual request projection.
- Runtime runs bounded, non-overlapping maintenance after readiness. It sweeps expired Children before scanning attachment roots across all retained Transcript branches and ancestor Presentation copies. Uploads, queued and claimed messages, reference publication, and reads are protected against reclamation. A stale or incomplete scan cannot delete objects. Shutdown cancels new work and drains active maintenance and attachment publication before Agent Home can be unlocked.
- The Node 24.22.3 production build and Host asset audit passed. A browser smoke test against that build and a loopback OpenAI Responses stub verified the two-frame GIF advisory, one stored object and a static PNG model input, history preview after reload, a shared object URL for inline and zoom views, and successful retry after a simulated missing object was restored. The test exposed a rendering condition that hid image references when no attachment summaries were present; the fix passed 40 focused UI tests and the client type-check. The queued read was covered by Runtime intake tests, not by this browser run. No live external Provider or optional-history image replay was exercised by the browser fixture.
- A separate live check used the configured `gpt-6.1-sol` OpenAI Responses route through its local relay, with a synthetic PNG and a disposable Agent Home. The first request had one PNG image field, received HTTP 200, and returned the exact digits visible in the requested row. The text-only follow-up reproduced an inconsistency: the built-in route omitted history images when `mediaKinds` was absent, even though it accepted current-turn images. Automatic replay now uses the same default as upload admission and skips images only when the declared capabilities exclude them.
- With the replay fix, 116 focused tests and lint passed, and the production Host audit passed on Node 24.22.3. Repeating the live check without `mediaKinds`, the first turn and a text-only follow-up each sent one byte-identical PNG and received HTTP 200. The model returned the exact requested row in both turns, including digits not present in the first answer. The Agent Home stored one object and was removed after the run. This verifies live PNG replay on the configured OpenAI Responses route, not live JPEG or other Provider routes.

## Delivery and closeout

- Work on `feat/image-attachments` from `main`.
- For each item, close architecture-affecting unknowns before Delivery. Use a bounded Spike with its own approval only if static inspection and small checks cannot resolve an issue affecting the design.
- Run focused checks first, then affected Integration and Fitness gates, lint and build. Record the evidence and limits, obtain owner confirmation, and route durable contracts to stable specifications, accepted ADRs and Current Architecture before archiving. Commit and push require separate authorization.

## Path-based image viewing

- **Path-based image viewing (not publication).** The [read_image tool](../../../../src/builtins/tools/environment/filesystem/read-image-tool.ts) applies ordinary file policy and authorization and enforces the image byte cap. The direct-call form returns one MCP-shaped image block; on a supported builtin route, the model-facing form supplies one visual input per call to the active turn. Only text is persisted as the Tool result. The [store test](../../../../src/core/media/attachment-store.test.ts) covers direct reads, and the [Runner test](../../../../src/core/runner/AgentRunner.tool-pipeline.test.ts) checks two independently labeled model images arriving out of order. A live `builtin/gpt-6.1-sol` check with the built Host confirmed that the model called the tool for two synthetic local PNGs, read each independently, and returned the correct digits for the main and supplemental roles. Both Responses requests succeeded; the initial request contained no image, and the saved Session records contained no image bytes.
- **Browser acceptance for path-based viewing.** In a real WebSocket UI session with no attachments, approving both reads sent both synthetic PNGs, and denying the main image on the next turn sent only the approved detail image. A local scripted Responses provider verified exact bytes, path labels, tool call IDs and receipts, and absence of image replay from the previous turn. In a separate live Responses browser run, `gpt-6.1-sol` requested both paths and, after manual approval, returned `MAIN: 82753; DETAIL: 49186`. The local test adapter checked the original Host request, then forwarded only the synthetic prompt, sanitized tool messages, and verified PNGs to the live gateway. No live Anthropic gateway was exercised in the browser.
