# Spike: Linux confined read for image publication

> Status: Completed
> Type: Spike
> Owner approval: The owner approved this Spike and its execution on 2026-12-13.
> Related Plan: [plan.md](plan.md), item SID-4
> Related decision: [ADR-034](../../../decisions/adr-034-sandboxed-image-publication.md); Amendment 1 covering Linux is drafted and awaits owner acceptance.

## Question

The publisher's containment today comes from one Windows-only primitive. Can the
same guarantee be produced on Linux without new dependencies, and can the
existing Node code read from the resulting handle so that no `struct stat`
declaration is needed?

The guarantee is exactly three properties: no link is followed in any path
component, the target is a regular file with one link, and the read is bounded.

## Hypotheses

| ID | Hypothesis |
| --- | --- |
| P1 | koffi can call libc `openat` and the returned descriptor is usable by Node `fstatSync`, `readSync` and `closeSync`. |
| P2 | An anchor at `/` plus a component-by-component `O_DIRECTORY \| O_NOFOLLOW` walk reads a file byte-identically to the source. |
| P3 | A symbolic link at an intermediate component is rejected. |
| P4 | A symbolic link at the final component is rejected. |
| P5 | A file with two hard links is rejected through `nlink`. |
| P6 | A source over the byte limit is rejected. |
| P7 | A failing walk closes every descriptor it opened. |
| P8 | `errno` can be read after a failed `openat`. |

## Out of scope

- A mount-crossing guarantee equivalent to `RESOLVE_NO_XDEV`.
- Windows semantics, performance, and concurrent replacement of a directory
  component.
- Production code. The probe is disposable and is not merged.

## Exit criteria

Recorded evidence for every hypothesis. A failed hypothesis changes the design
before an ADR amendment is written.

## Method

A disposable script outside the repository, run in the existing Ubuntu WSL
environment: open `/` with `AT_FDCWD`, walk each absolute path component with
`openat` and `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`, open the final component
with `O_NOFOLLOW`, then inspect and read it through Node's descriptor APIs. Each
failure path closes every descriptor it opened.

## Results

Recorded in [spike-results.md](spike-results.md).

Process authority: [Development Workflow](../../../governance/development-workflow.md).