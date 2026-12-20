# Sandbox Enabled Defaults — Validation Record

> Date: 2026-12-20
> Status: Validated on recorded Windows and native Linux scope; archived 2026-12-20
> Plan: [Implementation Plan](plan.md)
> Decision: [ADR-039](../../../decisions/adr-039-sandbox-modes-and-permissive-filesystem-baseline.md)

## 1. Automated checks

| Check | Result |
| --- | --- |
| Root `tsc --noEmit` | Passed |
| `@my-agent/websocket-channel` `tsc` and `vue-tsc` lint | Passed |
| Unit suite (`npm test`) | 160 files, 2296 passed, 14 skipped |
| Native MXC integration (`vitest.integration.config.ts`, Windows) | 16 tests, 11 passed, 5 skipped; includes the new `permissive` baseline/write/deny/`.git` case |
| Native MXC integration (`vitest.integration.config.ts`, Linux WSL2 Ubuntu 24.04, bubblewrap 0.9.0, Node 24.21.0) | 16 tests, 15 passed, 1 skipped (online npm/HTTPS network test); includes the `permissive` baseline/narrow-write/hard-deny/`.git` case and Linux namespace `/tmp` isolation |
| Focused Sandbox unit tests on Linux (WSL2 Ubuntu 24.04) | 7 files, 58 passed, 2 skipped |
| `npm run build` | Passed, including client build, host build, verifications and audits |

## 2. Manual verification

- 2026-12-20 Windows interactive Agent check under `permissive`: Turn setup initially failed on locked Windows volume-root entries (`EBUSY` on `pagefile.sys`, then `EPERM` on `DumpStack.log`). Windows volume-root expansion now skips children whose canonical path rejects with `EACCES` / `EPERM` / `EBUSY` via `canonicalPathIfInspectable`; after rebuild and process restart the manual Agent session no longer failed.

The native MXC integration command run was:

```text
npm exec -- vitest run --config vitest.integration.config.ts src/builtins/tools/environment/process/sandbox/mxc.integration.test.ts
```

## 3. Acceptance map

| Design §8 acceptance area | Evidence |
| --- | --- |
| Omitted/`off` no plan, runner or scan; `strict` explicit-only; legacy boolean migration only to `strict`/`off`. | `config.test.ts` omitted/off/legacy tests; `filesystem-plan.test.ts` absent-plan and explicit strict volume-root tests; Runtime composition/Settings tests; `RuntimeApp.test.ts` Sandbox hot-toggle cases. |
| Permissive ordinary local reads and narrow writes through host and Exec policy. | `platform-policy.test.ts` Windows/Linux baseline and hard-deny matrices; `filesystem-plan.test.ts` permissive write-over-baseline precedence; `mxc.integration.test.ts` Windows and native Linux permissive cases; host file/search authorization tests. |
| Fixed-drive-only Windows baseline, per-Root-Turn volume-root expansion, child inheritance and no retained volume-root grant. | `platform-policy.test.ts`; `filesystem-plan.test.ts` Windows volume-root expansion and write-child shadowing cases; Runtime Turn capture tests; `mxc.integration.test.ts` native Windows expansion case. |
| Platform system roots, Linux pseudo-filesystem exclusions, Windows metadata denies and read-only baseline behavior. | `platform-policy.test.ts` Linux/Windows matrix tests; `filesystem-plan.test.ts` baseline precedence and hard-deny cases; software policy/bridge tests; native Windows and Linux `mxc.integration.test.ts` runs. Locked/inaccessible Windows volume-root children and hard-denied system files are skipped during expansion and rule resolution while an uninspectable target fails closed, without failing unrelated policy or Session-grant checks; covered by the `EBUSY` regression cases in `filesystem-policy.test.ts` and `session-files-grant.test.ts` plus the recorded Windows manual verification. |
| Configured write child under read baseline; Session files and `exec-temp` exceptions. | `filesystem-plan.test.ts`; `session-files-grant.test.ts` exact path and rejection cases; `mxc-runner.test.ts` shared-temp and Session files projection tests. |
| Hard denies cannot be reopened; direct `.git` under configured write root readable but not writable; absent/nested/expanded cases remain unprotected. | `filesystem-plan.test.ts` `.git` protection and configured-write rejection cases; `session-files-grant.test.ts`; `mxc.integration.test.ts` native `.git` read/write case. |
| Explicit `read`/`write`/`deny`, precedence, network modes, approval prerequisites, hot apply and Turn capture. | `filesystem-plan.test.ts`; `config.test.ts`; `RuntimeApp.test.ts` and intake/authorization suites; `mxc-runner.test.ts` network/policy failure cases. |
| Unsupported platforms/SDK/config/native launch fail closed without host-direct fallback. | `config.test.ts` invalid mode/field cases; `platform-policy.test.ts`; `mxc-runner.test.ts` capability/policy failures; Runtime no-turn and preparation-failure tests. |
| Documentation and Settings describe all three modes without conflating native MXC baseline with authored plan or treating Smart Reviewer as enforcement. | Settings and `SettingsPanel` tests updated for `mode` and network disabled while `off`; authority Specifications, ADR-039, Current Architecture and README synchronized. |

## 4. Scope and omissions

- Automated checks and the Windows native MXC integration run were executed on
  Windows. Native Linux checks were executed in one WSL2 Ubuntu 24.04
  distribution (x86_64, bubblewrap 0.9.0, Node 24.21.0): the MXC integration
  suite covered the `permissive` baseline, narrow write, hard deny, `.git`
  protection and Linux namespace `/tmp` isolation. Other Linux distributions
  and architectures were not run; the online npm/HTTPS network case remains
  skipped.
- A Windows manual Agent interaction under `permissive` exercised Windows volume-root expansion containing locked system entries; after the final `filesystem-plan.ts` skip fix it completed without the prior `EBUSY` / `EPERM` failure. No live manual browser UI check was run for this Change.
- The existing unrelated worktree changes were not included in this validation
  scope; no commit was created.
