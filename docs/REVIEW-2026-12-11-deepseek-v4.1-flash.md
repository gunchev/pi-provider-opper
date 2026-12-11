# Review: pi-provider-opper

- Date: 2026-12-11
- Reviewer: DeepSeek V4.1 Flash (opencode-go/deepseek-v4.1-flash)
- Scope: README.md, docs/PRD.md, Makefile, .editorconfig, .gitignore
- No files were modified.

Where the PRD makes claims about Opper or pi, they were checked against the live API
(2026-12-11, read-only `GET /v3/models` with the local key) and against pi 1.8.0's `dist/`.

## Blocking issues

### B1. The metadata premise is inverted - Opper publishes almost everything the PRD says it doesn't

PRD §Problem and README say cost, modalities and reasoning come from models.dev.
Measured across all 1636 catalog entries (1272 of `type: "llm"`): `pricing` present on
1266, `input_modalities` on all 1272, `context_window` on all, `max_output_tokens` on
1144, `capabilities` on 1236, `params.reasoning` on 622. models.dev's `opper` provider
(`https://models.dev/api.json`) has **54 models** - ~4% of routes - and keys them by
bare model id (`claude-opus-4-7`), while Opper ids are route-prefixed
(`anthropic/claude-opus-4-7`, `gcp/claude-opus-4-7-eu`).

Fix: make R8 the primary and complete source; demote R9 to "fill `maxTokens` when
`max_output_tokens` is absent (128 routes) and nothing else unless a field is genuinely
empty"; delete the claim that Opper lacks modalities/reasoning; add a precedence table
(Opper → models.dev fallback → per-model override → `models.json` `modelOverrides`).

### B2. R13-R15 don't match pi's refresh contract, so offline startup and forced refresh both break

`refreshModels` is called **twice per refresh**: a cache-only phase
(`allowNetwork: false`, `force: undefined`, `credential` = only the *stored* credential
- for a `!command` key that is `undefined`) and then a network phase
(`pi-ai/dist/models.js:168-209`). `force: true` is how `pi update --models` and the
`--force` path ask for an unconditional fetch. R14 says "re-fetch when older than TTL"
and R15 says "on failure serve the snapshot" - neither mentions `allowNetwork` or
`force`, so the literal reading fetches during offline init and ignores `force`.

Fix: add explicit requirements - cache-only phase must return `context.stored.models`
and touch neither the network nor the key file; the TTL check must be
`if (!context.force && stored?.checkedAt && now - checkedAt < ttl) return;`; on a
failed network attempt still persist `{...stored, checkedAt}` (the built-in provider
does exactly this, `dist/core/remote-catalog-provider.js:127-133`) so a broken endpoint
doesn't stall every session start. Also state that `context.credential` is the only key
source (R2 currently says nothing about where the extension gets the key).

### B3. The catalog has no working trigger story, so success criterion 1 fails on first run

Verified: `pi --list-models` creates the runtime with `allowModelNetwork: false` -
cache-only (`dist/main.js`, `createAgentSessionServices` → `refresh({allowNetwork:false})`).
`pi update --models` never loads extensions at all (`dist/package-manager-cli.js:565-575`
builds a bare `ModelRuntime`), so it cannot refresh `opper` no matter what. The only
network refresh is the interactive/RPC background refresh after TUI init.

Fix: add a `/opper-refresh` command that calls
`ctx.modelRegistry.refresh({providers:["opper"], allowNetwork:true, force:true, signal})`
(the built-in llama extension does this), and reword the criteria as a sequence: one
interactive session (or `/opper-refresh`) → then `--list-models` lists Opper models.
Document that a cold cache plus `--list-models` yields an empty list by design.

### B4. R18 is wrong as written, and it will silently eat the user's hand-curated list

In `composeModelProvider` (`dist/core/provider-composer.js`), `applyExtension` replaces
the whole model list whenever the extension supplies `models` - including the
post-refresh list - and only `config.modelOverrides` is applied *after* that. So
`models.json` `models` entries for `opper` are discarded on refresh; only
`modelOverrides` wins.

