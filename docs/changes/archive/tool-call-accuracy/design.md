# Tool Call Accuracy: Schema-Derived Call Guidance

> Status: Accepted and archived on 2027-01-02
> Date: 2027-01-02
> Owner clarification (2027-01-02): the diagnostic exists to guide the Model toward a correct next call, not to analyze the specific mistake it made. The error response is E1 alone: on rejection, show a schema-derived call shape and how to use it. D1 and D2 error analysis or repair proposals are not part of the delivery.
> Owner direction (2027-01-02): changes to `SystemPromptBuilder` sections require caution. P1 adds the framework-owned `# Tool Calling` section with a companion review of all Builder prompts. The review identified two aligned wording changes only: Behavior Rules now distinguishes retrying rejected input from other failures, and the default `AGENTS.md` template carries the same distinction. Other existing Builder prompts remain unchanged.
> Baseline: `dev` at `f9401d1`
> Type: Small Change delivering deterministic diagnostics (E1) and shared prompt guidance (P1). No Authority Architecture change or ADR is needed; Prompt Composition documentation records the new rendered section. Provider-specific strict decoding remains out of scope.
> Evidence: a 2027-01-02 real-session retrospective on malformed Tool calls, reviewed as supporting material and not as project authority. Its observations were not independently reproduced against the original provider transcript.
> Owner acceptance (2027-01-02): after local automated validation, independent review, and an owner manual trial, the owner accepted the delivered E1 and P1 scope. The owner reported that Tool calls no longer errored and that first-attempt success was higher, identifying the new Tool Calling section as the likely cause. This is qualitative manual feedback, not a controlled benchmark or a measured success rate.

## 1. Purpose

Improve Model-facing Tool-call accuracy with one small, evidence-bounded change: when structured input validation rejects a call, show the caller the shape of a correct call so it can retry successfully.

The error is teaching at the moment of need. Its job is to answer "how should I call this Tool?" rather than "what exactly was wrong with the call I sent?". The rejected payload provides only the trigger: validation failed. The guidance does not inspect that payload, classify the mistake, or repair it.

Valid calls, rejection conditions, the Tool envelope, capability ownership, Provider behavior, and execution outcomes remain unchanged.

## 2. Observed evidence and its limits

The note reports these failures in one session using the current envelope and models:

- `write_file` placed business fields at the root instead of under `input`, producing a generic missing-`input` error.
- `exec` placed `yieldAfterMs` at the root instead of under `control`.
- `task` placed the tool-owned field `subagent_type` at the root instead of under `input`; both `exec` and `task` failures were reported only as root-level additional-property errors.
- `memory_write` produced an additional-property error whose cause was not identified. Changing the wording and retrying passed. There is no captured failing payload here that establishes a schema or wording defect.
- A delegated child produced `command: "C"` where a longer quoted command was intended. Repeated output and interruption followed. That is a model-generation failure, not evidence that the Host's validation shape caused it.

The first three cases show malformed call placement on Tools whose correct schema the Host already has. They motivate showing that correct shape again as actionable guidance. One session is not a measured baseline and does not prove an error rate, justify changing `exec` semantics, or establish that a particular diagnostic wording helps. The unidentified fourth failure should not drive design.

## 3. Current implementation facts

These facts bound the design.

