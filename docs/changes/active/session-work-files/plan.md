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

## Native exec follow-up

- Runtime resolves the effective file policy for the owning Turn. The host
  Bridge and Dynamic Approval consume it; approval checks declared reads and
  writes without distinguishing built-in tools from extensions.
- A disposable Windows MXC comparison used the same PNG command and output
  path with and without a static rule for the owning Session's `files`. Only
  the authorized run produced a PNG. The sibling, Fork, Agent Home root,
  explicit deny, and explicit read-only controls stayed unwritable.
- `cwd`, `cd`, and `Set-Location` select the command's working directory; they
  do not authorize relative writes there. Keep the existing default `exec`
  working directory.
- Automatic native grants are not enabled. The installed ProcessContainer
  request accepts pathname rules, not a caller-owned directory handle. Static
  verification does not establish that a per-Session path stays bound to its
  authorized directory for the lifetime of a process under an arbitrary Agent
  Home. A location that cannot meet that requirement must not receive the new
  grant. Python startup and sandboxed image publication remain independent.
- Start native qualification with a dedicated, protected local Agent Home, not
  an arbitrary shared checkout. Qualify the path from the hosting volume to
  `files`, the binding used at native launch, and its ownership until confirmed
  teardown. If that deployment cannot establish the boundary, retain the
  existing native policy rather than accepting a pathname-only fallback.
- In a disposable Home on a screened private, fixed NTFS path, the host and a
  real MXC process observed the same device and file ID for `files`. Separate
  native lease checks passed for foreground exit, abort, background kill, yield
  cleanup, and shutdown. Lease acquisition rejected reparse-point layouts and
  released partially acquired handles. These fixture checks do not qualify a
  production Home: Runtime still needs an eligible-Home provisioning contract
  and ownership of the leases until native teardown is confirmed.
- The Windows native runner now accepts a host-owned per-run lease and retains
  it until native exit and disposal are confirmed. Runtime does not supply a
  lease in production yet. A conflicting read-only or denied policy fails
  before launch; unconfirmed native disposal keeps the lease owned.
- For the tested Windows Miniconda installation, native sandbox execution of
  `python.exe --version` returned access denied without a rule. Read-only
  access to just the executable reached the Windows loader but failed with
  `0xC0000135` (a missing DLL). Read-only access to the installation directory
  returned `Python 3.14.8`, with no new write rule. This is a startup result,
  not validation of Pillow, PNG output, or image publication.
- With automatic Windows host `PATH` reads and no configured write rules, a
  real MXC `exec` used PowerShell and System.Drawing to save and reopen a
  12-by-8 PNG in its own `%TEMP%`. The PNG signature, dimensions, and a
  known pixel matched, and the file was gone after the command. This isolates
  image generation from persistent Session output and chat publication;
  neither is enabled by the private TEMP test.
  - With Sandbox disabled, an isolated Windows Runtime used a simulated model
    to read the Session directory from the prompt, call the real `exec` to
    generate a PNG there, and call the real `publish_image` with the relative
    filename. Session history recorded one image artifact. The Runtime returned
    identical bytes to the only file in `files`, and the decoded dimensions
    and known pixel matched. This covers the Runtime delivery chain, not live
    model tool selection or browser rendering.

## Remaining Windows image delivery gates

- **Publishing an existing file:** Validate Sandbox-enabled publication from a
    prepared root Session before coupling it to native generation. The publisher
    already declares the read, asks for tool authorization, and uses the
    handle-relative Windows reader. Before registration is enabled, verify that
    the file opened for publication is the same source admitted by the effective
    Turn policy. Check allowed files, explicit deny, sibling and Fork isolation,
    and that a rejected attempt commits no artifact. Do not substitute a generic
    host file read for the confined reader.
- **Generating a persistent file with `exec`:** Separately qualify protected
    Agent Home provisioning and have Runtime supply the per-run directory lease.
    Until then, retain native policy as-is. A private TEMP PNG, an authorized
    host file-tool write, or a manually configured MXC grant does not establish
    that Runtime can safely grant native access to the owning Session.

## Out of scope

This is path authorization, not OS-level containment. Existing directory-binding checks can detect a stale directory but do not pin it through the later file open. Native confinement, dynamic `exec` grants, delegated `exchange` directories, changing default `cwd`, sandboxed image publication, and new platform backends are separate work.

See [Sandbox Execution](../../../specifications/sandbox-execution.md).
