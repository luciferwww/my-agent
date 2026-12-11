# Session Work Files

> Status: Active; owner confirmed default saving with Sandbox on and off
> Type: Architecture Slice

## Delivered scope

- On Windows and Linux, prepare `work/<sessionId>/files/` at the start of the owning root Chat Turn in either Sandbox mode. The system prompt recommends it as the default output location when preparation succeeds, a built-in writer is visible, and the Sandbox policy, if enabled, permits the grant. Otherwise it asks for a destination instead of falling back to Agent Home.
- With Sandbox enabled, add only that directory to the built-in file tool's per-call host Bridge policy. Keep configured restrictions and independently granted access. The grant never enters the `exec` plan, and image publication behavior is unchanged.
- No new grant follows a call to another Session or a delegated Turn. A Fork's own root Turn may get its own directory, not the source Session's directory.

## Verification

The same Runtime intake test runs on Windows and Ubuntu WSL. It exercises the real file-tool pipeline, verifies that the owner can write, rejects sibling reads and writes, and verifies that a Fork can write its own directory without reading or overwriting its source Session's files. The contribution tests cover configured read-only ancestors and denied descendants. The Linux tests exercise the host Bridge, not native bubblewrap startup.

The owner verified default saving on a real Windows Agent with Sandbox on and off. Neither request named a tool, directory, or filename. Both CSVs contained the requested five records and four columns in the Session's `files` directory, with no same-named copy at Agent Home root. This does not cover `exec` image generation or publication.

## Out of scope

This is path authorization, not OS-level containment. Existing directory-binding checks can detect a stale directory but do not pin it through the later file open. Native confinement, dynamic `exec` grants, delegated `exchange` directories, changing default `cwd`, sandboxed image publication, and new platform backends are separate work.

See [Sandbox Execution](../../../specifications/sandbox-execution.md).