- Tool authors declare business parameters in a portable input schema. `ToolCapabilities` already owns optional `yield` and `snapshot` capabilities ([types.ts](../../../../src/core/tools/types.ts)).
- The Model receives a projected `{ input, control? }` envelope. `input` is required. A Tool declaring `capabilities.yield` receives the `yieldAfterMs` control schema; every other Tool receives a closed empty control schema ([model-tool-input.ts](../../../../src/core/tools/model-tool-input.ts)). Only `exec` currently declares `yield: true`.
- The Registry builder derives both projection and Model-facing capability guidance from the same declared capabilities, then validates the authoring schema separately ([registry-builder.ts](../../../../src/runtime/composition/registry-builder.ts)). A new parallel capability list would duplicate an existing single source.
- AJV runs with `allErrors`, no coercion, no default injection, and no property removal. Normalized errors retain `instancePath`, `keyword`, and `message` ([portable-schema.ts](../../../../src/core/tools/portable-schema.ts)).
- The current Model-facing formatter joins those internal errors. Missing and unexpected root properties appear only as generic messages without their names. These internal details remain useful for Host tests and operator diagnostics; this Change neither enriches nor removes them.
- Runner validates the envelope before before-Hooks and the transformed business input afterward. Both stages use the same schema-derived formatter and return the canonical immediate `invalid_input` result; semantic `tool_ctl` admission after schema validation remains a distinct Host decision.
- The stable contract already requires this envelope and capability filtering ([tools-and-hooks.md](../../../specifications/tools-and-hooks.md)). This Change preserves valid-input behavior and rejection conditions.
- Before this Change, `SystemPromptBuilder` had generic behavior rules but no section describing the Tool-call envelope. P1 now adds `# Tool Calling` when Tools are visible; per-tool instructions still come from Tool descriptions and projected schemas ([SystemPromptBuilder.ts](../../../../src/core/prompt/SystemPromptBuilder.ts)).
- Built-in protocol clients pass projected schemas to their providers as ordinary Tool schemas. They do not enable provider strict-structured-output modes ([OpenAIChatCompletionsClient.ts](../../../../src/builtins/providers/builtin/OpenAIChatCompletionsClient.ts), [OpenAIResponsesClient.ts](../../../../src/builtins/providers/builtin/OpenAIResponsesClient.ts), [AnthropicMessagesClient.ts](../../../../src/builtins/providers/builtin/AnthropicMessagesClient.ts)).
- `exec` intentionally owns Shell-command semantics: `command` is a string interpreted by `cmd.exe` or `/bin/sh`, with shared behavior across Host execution and each Sandbox runner ([builtin-tools.md](../../../architecture/builtin-tools.md), [exec-tool.ts](../../../../src/builtins/tools/environment/process/exec-tool.ts)).

## 4. Design principles

1. Preserve every accepted call and every rejection condition. Improve only what a rejected call tells the caller.
2. Guide the next call instead of analyzing the previous one. Do not explain which key was missing, extra, misplaced, or of the wrong type when a correct shape teaches the same placement without classification.
3. Derive guidance from schema and capabilities, never from semantic guesses about the malformed payload.
4. Keep guidance compact. The Model already receives each Tool's full schema; after rejection it needs one concrete shape and a short instruction for using it, not a second schema dump.
5. Treat existing schema and capability metadata as the source of truth. Do not add a hand-maintained capability declaration or a parallel table of error corrections.
6. Separate deterministic Host guidance from prompt experiments and provider features whose benefit depends on models or gateways.
7. Do not echo argument values or rejected keys in the new guidance; the expected shape contains only declared properties and type labels.
8. Do not expand this Change into naming, Shell semantics, Compaction, or general provider refactoring without separate evidence.

## 5. Proposal summary

