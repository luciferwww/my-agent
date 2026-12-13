# ADR-034: Sandboxed image publication from the owning Session

> Status: Accepted; implemented and validated for recorded Windows checks
> Decision date: 2026-12-13
> Owner: Project owner
> Acceptance: The owner accepted this decision and its specification revision on 2026-12-13 before implementation, with the Revision triggers below as the reopening condition.
> Related Plan: [Sandbox Image Delivery](../changes/active/sandbox-image-delivery/plan.md), item SID-1
> Specifications: [Attachments Support](../specifications/attachments-support.md#published-image-artifacts)
> Supersedes: none. Amends the "Windows with sandboxing disabled" scope in the Published image Artifacts contract.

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

Register the built-in `publish_image` on Windows for eligible root Chat Turns
whether or not Sandbox is enabled, and keep the existing admission.

- The declared `read` operation remains, and its preflight keeps evaluating the
  Turn's effective `FilesystemPlan`, including the per-call Session files grant.
  A configured deny rule stays final and fails the call before any read.
- The admission is a **pathname-level** decision. It is not re-bound to the
  file that is opened, and no file identity is compared with it. The Session
  files grant keeps its pre-existing directory binding, so the grant stays
  attached to the directory it was created for.
- Which bytes may leave the Session is decided by the confined read: drive
  anchor, no reparse traversal, regular file, single link, byte limit. The bytes
  actually read are the bytes that are validated and committed.
- Approval, the declared operations, and the relative-path rules are unchanged.
  With Sandbox enabled, publication still requires a prepared work directory;
  when preparation fails the tool stays hidden for the Turn, and delegated Turns
  remain denied.
- Linux is not supported. The publisher depends on the Windows confined reader,
  and `publish_image` is not registered on Linux today even with Sandbox off.
  This decision does not add it.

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
- Publication stays Windows-only.
- The declared read is checked only when a `FilesystemPlan` exists. With
  Sandbox enabled it always does; when the Session files grant cannot be added,
  the read is evaluated against the plan without it and fails as
  `policy_denied`. A directory-binding failure fails the call as `failed`, not
  `policy_denied`. With Sandbox disabled there is no plan, so there is no path
  policy to enforce, exactly as before this decision.

## Revision triggers

Each trigger below falsifies a clause of the Decision. If one is observed, work
stops, the evidence is recorded, and this decision is re-reviewed before the
implementation changes again.

- A configured deny covering the source no longer stops `publish_image` with
  Sandbox enabled: the call commits an artifact instead of failing with
  `policy_denied`.
- The confined read admits a reparse point anywhere in the path, a non-regular
  file, or a file with a link count other than one, or it stops honoring the byte
  limit.
- The bytes committed by the snapshot are not the bytes the confined read
  returned.
- Publication becomes reachable from a delegated Turn, a sibling Session, or a
  Fork that does not own the prepared work directory.
- Approval, the declared operations, or the relative-path rules change for
  publication.
- A Host other than Windows starts registering `publish_image`.
- The Windows confined reader gains a documented identity check that the
  admission could reuse. The "no identity comparison" clause must then be
  re-evaluated on its merits instead of being kept by inertia.

## Validation

Contract tests for the enabled path. The first three must fail without the
registration change; the last one guards the unchanged path.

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

One registration condition changes. Rollback restores it; no persisted state,
no compatibility window, and no caller migration. Artifacts already committed
stay valid.

## Follow-up

- Live acceptance (generate, store, publish, browser preview/download) stays with
  [Sandbox Image Delivery](../changes/active/sandbox-image-delivery/plan.md) item
  SID-3.

Process authority: [Development Workflow](../governance/development-workflow.md).