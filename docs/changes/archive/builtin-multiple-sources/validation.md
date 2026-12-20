# Built-in Multiple Sources Validation

> Status: Completed; validated on 2026-12-19; owner-accepted and archived on 2026-12-20
> Date: 2026-12-19
> Design: [Built-in Multiple Sources](design.md)

## Verified behavior

- `llm.builtin.sources[]` replaces the flat endpoint and provider-wide key;
  validation rejects the old shape, missing or duplicate source IDs, invalid
  base URLs, invalid relative endpoints, and duplicate upstream model IDs in
  one source.
- Empty `sources` and empty per-source `models` are accepted and start without
  protocol clients.
- Models publish source-qualified Catalog IDs (`<sourceId>:<escapedUpstreamId>`)
  with `:` and `%` escaping, while the selected source and protocol client
  receive the original upstream model ID and only that source's credential.
- Two sources can register the same upstream model ID and expose distinct
  generated Catalog IDs.
- Invocation metadata keeps the generated Catalog ID and the stable Built-in
  connection identity; Core's Thinking-history filter is unchanged.
- Source-owned replay validation wraps Thinking replay state with a route
  fingerprint; route changes omit incompatible Thinking for that source only,
  and credential or display-name changes preserve compatibility.
- Settings edits sources and models inside the existing atomic LLM draft/save
  transaction; source credentials use escaped per-source property paths and do
  not appear in returned values; Model Test uses candidate source/model drafts
  with explicit credential edits.
- Default-model submission is validated against the candidate Catalog; stored
  transcripts, named-Agent references, and Agent identity files are not
  rewritten. Old bare Built-in IDs fail exact resolution.
- `config.json.example`, ADR-016, the Configuration and Channel Specifications,
  and Current Architecture were updated for the new contract.

## Fixes made during verification

- Updated the remaining bare model IDs in the RuntimeApp captured-default test
  to source-qualified IDs.
- Routed four cross-module imports through the public
  `builtins/providers/builtin/index.ts` entry to satisfy FT-13.

## Validation gates

| Gate | Result |
|---|---|
| Focused Built-in config/provider/protocol, Settings, and Settings UI tests | 10 files / 284 tests passed |
| Unit (`npm test`) | 158 files / 2,280 passed, 14 skipped |
| Integration (`npm run test:integration`) | 12 files / 53 passed, 5 skipped |
| Architecture Fitness (`npm run test:fitness`) | 10 files / 16 tests passed |
| Lint (`npm run lint`, including workspace and Vue type checks) | Passed |
| Build (`npm run build`) | Passed; WebSocket Client assets verified; Host build audit 448 files passed |

Validation ran on Node v24.21.0 via fnm.

## Acceptance and archive

Implementation, validation, authority synchronization, owner acceptance, and
archive move are complete. No additional follow-up remains for this Change.