| ID | Proposal | Value for guiding the next call | Cost and risk | Recommendation |
|---|---|---|---|---|
| E1 | Show one schema-derived expected call shape and a short usage instruction on structured `invalid_input` | Directly demonstrates the correct envelope, placement, declared names, optionality, and types when the Model needs them | Small deterministic renderer; depends only on existing schema and capabilities; adds text only on rejected calls | **Accepted and implemented** |
| D1 | Preserve and report the specific missing or unexpected property | Explains the past failure more precisely, but does not itself show the full correct placement | Adds normalized result fields and reason templates without advancing the stated guidance goal | **Not included** for this Change |
| D2 | Infer where a failed key belongs and emit targeted relocation hints or repaired calls | Can be specific in simple cases | Requires failure classification, destination rules, and potentially nested repair; redundant when E1 already shows the correct shape | **Not included**; unnecessary complexity for guidance |
| P1 | Add framework-owned `# Tool Calling` prompt guidance for the shared Tool-side/Host-side envelope, with a companion review of all Builder prompts | Prevents some first-attempt placement errors before any rejection exists and makes the shared parameter boundary explicit | Adds a stable prompt section and request tokens whenever Tools are visible; runtime benefit is unmeasured; changing Builder prompts required whole-builder review | **Accepted and implemented** with the two audit-aligned wording changes below |
| C1 | Keep capability facts in Tool metadata | Ensures guidance reflects the same Yield capability as the projected schema | Already implemented in the Registry path | **No new mechanism**; E1 reads existing metadata |
| C2 | Rename `control` to `host` | Might make host-control ownership more intuitive | Changes the model-facing contract, guidance, stable Specification, and tests for an unproven benefit | **Not recommended now** |
| C3 | Replace `exec.command` with an argv array | Could avoid some Shell quoting failures | Removes Shell composition features or adds a second execution mode; does not prevent truncated arguments | **Not recommended**; require separate evidence and design |
| M1 | Guard rendered guidance and measure failures later | Protects the correct-shape guidance and helps find recurring categories | Runtime telemetry needs storage/privacy decisions; live-model evaluation is nondeterministic and costly | **Deterministic unit tests now; broader measurement later** |
| R1 | Use constrained decoding or strict structured output | Can constrain shape/type at generation time where supported | Provider, model, Relay, and schema-profile dependent; guarantees no semantic correctness | **Future separate Spike**, not part of this Change |
| X1 | Flatten the envelope, add static per-Tool examples to normal prompts, or make Yield default-on | none justified | Loses Host separation, adds prompt redundancy, or broadens execution capability | **Do not adopt** |

## 6. Delivered E1: schema-derived call guidance

### 6.1 One trigger, one forward-looking response

When structured input validation rejects a call, return the canonical immediate `invalid_input` result with Model-facing guidance built from what a valid call looks like. The renderer takes only:

- the Tool's original business `input` schema, with its declared property names, required list, and portable types;
- `resolvedTool.capabilities`, which decides whether the Tool supports `control.yieldAfterMs`.

It does not read the submitted arguments, AJV error parameters, failure paths, or validation keywords. Missing versus extra versus mistyped fields all produce the same expected shape for that Tool. This is intentional: the goal is to show the correct way to call, not to explain how the attempt differed.

### 6.2 What the shape contains

Render the top-level `input` object from every property declared in the Tool's business schema:

- Use the actual declared property names in schema declaration order.
- Put required properties directly in `input`. Mark optional properties with `?` after the quoted key. This notation is instructional, not literal JSON.
- Replace values with type metavariables: `<string>`, `<integer>`, `<number>`, `<boolean>`, `<null>`, `<array>`, or `<object>`. Arrays, objects, and maps stay compact; their nested schema is already in the Tool definition.
- Always include required `input`.
- Include `"control"?:{"yieldAfterMs"?:<integer>}` only when the Tool declares `capabilities.yield`. Otherwise omit `control` from the example. Ordinary Tools still accept omitted or empty control under the canonical contract; omitting an unusable object teaches the useful shape without inviting a populated control.
- Include only declared properties. Rejected keys and values never enter the renderer, so unknown names cannot appear in the expected shape.

Showing all declared top-level properties is deliberate. A required-only example would omit optional `task.subagent_type`, which is one of the misplaced fields from the retrospective. Showing `subagent_type?` inside `input` teaches the correct place whether the rejected call omitted the envelope, put that key at the root, or failed elsewhere. For `exec`, showing optional `yieldAfterMs` inside optional `control` teaches both its location and its optionality. A non-Yield Tool's shape has no control object. A parameter absent from a Tool's shape is not part of its accepted input; the Model should not invent one.

Optional fields are shown so their proper placement and names are discoverable, not because every call should fill them. The usage instruction makes that distinction explicit.

### 6.3 Returned content

Keep the existing canonical result kind: immediate `invalid_input`. Replace the generic validator prose shown to the Model with this guidance template:

```text
Invalid input for tool "<name>". Call it again with this shape: <shape>. Keys marked ? are optional; include only those you need. Replace each <type> placeholder with your actual value.
```

