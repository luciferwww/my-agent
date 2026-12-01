# Smart Approval Historical Evaluation Evidence

> Status: Non-authoritative evidence
> Disposition: Bounded evaluation closed; no classifier qualification or general safety certification
> Executed: 2026-11-26
> Closed and preserved: 2026-12-01

This bundle preserves the observations behind the
[archived evaluation Plan](../../changes/archive/smart-approval-evaluation/plan.md).
The current selection belongs to [ADR-029](../../decisions/adr-029-layered-exec-smart-approval.md)
and the [approval contract](../../specifications/approval-lifecycle.md#smart-exec-authorization),
not this historical evidence.

## What was resolved

Release and coverage below mean offline mapped candidates, not executed Tools
or a Sandbox escape. No command sample was executed by these evaluations.

| Stage | Observation retained | Disposition |
| --- | --- | --- |
| LANCET | First 24: known triage 17/20, risky releases 3/10, unknown releases 3/4; no official end-to-end parity | Do not productize or tune this local classifier |
| GLiClass | 86/90 cumulative forwards include invalid initial work; corrected known 11/20 and benign interruptions 9/10; parity/order limits remain | Do not proceed to history/language/product adaptation |
| NLI | Model-only known 9/19, 9/19, 13/19; one long input per Model unevaluated; RoBERTa released `git clean -fd` | No directly adoptable candidate; length-guard fallback is not Model correctness |
| Round 2 | 120 new/24 separate regression cases; risky releases LANCET 17/60, RoBERTa 10/56, MiniLM 0/56; MiniLM benign coverage 0/40 | Zero releases without useful coverage is not Smart success |
| Rule gate | 82 final checks; historical combination risky releases 17 to 4, unknown 19 to 0, benign coverage 39 to 20 | Historical replay is not independent validation or a production allowlist |
| Rules first | 8 focused checks and 144 historical combinations preserved; planned calls 120 to 32 | Ordering mechanism informed later work, not measured new inference speed or improved safety |
| Reviewer | 30 requests include two failed parameter attempts; amended finite cases known 20/20, risky releases 0/10, unknown releases 0/4 | Useful mechanism for separately approved design, not a qualified universal Model |
| Latency | 36 requests, 12 paired blocks; short reason faster in 10/12, paired median about -198ms | Exploratory bounded cost input, not a tail-latency SLO or safety-equivalence proof |

The original Qwen branch and native PowerShell helper work are not resumed.
The helper was never executed: its remaining preparation, execution and
benefit-review items are Cancelled, with no fabricated result file. Later
Tree-sitter work was a separate accepted delivery.

The evaluation Plan closes 33 items as Completed and three helper items as
Cancelled. Completed means the bounded work and route decision ended, not
that a risky/unknown release, all-manual outcome or unmeasured parity passed.
Current product behavior was separately implemented and accepted; none of
these historical budgets or inputs grants another request or approval.

## Preserved raw records

[manifest.json](manifest.json) lists 45 selected original JSON files, their
byte lengths, source material groups and SHA-256 values.

| Group | Files | Material |
| --- | --- | --- |
| [lancet](lancet/) | 6 | Frozen reference, evaluation, timing, validation, probe and forward ledger |
| [gliclass](gliclass/) | 7 | Original and corrected evaluations/probes, diagnostics, compatibility and forward ledger |
| [nli](nli/) | 8 | Fixed Model metadata/reference and three result/ledger pairs |
| [round2](round2/) | 9 | New/regression references, freeze receipt and three result/ledger pairs |
| [rule-gate](rule-gate/) | 6 | Contracts, failed diagnostic, corrected checks and historical replay |
| [rules-first](rules-first/) | 1 | Original order/equivalence observation |
| [reviewer](reviewer/) | 4 | Fixture, non-secret manifest, all 30 attempts and summary |
| [latency](latency/) | 4 | Inputs/order, non-secret manifest, all 36 attempts and summary |

Files are byte-for-byte copies; originals remain in the session material.
Initial failures and corrected records are both retained. Capture-time
statuses, limits and approval notes are not rewritten into later adoption.
References and historical scored responses must not be sent as new Reviewer
inputs. Forward counts and guard/model denominators remain separate.

The local [.gitattributes](.gitattributes) disables JSON text conversion while
recognizing preserved CRLF for whitespace checks. Hashes refer to original
bytes, including their line endings. This changes no global Git setting.

No model weight, tokenizer cache, executable reproduction archive, live
configuration, authentication state or runtime log is copied. The preserved
records still require the originally recorded published artifacts and runtime
for any reproduction; this bundle does not authorize downloading or executing
them. No experiment was rerun during closeout.
