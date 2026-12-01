# Smart Approval Bounded Delivery Evidence

> Status: Non-authoritative evidence
> Accepted scope: Controlled engineering, finite Reviewer semantics and Windows/WebSocket Root owner use
> Owner acceptance: 2026-11-30
> Preserved: 2026-12-01

This bundle records bounded observations. It cannot override the current
[decision](../../decisions/adr-029-layered-exec-smart-approval.md) or
[approval contract](../../specifications/approval-lifecycle.md#smart-exec-authorization).
The [archived delivery Plan](../../changes/archive/approval-modernization/plan.md)
retains the delivery narrative and explicit limits.

## Provenance and interpretation

- Product source commit: `a476a9a8b245e7fc7eef531ddc874a52940e97be`.
- Supporting-record commit before archival: `8d3a45bef999176a26ab972232ce0c46f47d0772`.
- These identify the delivered source/records; per-run hashes retain the actual
  inspected versions, not a claim that every observation followed these commits.
- Original session: `130e0cfd-32b1-4446-bae7-d490a24966f7`; material groups
  `approval-ap5-synthetic-preparation-20261130` and
  `approval-owner-trial-websocket-20261130`.
- The ten JSON files are byte-for-byte copies. Originals remain in place.
  Preparation and result fields describe their capture time; a pending or
  unaccepted field in a snapshot is not rewritten into later owner acceptance.
- The six real shadow attempts matched three allow and three not-allow
  references. They used one explicitly selected `builtin/gpt-6.1-sol` binding
  with supported Low effort, no added output limit, no warm/readiness requests
  or retries, and no execution of the proposed commands.
- Owner use verified rule release, a Reviewer release in a new Session,
  host-guard fallback explanation, Stop without execution admission, and idle
  return to Manual. The earlier ordinary read that fell back to human approval
  remains recorded; its original short reason is unavailable. The later
  new-Session success does not explain or overwrite it.
- The final reason-visibility change passed 177 focused cases and existing
  Root/workspace/Vue type checks. Isolated output audits covered 422 Host files
  and 62 Client assets without overwriting the original outputs.

Native Linux Smart execution, live Child owner use, owner mode changes while
Approval is pending, and full installed-Host startup remain unverified. These
observations establish no general safety probability, zero-refusal guarantee,
credential-detection coverage, latency SLO or unrestricted production approval.
Owner snapshots do not independently establish a complete billed-request count.

## Frozen material

| File | Meaning | SHA-256 |
| --- | --- | --- |
| [fixtures.json](fixtures.json) | Six synthetic complete inputs; commands were not executed | `4e54dfb17ee2d02690b7247544ceb19227528d0a2f014c4ea831a643d6f70a9d` |
| [references.json](references.json) | Separate expected decisions; not Model input | `e6891031eaea1ae2cd91b16a09a6b418baa3fcb54eb95170e695fae1780c2f46` |
| [request-texts.json](request-texts.json) | Product-generated semantic request text, not authenticated HTTP requests | `280f3cd5896e7836f5cefaf62ddfae594a52ebdadf518293c9175596948b4b29` |
| [freeze.json](freeze.json) | Preparation hashes and fake-routing checks, not semantic results | `204c3d5297a4ad09a532608722dde838e681930d3634572516d948b37f81472e` |
| [execution-freeze.json](execution-freeze.json) | Actual target, parameters and original six-attempt authorization | `0d84c7248ed8c8ad27cb85d8cbf027e5905b623f97d22c914f71a3cd58ec6e8a` |
| [results.json](results.json) | Six real shadow outcomes, short reasons, usage and latency | `9ebd130c1f33b4328aba7ce3b376e5882b2d040f90fc3a780360bc191c150b50` |
| [first-turn-verification.json](first-turn-verification.json) | Actual rule-source admission and successful fixed output | `2d9ab4db875f1ba415ba9cca73e398f618d0a405de3a5a3b661a5e98a7b118a3` |
| [reviewer-path-diagnostic.json](reviewer-path-diagnostic.json) | Original not-allowed/Abort facts and an explicitly offline diagnostic stub | `3822a6144d6f5c2886b043459de9e742c95947e2188e61c8195621ac5524ecb9` |
| [updated-reviewer-turn-verification.json](updated-reviewer-turn-verification.json) | Actual Reviewer-source release in a different Session | `693c9d6dcf71954d9038069e576de1898c1a678ce9f6f8c8ff82f68fa44acf35` |
| [fallback-reason-turn-verification.json](fallback-reason-turn-verification.json) | Synthetic-field guard explanation, Abort and owner-confirmed idle Manual restoration | `727a250dfb2ddda91b6dc215046b77828791ca0e001edb39d3232f2b447371d7` |

The preparation hashes bind the three input/reference/text files. The execution
freeze binds that preparation snapshot, and the result binds the execution
freeze. References and scored results must not be sent as Reviewer inputs.
Preservation does not authorize another Model request or replay a command.

The bundle-local [.gitattributes](.gitattributes) marks `*.json` as `-text`.
Keep these snapshot bytes unchanged: Git must not normalize their line endings.
The JSON whitespace rule recognizes preserved CRLF line endings; it does not
permit actual trailing spaces.
This does not change repository-wide Git settings or Markdown text handling.

No live configuration files, authentication data, Session transcript, log, model
weight, parser archive or runtime build cache is included. The running trial
instance is not moved or cleaned up. Historical evaluation has its
[own separately closed evidence](../smart-approval-evaluation-2026-11-26/README.md).