The first sentence retains context that the call was not accepted. The rest is entirely forward-looking: a correct shape, how to read optional keys, and how to replace illustrative placeholders. There is no missing-key report, extra-key report, blame, repair hint, or raw validator message.

Rendered outputs for the Tools observed in the retrospective:

Any rejected call to `task`:

```text
Invalid input for tool "task". Call it again with this shape: {"input":{"description":<string>,"prompt":<string>,"subagent_type"?:<string>}}. Keys marked ? are optional; include only those you need. Replace each <type> placeholder with your actual value.
```

Any rejected call to `exec`:

```text
Invalid input for tool "exec". Call it again with this shape: {"input":{"command":<string>,"cwd"?:<string>,"env"?:<object>},"control"?:{"yieldAfterMs"?:<integer>}}. Keys marked ? are optional; include only those you need. Replace each <type> placeholder with your actual value.
```

Any rejected call to `write_file`:

```text
Invalid input for tool "write_file". Call it again with this shape: {"input":{"path":<string>,"content":<string>}}. Keys marked ? are optional; include only those you need. Replace each <type> placeholder with your actual value.
```

The same principle covers variations without inspecting what went wrong:

- A non-Yield Tool receiving a `yieldAfterMs` control gets its own shape without `control`, showing that this parameter is not part of calling it.
- `exec` receiving an unsupported control key gets the `exec` shape, whose only control field is optional `yieldAfterMs`.
- A nested business-input failure after passing the envelope gets that Tool's complete expected shape. The Model sees where declared top-level inputs belong; the nested schema remains available in the Tool definition.
- Multiple validation failures still get one short correct shape rather than several diagnoses.

### 6.4 Why this is enough for guidance, and what it trades away

The Model already knows its intended argument values. The common failure is not knowing where to put them in the Tool envelope or which optional Tool fields belong inside `input` versus host `control`. One schema-derived shape answers those placement questions directly. Names, nesting, required versus optional markers, and top-level types are all visible without reconstructing the failed call.

This approach deliberately does not diagnose nested constraints such as an invalid enum member, an out-of-range integer, or a wrong nested value type. An earlier draft discussed preserving the failed property in the short reason. That would explain the previous attempt, but E1's objective is to teach the accepted form. The full nested schema is still in the Tool definition, and valid inputs and rejection behavior are unchanged. If future evidence shows that guidance-only errors persist for non-placement reasons, richer explanation can be evaluated separately; it is not needed to establish this simpler first Change.

The shape is illustrative guidance, not a guarantee that copying metavariables literally produces a valid value. `<string>` is not a real path or command. "Replace each `<type>` placeholder with your actual value" tells the Model to reuse its intended content in the shown positions. Optional markers mean omit unneeded keys rather than literally sending a key named with `?`.

### 6.5 Failure boundaries and invariants

- **No failure classification.** Every structured validation failure for a given Tool renders the same expected shape, regardless of missing, unexpected, or invalid fields.
- **No error-to-destination mapping.** The renderer never decides that `subagent_type` should move into `input` or that a root `yieldAfterMs` belongs under `control`; those positions are simply part of the correct shape it always shows.
- **No payload repair.** It never copies, removes, reorders, defaults, or patches actual arguments and never needs to know all the wrong keys.
- **No nested example synthesis.** Only declared top-level properties and compact type labels are rendered. Nested constraints stay in the schema and existing internal validation details.
- **No rejected-data leakage.** Output property names come only from the Tool definition; values never appear.
- **No capability advertisement without capability.** Yield appears only for a Tool that declares it, and `control` remains optional even for `exec`.
- **No behavior change for accepted calls.** Validation rules, admission, approval, execution, and outcome kinds stay identical. Only the Model-facing content of structured `invalid_input` results changes.
- **No automatic retry.** Guidance is for the Model's next call. Runner returns the same immediate result and never replays input.

### 6.6 Scope, acceptance, and validation

