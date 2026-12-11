# Session Work Files

> Status: Verified for the scoped Windows and Linux file-tool grant
> Type: Architecture Slice

## Delivered scope

- With sandbox enabled on Windows or Linux, prepare `work/<sessionId>/files/` lazily for a built-in file-tool call from the owning root Chat Turn, independently of `publish_image`. Add only that directory to the call's existing host Bridge policy. Keep configured restrictions and independently granted access.
- Do not pass this grant to `exec` or advertise a sandboxed output path in the prompt. Sandbox-off prompt and publication behavior remain unchanged.
- No new grant follows a call to another Session or a delegated Turn. A Fork's own root Turn may get its own directory, not the source Session's directory.

## Verification

The same Runtime intake test runs on Windows and Ubuntu WSL. It exercises the real file-tool pipeline, verifies that the owner can write, rejects sibling reads and writes, and verifies that a Fork can write its own directory without reading or overwriting its source Session's files. The contribution tests cover configured read-only ancestors and denied descendants. The Linux tests exercise the host Bridge, not native bubblewrap startup.

## Out of scope

This is path authorization, not OS-level containment. Existing directory-binding checks can detect a stale directory but do not pin it through the later file open. Native confinement, dynamic `exec` grants, delegated `exchange` directories, changing default `cwd`, sandboxed image publication, and new platform backends are separate work.

See [Sandbox Execution](../../../specifications/sandbox-execution.md).
