# ADR-034: Sandboxed image publication from the owning Session

> Status: Accepted; implemented and validated for recorded Windows checks; Amendment 1 accepted, not implemented
> Decision date: 2026-12-13
> Owner: Project owner
> Acceptance: The owner accepted this decision and its specification revision on 2026-12-13 before implementation, with the Revision triggers below as the reopening condition.
> Related Plan: [Sandbox Image Delivery](../changes/active/sandbox-image-delivery/plan.md), items SID-1 and SID-4
> Specifications: [Attachments Support](../specifications/attachments-support.md#published-image-artifacts)
> Supersedes: none. Amends the "Windows with sandboxing disabled" scope in the Published image Artifacts contract.
> Amendment 1: Linux confined read, accepted by the owner on 2026-12-13. It replaces the opening sentence and the Host- and path-related clauses of the Decision and the Windows-only consequence, and qualifies the Host and relative-path revision triggers; it is accepted as design and not yet implemented.

## Context

The built-in `publish_image` is registered only when the Host is Windows and
Sandbox is off. With Sandbox enabled an Agent can generate a PNG but cannot
publish it, which blocks the last step of image delivery for every sandboxed
User.

The current publisher already has the parts a decision needs:

- It resolves the request against the owning Turn's prepared work directory,
  rejects absolute and unusual path components, and declares one `read` target
  plus the `tool_call` to `authorize`.
- `authorize` evaluates the declared operations against the Turn's effective
  `FilesystemPlan` through `policy.assert`, so a configured deny fails the call
  with `policy_denied`.
- The bytes come from the Windows confined reader: it opens a fixed drive as its
  anchor, then one multi-component relative path and the file, all with
  `OBJ_DONT_REPARSE`, and rejects a non-regular file or a link count other than
  one before reading with a byte limit.
- `sniffImage` and `prepareStoredImage` validate and snapshot what was read.

Two things are therefore separate, and the decision must keep them separate:

- The **admission** is a decision about a pathname, taken before any file is
  opened.
- The **read** is a software-confined operation whose result is the bytes that
  get committed.

The open question was whether the admission must be re-bound to the object that
is eventually read, for example by comparing a file identity.

## Decision drivers

- Sandboxed Turns should reach feature parity with unsandboxed Turns for a
  Session-local deliverable.
- Configured deny rules stay final; publication must not become the one host
  file operation that ignores them.
- Prefer no new machinery when an existing boundary already produces the
  guarantee.
- Keep approval semantics and the declared operations unchanged.
- Do not claim a boundary the implementation does not have.

## Options considered

1. **Keep publication disabled with Sandbox.** Rejected: it leaves a supported
   workflow unavailable and the shared temporary directory can only hand a file
   to another tool, not publish it.
2. **Register publication under Sandbox, keep the pathname preflight, and commit
   the bytes that were actually read.** Chosen. Deny stays final, the confined
   reader supplies containment, and no identity is compared.
3. **Bind the admission to the opened object** by capturing a file identity at
   admission time and comparing it with the handle's identity. Rejected as
   unnecessary cost: the reader already refuses reparse traversal anywhere in
   the path and refuses multiply linked files, so the remaining substitution
   window can only place another regular single-link file inside the same
   `files` directory. A process that can do that could equally have placed the
   file there deliberately, and could also write any other file the Turn is
   allowed to publish. Binding would add a policy surface and an identity
   contract for no additional containment.
4. **Drop the declared read and rely on the confined reader alone.** Rejected:
   it would make `publish_image` ignore configured deny rules while every other
   host file operation honors them.

## Decision

Register the built-in `publish_image` on Windows and Linux for eligible root Chat
Turns whether or not Sandbox is enabled, and keep the existing admission.

- The declared `read` operation remains, and its preflight keeps evaluating the
  Turn's effective `FilesystemPlan`, including the per-call Session files grant.
  A configured deny rule stays final and fails the call before any read.
- The admission is a **pathname-level** decision. It is not re-bound to the
  file that is opened, and no file identity is compared with it. The Session
  files grant keeps its pre-existing directory binding, so the grant stays
  attached to the directory it was created for.
- Which bytes may leave the Session is decided by the confined read: a fixed drive
  anchor and no reparse traversal on Windows, a root anchor and no symbolic-link
  traversal on Linux, and on both a regular file, a single link and a byte limit.
  The bytes actually read are the bytes that are validated and committed.
- Approval and the declared operations are unchanged, and the relative-path rules
  are unchanged apart from the Host-specific shape rule in
  [Amendment 1](#amendment-1-linux-confined-read).
  With Sandbox enabled, publication still requires a prepared work directory;
  when preparation fails the tool stays hidden for the Turn, and delegated Turns
  remain denied.
- Linux is supported through the same `publish_image`, the same admission and the
  same contract as Windows, with the relative-path shape rule following the Host.
  The read primitive is Host-specific; the rules above it are shared.

## Consequences

### Positive

- A sandboxed Agent can publish a Session-local image with the same approval and
  path rules as an unsandboxed one.
- One rule set stays in force: configured deny is final for publication exactly
  as it is for other host reads.
- No identity plumbing, no new policy surface, and no change to approval output.

### Negative

- Admission and read are not atomic. A file replaced between them is published
  if it is still a regular single-link file inside the same directory. The
  documented guarantee is containment plus the last-moment read, not an
  object-bound admission.
- `deny` is a path rule, so renaming a file out of a denied subtree escapes that
  rule. This is existing semantics for every host file operation, not a new
  exemption created here.
- Publication is limited to Windows and Linux. Other Hosts stay unregistered.
- The declared read is checked only when a `FilesystemPlan` exists. With
  Sandbox enabled it always does; when the Session files grant cannot be added,
  the read is evaluated against the plan without it and fails as
  `policy_denied`. A directory-binding failure fails the call as `failed`, not
  `policy_denied`. With Sandbox disabled there is no plan, so there is no path
  policy to enforce, exactly as for Windows before this decision.

## Amendment 1: Linux confined read

> Accepted by the owner on 2026-12-13 as design acceptance, before implementation.
> The clauses it replaces already carry the accepted text; the contract tests below
> are executed during delivery of item SID-4.

### Decision

- Register the built-in `publish_image` on Linux for the same eligible root Chat
  Turns, with or without Sandbox. Every clause the Decision fixes for Windows
  applies unchanged on Linux: the declared `read` and its preflight against the
  Turn's effective `FilesystemPlan`, configured deny staying final, a
  pathname-level admission with no file-identity comparison, unchanged approval
  rules, a relative-path shape rule that becomes Host-specific as described below,
  denied delegated Turns, and no publication without a prepared work directory.
- The Host differences are the read primitive and the relative-path shape rule;
  everything else is shared. Today `readWindowsConfinedFile` has one production
  caller, `SessionManager.readSessionWorkFile`. That call site becomes a dispatch
  to `readConfinedFile(directory, relativePath, maxBytes, signal)`: the Windows
  reader and a new Linux reader are its two implementations, and the per-Host
  guard plus the `maxBytes` validation move into that dispatcher. This is the
  first two-implementation port in `src/platform/filesystem`, whose only other
  file keeps an inline `process.platform` branch; elsewhere platform differences
  stay inline.
- Admission, policy and deny precedence, the directory binding, sniffing,
  conversion, `ATTACHMENT_RAW_MAX_BYTES` and snapshotting stay shared and
  unchanged. The relative-path shape rule is not shared today: the publisher
  performs it and each reader repeats it locally. It becomes Host-specific in both
  places rather than being factored into one helper, and the byte-limit check stays
  where it already is, inside the read primitive.
- The relative-path rules become Host-specific, following the filesystem each Host
  actually has. Components are split on `/` on Linux and on `\` or `/` on Windows.
  On both Hosts an empty component, a component that is exactly `.` or `..`, and a
  NUL byte are rejected; these three rules are stated explicitly because they are
  what rejects an absolute path, a traversal and an unrepresentable name. Windows
  additionally rejects a trailing dot or space, and the reserved characters
  `< > : " | ? *` together with U+0000–001F. Linux rejects nothing further, so a
  name that is legal there — one containing `\`, `<`, `:` or ending in a dot, for
  example — is publishable, while the same name is refused on Windows or denotes a
  different path there. A backslash is therefore an ordinary filename character on
  Linux and a separator on Windows, and the split is duplicated in every copy of
  the rule as described above.
- The Linux reader opens `/` as its anchor and walks every component of the
  Session files directory and of the requested relative path, one `openat` per
  component, with `O_NOFOLLOW` on each: intermediate components are opened as
  directories, the final one as a read-only file, all close-on-exec. The
  descriptor is then inspected, read and closed through Node: only a regular file
  with exactly one link is accepted, at most `maxBytes + 1` bytes are read, and
  every descriptor is closed on every exit path. The only native symbol this
  needs is `openat`.
- Root anchoring is provided by the walk itself: `/` plus `O_NOFOLLOW` on every
  component is what refuses a link anywhere in the path. The Session files
  grant's directory binding is a separate, grant-time canonicality check
  (`realpath === resolve(path)`) that exists only when a `FilesystemPlan` exists,
  so it is absent with Sandbox off; it is not what makes the read confined, and it
  does not pin the directory for the later open. A directory reached through a link
  is rejected on both Hosts for the same reason — Windows refuses it as a reparse
  point, Linux refuses the link on the walk — and no `realpath` is inserted to make
  such a directory readable.
- Every `openat` failure is one rejection carrying the `Confined source open
  rejected` prefix the Windows reader uses. Linux cannot reproduce that message's
  `(NTSTATUS 0x…)` suffix, so the prefix is what stays shared. No errno is read
  and no failure is classified: where a link sits in the path, and which errno a
  kernel returns for it, must not change the user-visible outcome, so the reader
  depends on neither.
- The regular-file/one-link message (`Confined source must be a regular file with
  one link.`) and the byte-limit message (`Confined source exceeds the byte
  limit.`) are reused verbatim rather than replaced with Host-specific wording for
  failures a user compares across Hosts. The tool-result wrapper prefixes either
  one with `Error executing tool "publish_image": `, so the text that differs
  between Hosts is only the reader's own.
- `openat2` and the `RESOLVE_*` family are not used: no kernel-version branch and
  no fallback path exist.

### Options rejected

- **Keep publication Windows-only.** It leaves a documented Session-local
  deliverable unavailable on a Host that already supports the same Session work
  directory, and the missing piece is one primitive rather than a policy.
- **`openat2` with `RESOLVE_NO_SYMLINKS` and `RESOLVE_NO_XDEV`.** It needs a
  newer kernel, a struct ABI and a fallback branch, and its extra guarantee — no
  mount crossing — is one this decision explicitly does not claim, so it buys
  nothing the amendment needs.
- **A Linux-specific publisher or a second policy path.** It would duplicate
  admission, deny precedence and snapshot rules, and let the two Hosts drift.
- **Reading and classifying errno to report why an open failed.** It would make
  the user-visible result depend on kernel-specific errno placement for a failure
  that is already one outcome, and it would add a second native symbol.

### What this amendment does not claim

- Mount crossings inside the Session files directory are not detected, exactly as
  on Windows. Each reader claims only its own Host's guarantee — no reparse
  traversal on Windows, no symbolic-link traversal on Linux — plus a regular file
  with one link and a bounded read.
- The admission is not object-bound on either Host, so a replacement between
  admission and read stays possible inside the same directory.
- No fixed-volume boundary is asserted on Linux. There is no equivalent of the
  Windows drive check and none is invented.

### Implementation surface

- `runtime-builder.ts`: the registration condition becomes Windows or Linux. The
  tool, its policy deny for delegated Turns and its approval behavior do not
  change.
- `SessionManager.readSessionWorkFile`: one call becomes the port dispatch.
- `publish-image.ts`: the relative-path shape rule selects its separators, its
  reserved-character set and its trailing-dot rule from the Host, and the tool's
  `path` description tells the model which separator to use. This is the half of
  the change that sits above the port.
- `windows-confined-read.ts`: keeps the Windows body — the drive anchor,
  `win32.parse`, the drive-type check and its own two-separator `confinedName` all
  stay there — while its host guard and `maxBytes` validation move to the
  dispatcher. Moving the limit check above the guard also means an unsupported Host
  with an invalid limit reports `Invalid confined source byte limit.` rather than
  the Host error.
- `linux-confined-read.ts`: new, the walk described above, with a local copy of the
  shape rule that splits on `/` only.
- Tests: the Windows-only publisher scenarios in `RuntimeApp.intake.test.ts` and
  the reader-boundary cases in `SessionManager.lifecycle.test.ts` become matrices
  that run on both Hosts. Each Host needs its own fixtures, and the existing Windows
  samples stop testing what they name on Linux: `..\fixture.bin` there is one
  ordinary component, and `/abs.png` is rejected by the empty-component rule rather
  than by an absoluteness check. `RuntimeApp` already admits Linux when it decides
  whether to prepare Session files, and the system prompt section has no platform
  condition, so neither needs a change.

### Validation for this amendment

To be executed while delivering SID-4 and recorded before that item is completed;
accepting this amendment is design acceptance and does not wait for them.

- One shared contract-test matrix, run on both Hosts: byte-identical round trip;
  symlink at an intermediate component; symlink as the final component; `.` or `..`
  component rejection; refused second link; refused byte limit; deny precedence
  with no committed artifact; absolute-path rejection; and per Host, a name whose
  shape the two Hosts judge differently — a name containing `\` publishes as one
  ordinary component on Linux while Windows reads it as a separated path.
- The existing Windows Session lifecycle cases keep passing unchanged.
- `tsc --noEmit` and `git diff --check`.
- Live Linux acceptance stays a separate delivery item and does not gate
  acceptance of this amendment.

## Revision triggers

Each trigger below falsifies a clause of the Decision. If one is observed, work
stops, the evidence is recorded, and this decision is re-reviewed before the
implementation changes again.

- A configured deny covering the source no longer stops `publish_image` with
  Sandbox enabled: the call commits an artifact instead of failing with
  `policy_denied`.
- The confined read admits a reparse point or a symbolic link anywhere in the path,
  a non-regular file, or a file with a link count other than one, or it stops
  honoring the byte limit.
- The bytes committed by the snapshot are not the bytes the confined read
  returned.
- Publication becomes reachable from a delegated Turn, a sibling Session, or a
  Fork that does not own the prepared work directory.
- Approval, the declared operations, or the relative-path rules change for
  publication, apart from the Host-specific shape rule this decision now includes.
- A Host other than Windows or Linux starts registering `publish_image`.
- The Windows confined reader gains a documented identity check that the
  admission could reuse. The "no identity comparison" clause must then be
  re-evaluated on its merits instead of being kept by inertia.

## Validation

Contract tests for the enabled path. The first three must fail without the
registration change; the last one guards the unchanged Windows path.

- An allowed image publishes and round-trips to identical bytes.
- A configured deny covering the source fails with `policy_denied` and commits no
  artifact.
- A relative path that escapes the directory, or an absolute path, is rejected
  before any read.
- With Sandbox off, the existing publication tests pass unchanged.

Reader boundaries — reparse traversal at an intermediate component or on the
`files` directory itself, `..`, and the byte limit — are already covered by the
Session lifecycle test and are not duplicated here.

## Migration and rollback

For Windows, one registration condition changes. Amendment 1 adds the Linux
registration, the read dispatch and the Host-specific path rule. Rollback restores
the condition; no persisted state, no compatibility window, and no caller migration.
Artifacts already committed stay valid.

## Follow-up

- Live acceptance (generate, store, publish, browser preview/download) stays with
  [Sandbox Image Delivery](../changes/active/sandbox-image-delivery/plan.md): item
  SID-3 for Windows, item SID-4 for Linux.

Process authority: [Development Workflow](../governance/development-workflow.md).