Delivery is one shared schema-shape renderer and Model-facing formatter in `src/core/tools/tool-call-guidance.ts`, exported through the core Tools index and called by `AgentRunner` for envelope rejection and transformed business-input validation. Internal normalized validation errors remain unchanged for Host diagnostics and tests. No new package, schema library, provider field, configuration, Session record, event, persisted state, or Authority Architecture decision was added.

Validation covers:

- `task`, `exec`, and `write_file` render the guidance strings above; dedicated formatter and renderer tests pin schema order, all portable type labels, optionality, empty properties, and JSON quoting;
- `control.yieldAfterMs` appears only for a Tool declaring Yield, and `control` and `yieldAfterMs` are both marked optional; non-Yield output omits `control`;
- output is derived only from compiled business schema and `capabilities.yield`, never from rejected keys or values;
- Runner integration covers envelope failures (including rejected secret values that must not be echoed), Yield envelope failures, and failures after a Hook transforms business input, each returning the same canonical immediate `invalid_input` outcome;
- malformed JSON keeps its existing message, and `tool_ctl` schema failures use the common shape while its `op`/field-combination admission errors keep their existing Host-specific message;
- existing Runner tests continue to cover accepted ordinary and Yield calls and unchanged effective input, control handling, execution, and outcomes.

The first three observed placement failures motivated the cases; they are not claimed as reproduced regression inputs. The unknown-cause `memory_write` failure is not a dedicated requirement: every rejected call for its Tool receives the same schema-derived guidance.

## 7. P1 - dedicated Tool Calling section

> Status: Accepted and implemented with the companion review outcome recorded below; locally validated.

### 7.1 Direction and caution

Owner direction: adding a section to `SystemPromptBuilder` requires caution because its sections are stable, framework-owned prompt structure shared across callers and modes. The Tool-calling section was therefore accompanied by a review of the Builder's existing prompts as a whole. The review kept changes limited to the new section and wording necessary to align failure guidance.

The direct benefit is clearer first-attempt guidance before any validation error exists. Every projected Tool schema already carries the envelope and the Registry appends capability guidance to relevant Tools, so the instruction's marginal runtime effect is not measured. The delivered change remains deliberately small.

### 7.2 Owner, placement, and visibility

Added one framework-owned `# Tool Calling` section to `SystemPromptBuilder`, at the same heading level as its existing sections. It appears after full-only behavior and memory guidance when present, and before `# Project Context`, so the common protocol precedes potentially long Context content.

Rendered only when at least one Tool is visible (`params.toolNames` is non-empty):

- `full`: Root Turns receive it.
- `minimal`: delegated Child Sessions receive it too. Child preparation uses minimal prompts but still exposes Tools through their own definitions.
- `none`: keep returning the empty prompt. Tools supplied while `promptMode` is `none` remain outside P1's coverage; E1 still handles rejected calls.

Runtime already supplies visible Tool names to both Root and Child Builder calls, so visibility uses the existing projection. The instruction is not placed in full-only `# Behavior Rules`, which would miss Children, and is not appended to every Tool description, which would repeat one common protocol once per visible Tool on every request.

This section is framework-owned prompt text for the shared calling protocol. `TOOLS.md` remains user-editable Agent Context for local paths, hosts, methods, and conventions; do not repurpose it for global protocol text. The default `AGENTS.md` `## Tools` is also editable Context, not guaranteed framework prompt structure.

### 7.3 Delivered section content

```markdown
# Tool Calling

Each Tool call uses the envelope `{"input": {...}, "control"?: {...}}`.

- `input` is required and contains the Tool-side parameters. Use the property names, types, and nesting declared by that Tool's schema.
- `control` is optional and contains Host-side parameters that control how the Tool executes. Use only Host-side parameters explicitly declared by that Tool's schema; different Tools may support different Host-side parameters. Omit `control` when none are needed.
- Put Tool-side parameters only in `input` and Host-side parameters only in `control`. Do not add undeclared parameters to either object.
```

The section states only stable, shared facts:

