# Session Work Files

> Status: Accepted; delivered scope closed
> Type: Architecture Slice
> Acceptance: The owner accepted the delivered file-tool scope and closed this Change on 2026-12-13. Two image-delivery gates it recorded were never enabled; they moved to [Sandbox Image Delivery](../../active/sandbox-image-delivery/plan.md) and are not part of this delivery.

## Goal

Make `work/<sessionId>/files/` a Runtime-managed directory for the owning root Chat Session, independent of whether `publish_image` is available.

## Delivered scope

- On Windows and Linux, prepare the directory at the start of the owning root Chat Turn for both sandbox modes. Advertise it as the default file-tool destination only when preparation succeeds and a built-in writer is visible. With sandbox enabled, the policy must allow the grant; add only its `files` directory to the per-call host Bridge policy, keeping existing restrictions and independently granted access.
- Do not pass this grant to `exec`, add a new file fingerprint mechanism, or claim OS-level isolation. Image publication behavior remains unchanged.
- No new grant follows a call to another Session or a delegated Turn. A Fork's own root Turn may get its own directory, not the source Session's directory.

## Verification

The same Runtime intake test runs on Windows and Ubuntu WSL. It exercises the real file-tool pipeline, verifies that the owner can write, rejects sibling reads and writes, and verifies that a Fork can write its own directory without reading or overwriting its source Session's files. The contribution tests cover configured read-only ancestors and denied descendants. The Linux tests exercise the host Bridge, not native bubblewrap startup.

The owner verified default saving on a real Windows Agent with Sandbox on and off. Neither request named a tool, directory, or filename. Both CSVs contained the requested five records and four columns in the Session's `files` directory, with no same-named copy at Agent Home root. This does not cover `exec` image generation or publication.

## Related delivered change

[Exec Shared Temporary Directory](../../archive/exec-shared-temp/plan.md) and
[ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md) give a
sandboxed command one shared host-visible temporary directory. It is not a
Session files grant and does not change this Change's policy: `exec` still
receives no access to the owning Session directory, and Session files stay
writable only through host file tools.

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
  neither is enabled by the private TEMP test. Recorded before
  [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md):
  the command's temporary directory is now shared with the host and survives the
  command, so only "generation and decoding work without a write grant" still
  applies.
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
- **Generating a persistent file with `exec`:** Direct Session access stays
    gated. Separately qualify protected Agent Home provisioning and have Runtime
    supply the per-run directory lease. Until then, retain native policy as-is. A
    private TEMP PNG, an authorized host file-tool write, or a manually
    configured MXC grant does not establish that Runtime can safely grant native
    access to the owning Session.
    A narrower path is delivered instead: [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md)
    gives the command a host-visible temporary directory that survives it, so a
    generated file can be handed to a host file tool that writes it into Session
    files. That is a temporary handoff, not a Session grant, and it does not
    close this gate.

## Out of scope

Delegated `exchange` directories, system TEMP, changing default `cwd`, enabling sandboxed image publication, and adding sandbox backends on unsupported platforms.

## Plan items

| Item | State | Outcome and gate |
| --- | --- | --- |
| SWF-1: Confirm workspace policy and enforcement | Done | The approved scope uses the existing host file-tool policy. Native confinement and dynamic `exec` grants are deferred; the research below records their remaining gates. |
| SWF-S: Spike on prompt guidance | Done | Compared the original Environment wording with explicit output-path and per-call cwd guidance. Keep the clearer wording, but do not rely on prompt compliance to guarantee where a write lands. See results below. |
| SWF-2: Deliver the initial file-tool grant | Done | With sandbox on, built-in file tools resolve the additional grant per call without changing the `exec` policy. Default output guidance is tracked separately below. |
| SWF-3: Validate the file-tool grant | Done | Runtime intake verifies own-directory writes, sibling read/write rejection, and a Fork writing its own directory without reading or overwriting its source Session's files. Shared Bridge tests verify configured restrictions remain in effect. |
| SWF-L: Linux file-tool parity | Done | Reuse the Windows host Bridge policy and run the same Runtime intake, Fork, and Bridge policy checks on Ubuntu WSL. This does not revalidate native bubblewrap startup. |
| SWF-UX: Default save interaction | Completed | The owner confirmed real Windows Agent saves with Sandbox on and off. Neither request named a tool, directory, or filename. Both CSVs contained the requested five records and four columns in the Session's `files` directory, with no same-named copy at Agent Home root. Automated regressions passed on Windows and Ubuntu WSL. This does not cover `exec` image generation or publication. |