Fix: R18 must say "per-model corrections belong in `models.json` → `modelOverrides`,
which is applied last", and add a migration requirement: on first run, remove the
2026-12-10 static `opper` block, otherwise the user's own entries disappear without
explanation.

### B5. No requirement for `thinkingLevelMap` / `compat`, even though Opper publishes exactly that data

`params.reasoning.supported` uses pi's own level names (`none|minimal|low|medium|high|xhigh|max`,
621 entries) and `params.reasoning.wire` names the wire field (`reasoning_effort` 384,
`enable_thinking*` 10, `chat_template_thinking*` 3, `thinking_type` 7, `thinking_level` 9, …).
Without mapping these to `thinkingLevelMap` and `compat.thinkingFormat` /
`supportsReasoningEffort`, pi offers levels the route rejects (400s) or silently drops
thinking on 766 reasoning-capable routes.

Fix: add R9a with an explicit mapping table (supported set → levels, unsupported → `null`;
wire → `thinkingFormat`), plus a `compat` note for the aggregator endpoint
(`supportsStore`, `supportsUsageInStreaming`) verified by a live round-trip.

### B6. Mandatory pi fields are left undefined, and zero cost is an accounting lie

`ProviderChatModelConfig` requires `input`, `cost`, `reasoning`, `contextWindow`,
`maxTokens` (`dist/core/extensions/types.d.ts:1531-1560`); the legacy refresh path does
not default them (`extensionModelFromDefinition` only fills `api`/`provider`/`baseUrl`).
R12 says "conservative defaults" without values. Worse, `cost: {0,0,0,0}` makes pi report
$0 spend for 1272 paid routes.

Fix: pin the numbers (`input: ["text"]`, `contextWindow: 128000`, `maxTokens: 16384`,
`reasoning: false`, cost zeros) and add a requirement that unknown-cost models are marked
as such (setting to exclude them by default, or a name suffix), so the footer never claims
a paid call was free.

### B7. Cost mapping is under-specified in ways that will produce wrong numbers

`pricing` is `{billing_unit: "per_mtok", input: [...], output: [...], cached_input: [...],
cache_creation: [...], cache_creation_1h: [...]}`, with 24 routes carrying
`thresholds: [128000]` and two price tiers - pi has `cost.tiers[].inputTokensAbove` for
exactly this. The sibling numeric field `cost` (e.g. `0.468` for a 5/27.5 route) is a
blended index, not $/Mtok, and must not be used. Batch routes are already published at
half price (2.5 vs 5.0 input), so the R6 rationale "they are half price" must not become
a division step, especially if models.dev cost is ever merged into a batch id.

Fix: specify `pricing.input/output/cached_input/cache_creation(_1h)` →
`cost.{input,output,cacheRead,cacheWrite}`, `thresholds` → `tiers`, arrays longer than
the threshold count rejected, and reverse the README sentence that frames batch as
"half price" rather than "already priced at half".

### B8. Key handling: private host path in published code, shell-injection hazard if configurable

R2 hardcodes `!cat $HOME/.pi/agent/bin/opper.key` inside the extension.
`resolveConfigValue` executes the command through `execSync`
(`dist/core/resolve-config-value.js`), so any user-supplied path added by R17 that is
interpolated into that string is arbitrary command execution.