- Parameters have two owners: Tool-side parameters go in required `input`; Host-side parameters that control execution go in optional `control`.
- Each side accepts only fields declared by that Tool. Which Host-side parameters a Tool supports, including whether it supports Yield, is discoverable from that Tool's projected schema and description.
- Concrete Tool parameters such as `subagent_type` and concrete Host controls such as `yieldAfterMs` do not belong in this global text. They remain Tool-specific schema/description facts and per-Tool capability guidance. Listing them globally would elevate a private parameter and require updating this section whenever capabilities expand.
- Future Host-side controls fit the same rule when a Tool declares them; the common section should not need modification for each addition.
- Failure recovery is not repeated here. E1 defines schema-derived guidance on rejected calls; this section only describes the common calling convention before a call is made.

The Host already projects Tool-specific Host controls into each Tool's schema and Registry guidance. The new section does not replace or change those mechanisms; it gives the common Tool-side/Host-side boundary once.

### 7.4 Relationship to `tool_ctl`

`tool_ctl` does not need a special envelope or dedicated functional introduction in this section. It is registered as a Host Tool with the common outer shape `{ input, control? }`. Because it declares no Yield capability, its projection is the ordinary envelope: required `input`, optional closed empty `control`, and no `yieldAfterMs`. Its Tool-side fields are its own `op`-dependent input schema. It remains a visible Tool definition subject to ordinary deny policy; what it bypasses is the ordinary concurrent-execution capacity slot, not the common calling convention.

Its description and schema already describe `list`, `abort`, and `snapshot`. Those operations are Tool-specific functionality, not shared calling rules, and should not be copied into `# Tool Calling`. Likewise, per-Tool snapshot guidance already explains when `tool_ctl snapshot` can read a Tool's retained content. Keeping operations in the Tool definition and common envelope rules in the global section also avoids advertising `tool_ctl` when it is denied or unavailable.

### 7.5 Companion review outcome

The review covered every existing `SystemPromptBuilder` prompt and its rendered conditions. Only two existing prompt locations needed wording alignment; the rest remain unchanged.

| Section | Outcome | Reason |
|---|---|---|
| Identity | Keep unchanged | Minimal fixed identity with no overlap or conflict |
| Behavior Rules | Necessary correction implemented | The old generic failure sentence could encourage explaining instead of retrying a rejected call. It now reads: "If a tool call's input is rejected, follow the returned guidance and retry with corrected arguments when possible. For other failures, explain the failure clearly and suggest alternatives." Other rules are unchanged |
| Memory Recall | Keep unchanged | Tool-name conditions and guidance remain accurate and capability-conditional |
| Project Context | Keep unchanged | Its separation from framework-owned rules and rendering are unchanged; heading style did not justify changing stable output |
| Environment | Keep unchanged | Path and temporary-directory facts remain concrete and behavior-backed; length alone was not a reason to trim them |
| Available Subagents | Keep unchanged | Responsibility versus `task` schema and Context remains clear |
| Available Skills | Keep unchanged | Loading rules and capability-conditional visibility remain consistent |
| Tool Calling | Added | Shared Tool-side/Host-side envelope rules; full and minimal when Tools are visible; no private parameters, Tool catalog, or duplicate failure recovery |

The default first-party `AGENTS.md` template repeated the same generic failure advice under `## Tools`. It was synchronized with the new distinction between following retry guidance for rejected input and explaining other failures. It remains editable Agent Context, not a framework guarantee, and existing Agent Homes are not overwritten. `TOOLS.md` remains local-notes guidance and was not repurposed. No other template or prompt text changed.

### 7.6 Implementation and ownership

Implemented in `SystemPromptBuilder` as a dedicated section rendered between Memory Recall and Project Context when `toolNames` is non-empty. The focused tests pin the exact section, presence in full and minimal modes, omission without Tools, empty `none` output, stable ordering, and absence of concrete parameters or Tool names. Prompt Composition authority records the section, trigger, modes, and boundaries. Runtime projection did not need modification because Root and Child preparation already pass visible Tool names.