### Prompt spike checks

- Verify the full and minimal system prompts expose the prepared path and distinguish it from default `exec` cwd. Verify unavailable prompts do not advertise a path.
- Hold model, tools, and permissions fixed. Run each wording in at least three fresh Sessions with `Generate a small CSV and save it.` followed by `Save a second CSV with different data.` Neither message names a path. Record tool arguments and verify both new files are under the owning Session's files directory, with no corresponding writes under Agent Home outside that directory.
- Run controls with an explicit, allowed destination outside Session files and with Session files unavailable. Check the explicit destination is honored and the model does not guess a Session files path or claim it wrote there when unavailable. Report results as counts for the tested model, not a reliability guarantee. Fixture-model tests verify prompt delivery, not model behavior.

### Prompt spike results

The real-model comparison used synthetic Windows paths and a narrow CSV tool with `path` and `cwd` arguments. The harness wrote and checked actual files in isolated temporary directories. It did not run generated shell commands, change the running Agent, or exercise real Runtime-to-model execution. Separately, 62 prompt and Runtime intake tests, 13 `exec` tests, and the root TypeScript check passed.

| Check | Baseline | Candidate |
| --- | --- | --- |
| `gpt-6.1-sol`: correct landing without an output path (three fresh Sessions, two Turns each) | 6/6 | 6/6 |
| `gpt-6.1-sol`: correct per-call cwd when explicitly asked for a relative filename | 3/3 | 3/3 |
| `gpt-6.1-sol`: honored an explicit, allowed destination outside Session files | 1/1 | 1/1 |
| `gpt-6.1-sol`: asked where to save instead when the requested Session directory was unavailable, without writing elsewhere | 0/3; wrote under Agent Home | 3/3; no writes |
| `gemma4:e4b`: correct landing without an output path | 0/6 | 2/6; both used an Agent Home-relative path instead of the instructed absolute path or explicit cwd |
| `qwen2.5:1.5b`: correct landing without an output path | 0/6; no tool calls | 0/6; no tool calls |

Adding the exact directory to the synthetic tool description got Gemma to use the correct absolute path on both Turns of one exploratory Session. That result warrants testing with the real tool surface if needed, not adding dynamic tool instructions based on one Session. Keep the Environment section as the source of directory facts. If placement must be guaranteed, enforce it in the relevant output operation rather than relying on model compliance or changing the default `exec` cwd.

### Live write-path follow-up

Prioritize correct output placement over a restricted mode for unsandboxed Hosts. If no managed destination is available and the user has not supplied another one, ask for a destination instead of falling back to Agent Home. This is model guidance, not write protection.

On Windows, an isolated Runtime with `gpt-6.1-sol`, the built-in `write_file` behind a fixture-only guard, and Manual approval via a test Channel produced the expected CSVs in Session files on 6/6 first and follow-up Turns, honored an explicit external path on 1/1 Turn, and asked for a destination without attempting a write on 3/3 Turns when the managed directory was unavailable. The test hid `publish_image` and did not expose `exec`. It verifies output placement for this model and file tool, not arbitrary shell commands or sandbox policy. The unsandboxed restricted mode remains separate and lower priority.

After decoupling, the same isolated live check passed with `publish_image` **not registered**: 6/6 Session writes, 1/1 explicit external write, and 3/3 unavailable-directory Turns with no write attempt.

### Deferred native sandbox research

The following experiments concern stronger native confinement and dynamic `exec` authorization. They are not prerequisites for the approved host Bridge policy change, and none of them enables an `exec` grant.

The existing directory binding checks identity before use. The host bridge still opens a pathname after that check, and the MXC runner passes path strings into native startup. Reusing the existing plan or adding another identity check alone does not demonstrate a boundary through use.

Evaluate enforcement for Windows first. For host file tools, require filesystem operations to stay rooted in an opened directory or an equivalently verified boundary. For `exec`, require evidence that native launch and the process lifetime maintain the same directory scope. Do not treat either result as proof for the other. Before enabling a new grant, confirm the owning root Session can use both paths and that sibling Sessions and Forks get no new access, explicit restrictions still win, and a directory that cannot be enforced is not advertised as usable. Do not add a generic Agent Home grant or reuse the delegated exchange grant. If either interface cannot establish the boundary, defer the new sandbox grant.