Fix: default `apiKey` to `$OPPER_API_KEY` (models.dev's own env var for Opper), with the
file as an opt-in setting; if a path setting exists, read it with `fs.readFile` in the
extension, never by string-concatenating into a `!command`. Add a `0600` check with one
warning, and add "models.dev requests never carry the Authorization header" to R16.

## Improvements

- **Catalog size and picker usability.** 1272 `llm` routes cover only 577 distinct
  `model_id`s, and route variants share the same `name` (`anthropic/…`, `azure/…`,
  `gcp/…-eu`). R17's "zero config works" currently means a 1272-row picker of
  indistinguishable names. Add a default filter (e.g. exclude batch, collapse to one
  route per model/region) and a deterministic sort, and make display names
  route-qualified.
- **models.dev fetch cost.** `api.json` is 6.9 MB and supports weak-ETag revalidation
  (304, 0 bytes, verified). Cache the ETag and revalidate, or fetch it only when Opper
  leaves a field empty. A 24 h TTL that downloads 6.9 MB per session is disproportionate
  to the 54 models it enriches.
- **Failure bookkeeping.** R15 should also cover: one warning per process (not per
  refresh phase), a bounded timeout per request
  (`AbortSignal.any([context.signal, AbortSignal.timeout(10_000)])`, the built-in catalog
  uses 4 s attempts), and a single in-flight refresh guard.
- **Region rule.** R7's `-eu`/`:eu` heuristic matches reality only partly:
  `gcp/claude-opus-4-7-eu` exists, `:eu` lives in `service_route.id`, and the
  authoritative field is `region`. Prices differ by region (5.0 vs 5.5 input), so "never
  dedupe by route id" is the rule to state; the suffix heuristic belongs in a comment,
  not a requirement.
- **Batch rule.** Detect via `service_route.adapter`/`service_route.id`
  (`anthropic-batch/…`) rather than a substring of the model id; 174 entries, 157 of them
  `llm`.
- **Tests.** Success criterion 5 references a "hand-curated 2026-12-10 list" that isn't
  in the repo - commit it as `test/fixtures/opper-2026-12-10.json`. Add tests for:
  cache-only phase (no fetch, no key read), `force` bypass, failure still updating
  `checkedAt`, tier pricing, thinkingLevelMap derivation, and one opt-in live smoke test
  (tool call, abort, context overflow) per `custom-provider.md:210`.
- **PRD structure.** Missing: pi floor (1.8.0) and Node floor, logging mechanism
  (`console.warn`, since `refreshModels` has no UI context), idempotency of two-phase
  refresh, migration from the static list, and a phase plan.
- **Makefile.** `SHELL:=/usr/bin/env bash` only works on GNU make ≥ 4.4 (spaces in `SHELL`
  were split there; 4.3 fails with error 127) - use
  `SHELL := $(shell command -v bash || echo /bin/bash)` or pin `/bin/bash`.
  `setup/test/typecheck/publish/release` are unrunnable until `package.json`/
  `tsconfig.json` land; land a minimal `package.json` with the skeleton or label the
  targets pending. `release` should depend on `check`, validate `V` semver-greater and
  tag-absence, and stop printing a push command it doesn't run. `publish` should depend
  on `check pack`, preflight `npm whoami`, and pass `--access public` for a scoped name.
  Line 12's comment "a pilot uses next, never latest" contradicts `TAG ?= latest`. Add
  `dev` (`pi -e ./src/index.ts`) and `smoke` (guarded live catalog probe) targets; extend
  `clean` to `dist/`, `coverage/`, `*.tsbuildinfo`.
- **.editorconfig.** `max_line_length` is not a core EditorConfig property and no common
  plugin honours it. TypeScript has no entry, so `*.ts` falls back to `[*]` with no
  indent rule - add `ts`/`tsx` to the 2-space group and `[*.sh]`.
- **.gitignore.** Add `dist/`, `coverage/`, `*.tsbuildinfo`; narrow `*.key` (it will also
  swallow fixtures) and decide explicitly whether `.trail/` is committed, since
  `make graph` writes there.
- **README.** License is `TODO`, which blocks publishing. "~1300 LLMs" should be
  "1272 routes over 577 models". The house-style reference to `pi-kv-compact`/
  `pi-resource-guard` is stale - `~/github/gunchev/pi-provider-local` is the
  byte-identical sibling (Makefile, .editorconfig, .gitignore all identical), so point
  there. Add key setup (`chmod 600`), the first-run refresh step, and the dev loop.