P1 remains prompt guidance, separate from E1's deterministic failure response. Both were approved for implementation and delivered together on the design branch after their scopes were confirmed.

## 8. Other proposals

### C1 - Capability metadata as the single source

The recommendation is already present: `capabilities.yield` controls both the projected `control` schema and Registry guidance, and `capabilities.snapshot` supplies snapshot guidance text. E1 reads the same resolved schema and capabilities. Adding a second `caps` array or a global hand-maintained Tool-to-host-parameter table would create another fact to synchronize.

One minor existing maintenance caveat is that numeric/default Yield guidance is written separately from schema constants in the Registry builder. Sharing those constants could be defensive cleanup if that code is touched for a demonstrated reason, but no drift was observed here and it is not an accuracy requirement of this Change. The proposal's "render everything from a new metadata system" is therefore unnecessary.

### C2 - Rename `control` to `host`

The name may help some Models infer ownership, but it is not a schema fix: `subagent_type` would still be a business input and `yieldAfterMs` would still be an optional capability. The current stable Tool contract explicitly names `input` and `control`, and every projected schema, Runner branch, guidance, test, and documentation example follows it. Renaming is a model-facing contract change with a broad, observable surface and no measured improvement yet.

Decision: keep `control` for now. If future failure measurement after E1 and P1 still shows frequent Host-control placement errors, evaluate the rename as its own contract change with compatibility and migration analysis. Do not hide it inside a diagnostics Small Change.

### C3 - Replace `exec.command` with `argv: string[]`

Current `exec` is a Shell tool, not a direct process launcher. Its contract intentionally supports Shell syntax and uses different Host and Sandbox launch paths. Replacing the string removes or redefines compound commands, redirection, variable expansion, and every existing command workflow, including the approved authorization scope.

An argv array can reduce Shell quoting ambiguity for direct programs, but it cannot stop a Model from truncating an array or choosing the wrong program. The reported `command: "C"` is not a reproduced Shell-escaping failure in Host validation, and the note supplies no frequency for quoting errors relative to envelope errors.

Recommendation: do not change `exec` in this work. If later evidence isolates quoting failures, design an optional direct-execution form separately, with explicit mutual exclusion, approval, Sandbox, process, and cross-platform contracts. Do not silently change `command` semantics or add special Host parsing of an argv-like string.

### M1 - Measurement and regression evaluation

Two layers are useful:

- **Deterministic regression cases delivered.** Renderer/formatter tests and Runner integration tests pin the guidance and rejection behavior for representative Tools. They run in normal CI and cannot be affected by model sampling.
- **Runtime measurement later.** The owner's manual trial recorded in Section 10 provides qualitative evidence for P1's first-attempt benefit; it is not a controlled benchmark or a quantified success rate. The retry effect of E1 remains unmeasured in a live trial. If error rates need analysis, counting `invalid_input` by Tool and validation layer could show where malformed calls recur. It should not log raw argument values or arbitrary unknown key text. This is optional follow-up, not a prerequisite for the delivered Change.

A live-model conformance suite with correct and malformed calls could evaluate P1, E1 retry behavior, or naming changes, but model/sampler dependence, nondeterminism, and Provider cost make it unsuitable as the only regression gate. If such evaluation is desired, start with a small offline fixed-case protocol; do not build a general eval platform now.

### R1 - Constrained decoding or strict structured outputs

Provider-enforced Tool schemas could prevent some structurally invalid generations where supported. This is attractive long-term, but it is not a portable Host change:

- the three built-in protocols currently forward schemas without strict modes; support depends on Provider, model, and any Relay in between;
- strict modes impose schema-profile constraints that the current portable subset and optional/map fields may need to satisfy differently;
- a fallback for unsupported routes would still need E1 guidance;
- shape enforcement cannot guarantee that a command is semantically complete or that a Tool choice is correct. It would not by itself explain or prevent `command: "C"`.

Recommendation: if desired, open a separate time-boxed Provider capability Spike after the deterministic work. Any design must probe actual Relay/model support and keep ordinary schema projection as fallback. R1 is not part of this Change and was not required for E1 or P1.

