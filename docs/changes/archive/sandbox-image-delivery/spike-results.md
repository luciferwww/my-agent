# Spike Results: Linux confined read for image publication

> Status: Completed; owner confirmed 2026-12-13
> Type: Spike
> Specification: [spike-specification.md](spike-specification.md)
> Related Plan: [plan.md](plan.md), item SID-4

## Environment

- Ubuntu 24.04 on WSL2, kernel `5.15.167.4-microsoft-standard-WSL2`, glibc 2.39.
- Node.js 24.21.0.
- `koffi` 3.3.8 installed from the public registry. The repository lockfile
  already lists `@koromix/koffi-linux-x64` as an optional platform package, so
  no dependency change is needed for production.

## Observations

| ID | Result | Observed |
| --- | --- | --- |
| P1 | Pass | `openat` returned a descriptor that `fstatSync`, `readSync` and `closeSync` accepted; a 14-byte file read back as `confined-bytes`. |
| P2 | Pass | `/` anchor plus component walk read the file byte-identically from `work/<session>/files/report.png`. |
| P3 | Pass | Intermediate symlink rejected: `openat` returned `-1`, `errno` 20 (`ENOTDIR`, because the component is opened as a directory). |
| P4 | Pass | Final symlink rejected: `openat` returned `-1`, `errno` 40 (`ELOOP`). |
| P5 | Pass | A second hard link was rejected through the Node `nlink` value (2) on the FFI descriptor. |
| P6 | Pass | A 2048-byte source read with a 1024-byte limit was rejected. |
| P7 | Pass | 50 consecutive failing walks left the descriptor count unchanged (22 before, 22 after). |
| P8 | Pass | `__errno_location()` read through a koffi pointer returned the exact errno values above. The reader does not use it: any failed `openat` is one rejection. |

## Conclusions

- All hypotheses hold on the recorded environment. The Linux counterpart of the
  Windows primitive is a directory walk that needs exactly one FFI symbol
  (`openat`); inspection, reading and closing stay in Node.
- `O_NOFOLLOW` on every component reproduces the Windows guarantee that no link
  is followed anywhere in the path. No `openat2` and no `RESOLVE_*` flags are
  needed, so the reader works on kernels without `openat2` and needs no
  fallback branch.
- Rejections need no errno handling: any failed `openat` is one rejection, so
  the design does not depend on where a link sits or which errno a kernel returns
  for it. P3 and P4 recorded different errno values, which is exactly why that
  difference is kept out of the user-visible result.
- Everything above the primitive can stay shared: admission, policy,
  `directory-binding`, sniffing, conversion, the byte-limit constant and
  snapshotting. Path-shape validation and the limit check are currently duplicated
  between the publisher and the primitive rather than factored out, so each reader
  repeats them locally. The port surface is one function with the same arguments as
  the Windows reader.

## Residual risks

- Mount crossings inside the Session files directory are not detected and are
  not claimed; the Windows reader likewise claims only "no reparse traversal,
  regular single-link file, bounded read".
- The probe did not exercise concurrent replacement of a directory component.
  The guarantee at that boundary is the same as Windows: the read is
  last-moment and self-contained, and the admission is not object-bound.
- The probe ran on one kernel and one libc. Older kernels are expected to behave
  the same because only `openat`/`fstat` semantics are used.

## Impact on the design

Item SID-4 is feasible as scoped: one shared confined-read port, two platform
implementations, one shared contract-test matrix. ADR-034 Amendment 1 and
specification revision 2 are drafted and await owner acceptance; the
implementation has not started.

Process authority: [Development Workflow](../../../governance/development-workflow.md).