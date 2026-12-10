# ADR-032: Separate Attachment Snapshots from Session Work Files

> Status: Accepted
> Owner: Project owner
> Implementation: Stage 1 delivered and validated within the recorded scope
> Specifications: [Attachments Support](../specifications/attachments-support.md)

## Context and decision drivers

Inline images tie the presentation and persisted Transcript to one model-facing encoding. The client pays for bytes it may never show, and an input normalization step can replace the only retained copy. Session work files have different semantics: tools may overwrite them, and deleting the owning Session may remove them without breaking independently published history.

## Options

1. Keep inline content. It avoids an extra read but couples persisted, displayed and model-facing bytes.
2. Keep every image under its source Session's files. It permits lazy reading, but surviving Fork and ancestor references would depend on the source Session or require copies at each lifecycle boundary.
3. Separate immutable published attachments from mutable Session work files. Publication has an explicit cost, but a snapshot can outlive its source without changing the ownership of work files.

## Decision

Choose option 3. The attachment store owns immutable snapshots by Attachment ID. Still uploads are stored unchanged; animated uploads are normalized to a still image before publication as specified for Stage 1. Transcript and presentation references do not expose physical paths; visibility comes from Session entries, not knowledge of an ID. References held by live input, retained history, Forks and ancestor presentation extend retention. Compaction does not revoke them. Reclaim only when no effective references remain.

Session files are mutable and follow Session lifecycle. A future publishing tool reads a permitted file in the current Session and creates an attachment snapshot; normal tool files are not automatically published. Provider input is a separate projection of the stored snapshot and can be resized or omitted independently. Native model output is not an attachment producer.

## Consequences and transition

History becomes cheaper to transmit; clients need an explicit media-read path and the Runtime must coordinate reclamation with publication. Start with the local filesystem. Stage 1 introduces no work-file tooling. This is a clean cutover for image content: no migration or legacy inline image retrieval/replay; text history remains usable.