### X1 - Directions not recommended

- **Flattening the envelope.** It would mix Host-owned controls into every Tool's business namespace and discard the uniform capability boundary. The evidence shows placement mistakes, not that placement constraints are wrong.
- **Static per-Tool examples in the normal prompt.** Most repeat the same envelope and would be paid for on every request. E1 renders one from schema only after rejection.
- **Yield enabled by default with exceptions.** Only `exec` opts in today. Defaulting to Yield would expand cross-Turn behavior and Host completion obligations merely to simplify prompt text.
- **A hand-maintained global host-parameter table.** With one actual Yield control and per-Tool schemas already generated from metadata, a second table adds duplication. Revisit only if many common controls make a derived global summary necessary.

## 9. Decisions and status

1. **E1 accepted and implemented:** On structured `invalid_input`, return the schema-derived correct call shape and how to use its optional markers and type placeholders. Accepted calls, rejection decisions, outcome kinds, and execution behavior are unchanged; no ADR was needed.
2. **D1 and D2 not included:** Neither naming the failed property nor inferring its intended destination advances forward guidance. Internal validation details remain available to the Host without new fields or Model-facing failure analysis.
3. **P1 accepted and implemented:** Add the framework-owned `# Tool Calling` section for visible Tools in full and minimal prompts. The companion review produced only the aligned Behavior Rules wording and default `AGENTS.md` template wording recorded in Section 7.5; other Builder prompts remain unchanged.
4. **Deferred:** C2, C3, broader telemetry, and R1. Revisit C2/C3 only with measured failure categories; evaluate R1 only through a separate Provider/Relay feasibility effort.
5. **Out of scope:** flattening, static per-Tool examples in normal prompts, default-on Yield, a manual host-parameter table, changes to `exec`, rejected-key or value echoing, payload patching, nested example synthesis, and automatic retry or orchestration.

## 10. Implementation and validation record

| Area | Delivered evidence |
|---|---|
| E1 renderer and formatter | `src/core/tools/tool-call-guidance.ts` derives top-level shape only from the compiled business schema and `capabilities.yield`; exported through the core Tools index |
| E1 runtime wiring | `AgentRunner` uses the same formatter for envelope rejection and transformed business-input validation failure while preserving canonical immediate `invalid_input`; malformed JSON and `tool_ctl` cross-field admission errors keep their existing guidance |
| P1 prompt | `SystemPromptBuilder` adds `# Tool Calling` in full and minimal modes when Tools are visible, leaves `none` empty, and aligns the Behavior Rules failure sentence |
| Default template | `templates/AGENTS.md` distinguishes rejected-input retry guidance from other failures; custom and existing Agent Context files remain untouched |
| Authority | `docs/architecture/prompt.md` records the new section, order, visibility, content boundary, and verification date |
| Focused validation | `SystemPromptBuilder.test.ts` (39), `tool-call-guidance.test.ts` (6), `init.test.ts` (10), and `AgentRunner.tool-pipeline.test.ts` (46): 4 files, 101 tests passed |
| Regression and static validation | Full `npm test`: 165 files, 2528 passed, 14 skipped (2542 total); `npm run lint` passed, including workspace TypeScript and WebSocket client checks |
| Independent review | Read-only review found no blocking correctness, security, or requirement gaps. Non-blocking observations: synthetic schemas in guidance tests, prefix-only `tool_ctl` schema-failure assertion, intentionally compact guidance for enum/nested constraints, and the existing limit that retrying may not correct an invalid value introduced by a Hook |
| Owner manual validation (2027-01-02) | The owner reported that Tool calls did not error and that first-attempt success was higher, attributing the improvement to the new Tool Calling section. Because successful first calls do not trigger E1, this observation supports P1's preventive guidance rather than the retry diagnostic. It is subject to model and task sampling and does not establish a quantified improvement |

The owner accepted the delivered scope on 2027-01-02. Deterministic tests guard the implementation; broader runtime measurement and the deferred C2, C3, and R1 directions are not acceptance conditions for this Change.