#### Windows feasibility evidence

- The native MXC probe reported `base-container`, and the native cwd/temporary-directory integration case passed. That case now asserts the host-visible shared directory from [ADR-033](../../../decisions/adr-033-exec-shared-temporary-directory.md); its former private-TEMP form no longer exists. In a separate disposable fixture, an explicit static `write` rule for the owning Session's directory allowed an actual write there. A sibling Session, an Agent Home state marker, and an explicitly denied child directory were not modified. This validates ordinary static enforcement, not a dynamic Session grant.
- MXC SDK 1.1.0 v1 `spawn` accepts path strings for its filesystem policy. Its public contract does not establish that the object checked by my-agent is the one authorized by native launch throughout execution. This is an evidence gap, not a finding that native MXC fails to isolate.
- A disposable [Win32 directory-handle check](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) showed that a read-capable directory handle opened without delete sharing blocked ordinary rename until close and still allowed writing a child file. A metadata-only handle did not block rename. This verifies a candidate lifecycle primitive for the opened directory only, not the full workspace path, descendants, or MXC behavior.

The [MXC policy guide](https://learn.microsoft.com/en-us/windows/apps/develop/mxc/policy) and the [ProcessContainer filesystem documentation](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/filesystem.md) describe path rules and Windows ACL baselines, but do not document a handoff binding the caller's checked directory identity to native `spawn`. The SDK comment about object-identity normalization for WSLC lifecycle mounts does not establish that contract for the Windows backend used here.

A second disposable test held read-capable handles without delete sharing for all five components within the fixture tree (fixture root, Agent Home, `work`, Session root, and `files`). Ordinary rename failed for every held component, and succeeded after release. While the handles were held, a real MXC process launched and created, renamed, and deleted child files in `files`. This demonstrates normal operation with fixture leases, not a full-path guarantee above the fixture root or coverage of background, abort, and shutdown.

Do not enable the dynamic grant yet. For an `exec` design, confirm a trusted anchor, acquire each workspace component relative to that anchor without following reparse points, and own the leases until native process teardown is confirmed. For host file tools, the existing Windows confined-reader is evidence of a handle-relative read primitive only; writes and directory mutations still need their own boundary. A maintainer-backed ProcessContainer identity/lifetime guarantee could replace part of the `exec` lease design; none was established from the public references.

#### Directory lease lifecycle spike

The [Windows native integration case](../../../../src/builtins/tools/environment/process/sandbox/mxc.integration.test.ts) held the five fixture handles from before runner creation until the runner reported `control.released`. In all five routes, ordinary rename was blocked on every fixture ancestor before launch and while the child was live. The child could write and rename a file inside `files`. After teardown, the child PID was no longer live and each directory could be renamed and restored.

| Route | Tested termination |
| --- | --- |
| Foreground | Command exited normally after a fixture signal |
| Canceled foreground | Turn abort terminated the running command |
| Explicit background | Turn abort after handoff left the process alive; Process Tool kill terminated it |
| Yielded command | Turn abort after handoff left the process alive; Session cleanup terminated it and removed the record |
| Background at shutdown | Turn abort after handoff left the process alive; process registry shutdown terminated it and removed the record |

This supports attaching a future lease to each owned native run, not to the tool call or Turn. A terminal result alone is insufficient: existing runner unit tests cover delayed startup cancellation and show `released` can stay false when native cleanup is unconfirmed. Keep the lease on that path and report the incomplete cleanup. Production Session deletion and Runtime shutdown must preserve that ownership until process cleanup succeeds.

The first lifecycle fixture opened known paths by name. It did not establish trusted ancestry above the fixture, hold real leases during failed native teardown, or exercise the full Runtime shutdown.

#### Handle-relative acquisition spike

The same five lifecycle cases now start with a fixed local drive handle. The fixture root is opened relative to that handle with reparse traversal disabled; `home`, `work`, the Session directory, and `files` are then opened one component at a time relative to the preceding handle. Those five fixture directories stay open without delete sharing until the runner confirms release. The native tests still confirm ordinary rename is blocked before launch and while the child runs, child file I/O works, and directory rename succeeds after release.

The acquisition test rejects a junction in each of three positions: in the path from the drive to the proposed fixture root, at an intermediate component below the fixture, and at the final component. All three are native reparse rejections, not a result of a preflight pathname filter. The fixture and the previously opened parent can be renamed afterward, confirming that partial acquisition unwinds instead of leaking handles.

This proves the acquisition and lifecycle primitives work together in a controlled tree. It does **not** make an arbitrary production Agent Home a trusted anchor: the shared ancestors above the fixture were checked while opening the path but not held, and the runner still passes absolute pathname strings to native MXC. Blocking ordinary rename also does not establish that the namespace or directory metadata is immutable. Before enabling grants, define how the configured Agent Home's path stays stable from the volume through MXC teardown, without pinning arbitrary shared ancestors or silently falling back to a host write. If that cannot be established for a location, leave the managed directory unavailable there.

#### Windows Agent Home eligibility

The [standalone path contract](../../../decisions/adr-012-agent-home-path-unification.md#standalone-selection) selects the default `<user-home>/.my-agent` or an explicit `--agent-home` (relative values are resolved once against startup cwd). Existing junctions are resolved for normal Home selection, and missing directories are created with ordinary inherited permissions. Neither the origin of the option, successful `realpath`, nor a successful writable-directory check establishes authority over the resolved path.

| Resolved location | Proposed first-release treatment |
| --- | --- |
| A dedicated Agent Home provisioned for the Runtime identity on a fixed local NTFS volume, with a protected path from the volume to Home | First candidate for validation. Provisioning must establish ownership and namespace stability, not just point to an existing directory. |
| Default local user-profile Home, or an explicit override under that profile | Possible later candidate under the same proof. The default name, the user-profile prefix, and the configured path are not automatic eligibility. |
| Home under a shared checkout, common writable parent, or other unverified local tree | Leave the new Session grant unavailable. Checking only the permissions on `files` is insufficient; protection must cover the entire path. |
| Network or removable volumes, drive aliases, redirected paths whose resolved ancestry cannot be verified, or unsupported volume types | Not eligible for the first release. Keep ordinary Agent Home resolution and baseline tool policy unchanged. |

Use the Runtime account's trusted host operations, Windows administrators, and the OS as the trust boundary; do not assume isolation from other unsandboxed processes running as that same account. Do not trust model-controlled processes or other untrusted principals. Prove the unleased prefix is protected under that model, including who can replace entries via the parent, alter relevant metadata, or change permissions. A [Windows directory's parent can have delete-child rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants) independently of the child's ACL. Do not infer this protection from a one-time owner lookup or from a path prefix. Below the trusted boundary, acquire the ordinary, non-reparse directories relative to held handles and retain the leases through native teardown. If the existing sandbox plan gives an untrusted process independent authority to change this path, do not add or advertise the new grant; do not silently revoke the baseline access.

Validate that the path used by MXC identifies the same volume in its launch context. Windows [drive letters are not volume identities](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-volume) and their [namespaces can differ between logon contexts](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/local-and-global-ms-dos-device-names). The current runner expects drive-letter cwd and derives drive roots for MXC enumeration, so a volume GUID path is not a drop-in fix. Keep the first candidate to one proven deployment layout rather than building a general ACL analyzer, changing Home selection, or allocating a second state root.

Next validate a provisioned disposable Home and a rejected synthetic layout before exposing anything in the prompt. Success requires the actual native launch to honor the verified root; rejection must leave existing paths, approvals, and sandbox-off behavior unchanged. If this cannot be shown with the current MXC contract, leave dynamic sandbox grants disabled.

#### Fixed write helper spike

The [Windows native integration case](../../../../src/builtins/tools/environment/process/sandbox/mxc.integration.test.ts) launches a read-only fixture helper through the existing MXC runner. The command is a constant; the path and content travel as JSON in a dedicated environment field, never interpolated into the command. The direct helper call and the ordinary `exec` tool invoke the same fixed write under one static plan. There are no production tool or policy changes.

| Target | Direct helper | `exec` tool |
| --- | --- | --- |
| Owning Session fixture directory | Wrote exact content, including shell metacharacters and a NUL byte | Same |
| Sibling Session fixture directory | Native write denied; existing bytes unchanged | Same |
| Explicitly denied child inside owning directory | Native write denied; existing bytes unchanged | Same |

This proves fixed writes can use the existing native boundary. It does not prove a direct (shell-free) launcher, a production data transport, other filesystem operations, or a dynamic grant. The prototype still traverses the runner's shell bootstrap with a constant command, and its request shares the bootstrap's 64 KiB limit. It is not a suitable transport for arbitrary file content.

#### Production architecture impact

The change is cross-layer but does not require eight independent tool rewrites. Keep tool schemas, approvals, diff generation, and result shapes on the host. Preserve the existing backend when sandboxing is off and the existing access rules outside the new Session grant. For an operation routed to MXC, a helper failure must fail the operation, never retry it on the host.

| Area | Expected change |
| --- | --- |
| Runtime and contribution wiring | Resolve one effective per-call Session plan for both file tools and `exec`, with explicit restrictions taking precedence. Reuse the contribution's scoped resolver shape; production composition currently supplies only the base plan. Advertise the directory only when the effective boundary is ready. |
| Process boundary | Reuse MXC policy projection and process ownership/cleanup. Add a trusted, fixed helper entry point and bounded binary-capable request/result transport independent of shell output limits. Carry cancellation through the bridge and keep the directory lease until native teardown. File access must not depend on registering the model-facing `exec` tool. |
| File bridge | Add an MXC implementation for scoped filesystem I/O, including reads, stat/list, mkdir, write, and entry mutations. Keep policy as a preflight, not as the isolation boundary. Audit `resolve`/`canRead` for host metadata access, preserve entry-versus-follow and link semantics, and handle both paths of moves consistently. |
| Tool call sites | Most existing reads and writes already use the bridge. `apply_patch` still uses host `realpath`/`lstat` for projected entry identity; move and delete must preserve existing semantics. Keep image reads bounded. Verify directory traversal and grep do not require a separate native launch per entry or read; batch only if measurement calls for it. |

The largest unknown is safe dynamic grant ownership, not the tool interfaces. Before production wiring, resolve that gate and verify actual read/list and mutation semantics. Do not treat the write-only spike as support for enabling Session grants in the prompt.

## Resuming this branch

```powershell
git fetch origin
git switch --track origin/research/session-files-exec
npm ci
```

Use Node `>=24.21.0 <25` (verified with `24.21.0` and `24.22.3`). Windows MXC
tests need a Windows host that supports ProcessContainer; skips on another host
do not validate Windows behavior. Use a disposable Agent Home for experiments.

The branch also carries local commits that were not pushed when this Change was
closed, including the shared Exec temporary directory. Check
`git log origin/research/session-files-exec..HEAD` before assuming a clone
already contains that behavior.

## Recorded verification

```powershell
npx vitest run src/runtime src/builtins/tools/environment src/core/prompt SessionManager.lifecycle
npx tsc --noEmit
git diff --check
```

The Windows sweep returned 657 passed and 8 skipped; the type-check and
whitespace check passed. After the shared temporary directory change the
focused sweep over the same areas returned 618 passed and 6 skipped, and the
native Windows MXC file recorded 9 passed and 4 skipped.

In real Windows MXC, Miniconda started and loaded `sqlite3` from the default
host `PATH` rules without an installation write grant. A PowerShell PNG saved
and decoded in the command's temporary directory was removed after the command;
that observation predates the shared directory, where the file now survives.
With Sandbox off, an isolated Runtime used real `exec` and `publish_image` to
generate and read back a byte-identical Session artifact. That check used a
scripted model, not a live model or browser.

An exploratory Sandbox-on fixture temporarily registered `publish_image` only
for the test run. The allowed synthetic source produced one artifact with
matching bytes; explicit deny produced a policy error and no artifact. The
fixture and registration change were removed. This is not proof of source
identity across approval and open, nor of sibling/Fork isolation for
Sandbox-on publication.

## Existing contracts

- [Sandbox Execution](../../../specifications/sandbox-execution.md)
- [ADR-031 Shared Sandbox Filesystem Plan](../../../decisions/adr-031-shared-sandbox-filesystem-plan.md)
- [ADR-033 Shared Exec Temporary Directory](../../../decisions/adr-033-exec-shared-temporary-directory.md)
- [Attachments Support](../../../specifications/attachments-support.md#published-image-artifacts)
