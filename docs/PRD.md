# PRD: pi-provider-opper

## Summary

A pi extension that registers [Opper](https://opper.ai) as a model provider and
keeps its model catalog current by fetching Opper's catalog API and persisting
the result between runs. Opper publishes most metadata itself (pricing,
modalities, context, reasoning parameters); models.dev only fills fields Opper
leaves empty.

- pi floor: 1.8.0. Node floor: 22.19.0 (pi's own).
- The extension is a provider extension: `pi.registerProvider("opper", {...})`
  with `refreshModels`, plus one command, `/opper-refresh`.
- Opper already publishes `@opperai/pi-provider`. This repo exists because it
  persists the catalog for offline `-p`/`--list-models` use, keeps tier pricing
  and thinking metadata, and merges the whole catalog (a snapshot on 2026-12-11:
  1278 routes, 861 standard, 855 by default after the 6 unpriced are excluded);
  do not install both (same provider id).

## Problem

pi discovers models statically from `~/.pi/agent/models.json`. Opper serves
1278 LLM routes over 578 upstream models behind one OpenAI-compatible endpoint
and changes that catalog often, so a hand-maintained list drifts: new routes
never appear, retired ones fail at request time, and metadata goes stale
silently. The 2026-12-10 hand sync is a snapshot, not a fix.

Opper's API is the primary metadata source. Its gaps are narrow:
`max_output_tokens` is absent on 129 routes, and models.dev's `opper` provider
covers only 54 models keyed by bare model name (`claude-opus-4-7` vs Opper's
route-prefixed `anthropic/claude-opus-4-7`), reaching 469 of the 1278 routes.
models.dev is a fallback, not the source.

## Goals

- Opper models appear in pi without any Opper entries in `models.json`.
- The catalog tracks Opper's API automatically.
- Metadata is at least as good as the 2026-12-10 hand-curated list.
- Offline startup never depends on the network.
- The API key never appears in logs, cache files, or the repository.

## Non-goals

- A custom streaming implementation. Opper speaks `openai-completions`.
- OAuth or interactive login.
- Downloading or managing models.
- Changing how pi composes `models.json` overrides.

## Requirements

### Provider registration

- **R1.** Register a provider named `opper` with
  `baseUrl: https://api.opper.ai/v3/compat` and `api: openai-completions`.
- **R2.** Registration form: the legacy `pi.registerProvider("opper",
  {...})` form, with a **fixed** `apiKey: "!cat $HOME/.pi/agent/bin/opper.key"`
  (a constant, never assembled from user input). The extension hardcodes the
  same path and stats its mode once per process, only to warn if it is
  missing, unreadable or not 0600; the fetch never reads the file (R4).
  No environment-first switch: the factory *could* compute a string per run,
  but that adds a second config surface and shell interpolation for no gain,
  and `$ENV` would hide the provider whenever the variable is unset.
  A configurable key path is future work and would require the native
  `Provider` form with `auth.apiKey.resolve`, whose refresh contract (publish
  updates, return nothing) differs from the legacy one this PRD describes.
- **R3.** Registration works from the extension factory, so models are
  available to startup selection once a snapshot exists.

### Catalog discovery

- **R4.** Implement `refreshModels({ allowNetwork, force, credential, stored,
  publish, signal })`: fetch `GET https://api.opper.ai/v3/models?type=llm&limit=2000`
  with `Authorization: Bearer ${key}` where `key` is `credential.key`
  after narrowing `type === "api_key"` (pi resolves the
  `!cat` command before phase 2; the extension never reads the key file for
  the fetch, and pi skips phase 2 entirely if the key cannot be resolved) and
  pass `signal` to every fetch. The
  response fields are `models/total/offset/limit/has_more`; with `limit=2000`
  it never paginates, but follow `has_more` if it does. Every pi caller aborts
  a catalog refresh at 15 s (interactive startup background refresh,
  `/model`, RPC background refresh, auth login); `pi update --models` only
  refreshes built-in providers and never loads extensions. Use a
  12 s deadline for the catalog GETs, fetched in parallel under pi's 15 s
  caller budget. RPC starts that refresh early, so assume the callback may run
  before the extension is bound and may have no ctx (R22 handles it
  defensively). An aborted refresh is
  swallowed silently by pi (no error, no persist, retried next start), so
  record a "last refresh aborted" status for R23 instead of relying on a
  warning at abort time.
- **R5.** Include only chat-capable LLM entries (`type: "llm"`). Decision and
  other model types are skipped.
- **R6.** Service tiers come from the API's `ModelListItem.service_tier` enum
  (`flex | priority | ultrafast | economy | batch | background_2h |
  background_8h`), never from an id substring; the route counts below are the
  2026-12-11 snapshot. Fetch the whole `type=llm`
  catalog once (R4) and filter client-side: a `?service_tier=default` fetch
  would make `includeTierRoutes` unable to ever see a tier route. `batch`
  (158) is always excluded: Opper serves it only through `POST /v3/batches`
  and the compat endpoint answers 404 `model_not_found`. An absent
  `service_tier` field means the standard route. `background_*` (6) is always excluded
  too: it requires the Responses API, so it cannot work on an
  `openai-completions` provider. `flex` (118), `priority` (130), `ultrafast`
  (4) and `economy` (1) are callable by id; they add 253 routes on top of 861
  standard (+29%), so they are excluded by default with `includeTierRoutes`
  to include them. The non-default total is 417 = 253 + 158 batch + 6 background.
- **R7.** Terminology (same snapshot): `id` is the route (1278), `model` is
  Opper's model key (303, used by R9's join and R20's overrides), `model_id` is the upstream
  model identifier (578, not used for overrides or collapse). Route identity
  is never deduplicated: the authoritative region field
  is `region`, prices differ by region (e.g. 5.0 vs 5.5 input), and
  `gcp/claude-opus-4-7-eu` coexists with `anthropic/claude-opus-4-7`.

### Metadata

- **R8.** Start from the Opper entry: `id`, `name`, `context_window`,
  `max_output_tokens`, `input_modalities`, `capabilities`,
  `params.reasoning`, `pricing`, `region`. `input` is
  `input_modalities ∩ {text, image}` (pi cannot express file/pdf/video/audio);
  a `context_window <= 0` or a nonpositive `max_output_tokens` is treated as
  missing and falls through to R9/R11.
- **R9.** models.dev fills only fields Opper leaves empty: `contextWindow` and
  `maxTokens`, never `cost`, `input`, `reasoning` or `name` (pricing stays
  Opper's or the override map's). The join key is the
  API `model` key (Opper's route-prefixed `id` never matches), and the stored
  contributions are keyed the same way, so a route added since the last
  models.dev fetch still joins its model's fallback after a 304. The endpoint is
  `https://models.dev/api.json`, sent with `If-None-Match` when a validator is
  stored: 200 replaces the contributions, 304 reuses them, and a 304 without
  stored contributions retries without the header. models.dev failure never
  fails an Opper refresh (optional source). It is always
  needed: 129 routes lack `max_output_tokens` every run, so the document is
  fetched every refresh but revalidated by ETag (304, 0 bytes) stored in the
  persisted entry (R17). Its realistic contribution is `maxTokens` for up to 43
  of those 129 routes; the rest take R11's default. The emitted `maxTokens` is
  clamped to `contextWindow` (R11).
- **R10.** A per-model override map in the extension config wins over both
  sources.
- **R11.** An entry with no metadata still appears with pinned defaults
  (`name` = the route id, `input: ["text"]`, `contextWindow: 128000`,
  `maxTokens: 16384`, `reasoning: false`, zero cost) unless R12 excludes it
  for cost, and its name carries the unknown-cost marker (R12). Whatever the
  source (Opper, models.dev, an override or the default), `maxTokens` is
  clamped to `contextWindow`: pi divides by the window, and 4 live routes
  publish an output budget above it.
- **R12.** A price is known when input and output are finite and nonnegative
  (zero is a valid free price); overrides apply before this decision.
  Unknown-cost models are
  excluded by default; when `includeUnknownCost` includes them their `name` gets the
  exact suffix `" [unknown cost]"`, so the picker (`/model`, `/scoped-models`)
  shows them as unpriced; pi's footer renders
  the model id and hides zero cost, and `--list-models` prints the id, so the
  marker cannot be the safeguard there. Unknown cost is decided from Opper's
  pricing and the override map, never from R11's zero placeholder (which is
  not a free price).

### Reasoning and compatibility

- **R13.** Reasoning metadata is client-facing through pi's `openai` thinking
  format for every reasoning route: `compat.thinkingFormat: "openai"`,
  `compat.supportsReasoningEffort: true`, and, when
  `params.reasoning.supported` is present and non-empty, `thinkingLevelMap`
  built from it (Opper's `none` maps to pi's `off`; a supported level maps to
  itself, an unsupported one to `null`). When `supported` is absent or empty
  (161 routes that still reason), leave `thinkingLevelMap` unset: pi then
  offers `off..high`, and `off` sends no `reasoning_effort` (not the level
  name). The 15 routes that publish a list without the reasoning capability
  resolve by the same precedence (the list wins). Precedence:
  `params.reasoning.supported` when present and non-empty, else `capabilities`
  containing `reasoning` (unset map), else `reasoning: false`. Opper's
  `params.reasoning.wire` describes how Opper reaches the upstream provider;
  live probes show the compat endpoint accepts `reasoning_effort` and ignores
  `enable_thinking`, `enable_thinking_body` and `chat_template_kwargs`
  (`meta.routing.ignored_params`), so the wire value must not drive pi's
  format. 212 of 623 reasoning routes have no `wire` and still reason.
- **R14.** Compat fields set from the catalog: `params.reasoning.history ==
  "reasoning_content"` (32 routes) sets
  `requiresReasoningContentOnAssistantMessages`. Pin `maxTokensField:
  "max_tokens"` (deliberate: pi defaults to `max_completion_tokens`, both are
  accepted live), `supportsStore: true`, `supportsUsageInStreaming: true`
  (pi's unknown-host defaults) and let the live test (R25) fail if a request
  proves one wrong.

### Pricing

- **R15.** Map `pricing.input/output/cached_input/cache_creation` to
  `cost.{input,output,cacheRead,cacheWrite}` (`cache_creation` maps to
  `cacheWrite`); `cache_creation_1h` is ignored (openai-completions never sets
  `cacheWrite1h`, so 1h writes would price at the 5m rate - an approximation
  anyway: 1h/input is 2x on only 95 of 160 routes;
  `cache_creation_12h` and `audio_*` are ignored deliberately).
  `pricing.image_output` is not mapped to `cost.imageOutput`:
  openai-completions never reports image output tokens, so pi would charge
  all output at the image rate; image-output accounting is unsupported
  (regression test with mixed text/image pricing). `thresholds` maps to `cost.tiers[].inputTokensAbove`: the arrays are
  `thresholds.length + 1` long (verified on all 24 tiered routes), `input[0]`
  is the base rate and `input[i+1]` applies above `tiers[i]`; output and cache
  arrays map per tier the same way (pi applies the whole tier rate set); any
  other length is invalid pricing and drops that route. A missing, negative or
  non-finite input or output price is not invalid pricing: it is R12's unknown
  cost (excluded by default, includable). Never use the sibling numeric `cost`
  field: it is a blended
  index, not $/Mtok. Surcharge fields (`input_surcharge_*`,
  `web_search_price_*`, `google_search_price_*`) are ignored - this undercounts
  long prompts on the 139 routes that carry surcharges. Verify with one
  live request above a threshold that Opper charges the higher rate for the
  whole request, as pi's calculator assumes.

### Caching and refresh contract

- **R16.** `refreshModels` runs in two phases per refresh; the extension must
  be correct in both:
  - Phase 1 (`allowNetwork: false`): return `[...(stored?.models ?? [])]` (a
    mutable copy) unchanged. No
    network, no key-file read, no writes.
  - Phase 2 (`allowNetwork: true`): if `!force` and the stored snapshot is
    younger than the TTL (default 24 h; a missing `checkedAt` is stale),
    return it. Otherwise fetch, return the fetched list, and publish it
    (unless phase 2 runs before bind: R22 returns the snapshot without
    publishing): the return value is what replaces the live list, while
    publishing alone only updates the store. On failure or
    abort return `[...(stored?.models ?? [])]`.
- **R17.** Persist with generation-checked `context.publish({ persist: {
  models, checkedAt, modelsDevEtag, modelsDevContributions } })`. `models` are
  complete runtime models: every entry carries `api: "openai-completions"`,
  `provider: "opper"` and the provider `baseUrl`, because
  `ModelsStoreEntry.models` is `AnyModel[]` and the legacy definitions
  `refreshModels` returns are not (pi adds those fields only when it applies a
  registration). `modelsDevEtag` is a custom field, not `etag`: `etag` is
  documented as the provider's own remote-catalog validator and the Opper GET
  has none (always a full fetch). The per-model models.dev contributions live
  in `modelsDevContributions`; the store is plain JSON and
  `withKnownModelTypes` spreads the entry, so both round-trip and a 304 still
  has data to re-merge.
  Opper's catalog version header has no store field and no consumer, so it
  is not persisted; the Opper GET is always a full fetch (no ETag), bounded
  only by R4's deadline. On a failed network attempt (not an abort), publish
  `{ ...stored, checkedAt }` when a stored entry exists, so a broken endpoint
  with cached models is not retried on every session start. With no stored
  entry, publish nothing: caching an empty catalog for the TTL would hide a
  transient first-run failure for 24 h, while an empty store retries next
  start.
- **R18.** Cache contents never include the key or request headers; models.dev
  requests never carry the Authorization header.

### Trigger and commands

- **R19.** `/opper-refresh` calls
  `ctx.modelRegistry.refresh({ providers: ["opper"], allowNetwork: true, force: true, signal })`
  and reports the result: the aborted flag and every provider error. Build one
  shared signal: `AbortSignal.any([ctx.signal ?? new AbortController().signal,
  AbortSignal.timeout(16_000)])`. During a command there is usually no active
  turn, so `ctx.signal` is typically undefined: the refresh is then bounded by
  the 16 s command timeout, not by Esc. The refresh's own 12 s deadline (R4)
  expires first, so a hung GET is recorded as a failure, not an abort. Because R16 returns cached models on
  failure, pi's `result.errors` misses fetch failures: record the last fetch
  failure or abort in extension state (in-memory: the command runs in the
  same process, and a successful refresh clears it) and report it too. `pi update --models` cannot refresh this provider
  (it never loads extensions) and `--list-models` is cache-only; the PRD and
  README must say so.

### Overrides and composition

- **R20.** `models.json` `models` entries for `opper` are replaced by the
  extension's list. Per-model corrections belong in
  `providers.opper.modelOverrides`, which pi applies last, by exact id.
  Overrides in extension config may match a route id exactly or the API's
  `model` key (then they apply to every route of that model). `model_id` is a
  different, finer key (578 values vs 303 `model` values; 760 routes differ)
  and is not used for overrides.
- **R21.** Migration is a documented manual step (a `tools/` script at most),
  never the extension rewriting `models.json` at runtime. The 2026-12-10 block
  has 66 Opper entries: 15 route ids (all still live) and 51 bare names (all
  live as the API's `model` key; Opper resolves a name to one of several
  endpoints, whose prices differ, so a bare name is an alias, not a route).
  `pooled: true` marks 723 routes and is not an alias marker. Four of the 15
  route ids (the Gemmas and both Lagunas) have no pricing and would be dropped
  by R12's default: keep them as unpriced (`includeUnknownCost`) or drop them
  deliberately. Before
  deleting the block, check `settings.defaultModel`/`enabledModels` for bare
  names. Opper's CLI `launch pi` leaves `models.json` unchanged, so the
  migration is a one-time manual edit that stays valid.

### Configuration

- **R22.** Settings live under the top-level key `piProviderOpper` in pi's
  `settings.json`,
  read via `pi.getSettings()` (the schema allows unknown top-level keys), with
  defaults so zero configuration works:
  `{ ttlMs?: number /* 24 h */, include?: string[], exclude?: string[],
  includeTierRoutes?: boolean /* false */, includeUnknownCost?: boolean
  /* false */, overrides?: Record<string, Partial<OpperModelOverride>> }`.
  `OpperModelOverride` is `Pick<Model<"openai-completions">, "name" | "input" |
  "reasoning" | "thinkingLevelMap" | "contextWindow" | "maxTokens" | "cost" |
  "compat">`. Glob syntax: `*` matches any run of characters, `?` one
  character, case-sensitive full match. `include`/`exclude` match the route
  id: a route is kept when it matches `include` (if given) and no `exclude`,
  applied after the type/tier filters and before the cost decision. Overrides
  match a route id first, then the API `model` key. `contextWindow` and
  `maxTokens` must be positive integers and `thinkingLevelMap`/`cost`/`compat`
  values must be well formed (`string | null` levels, finite nonnegative rates
  with integer tier thresholds, pi-ai's compat fields with valid values); a
  malformed value is dropped rather than passed to the runtime model, where
  pi's validator would drop the whole route.
  `Settings` does not declare extension keys, so read it
  as `(settings as { piProviderOpper?: OpperSettings }).piProviderOpper`.
  Example:
  ```json
  { "piProviderOpper": { "ttlMs": 3600000, "exclude": ["anthropic/*-eu"],
    "includeUnknownCost": true,
    "overrides": { "anthropic/claude-opus-4-7": { "maxTokens": 64000 } } } }
  ```
  Settings are applied at refresh time only: phase 1 returns the stored
  snapshot unchanged (it already contains the previous filters and
  overrides), and a settings change takes effect on the next stale or forced
  refresh - run `/opper-refresh` after changing them. If phase 2 runs before
  extensions bind (RPC starts its refresh early), `pi.getSettings()` is not
  available yet: return the snapshot without publishing (pinned defaults
  could overwrite a customized snapshot) and let the `session_start`-bound
  refresh fetch.

### Quality

- **R23.** Failure bookkeeping: capture the session context at `session_start`,
  then notify from the refresh-failure path via `ctx.ui.notify`, deduped per
  process and failure class (in fullscreen TUI plain stdout would be
  invisible or corrupt the display). A post-bind mid-session failure is
  notified through the captured ctx; a pre-bind one (RPC) falls back to
  `console.warn`. Per-request timeout:
  `AbortSignal.any([signal, AbortSignal.timeout(12_000)])` for catalog GETs.
  Phase 1 records a missing or empty stored catalog; `session_start` emits the
  "no Opper catalog yet" notice if the record already exists, and the startup
  refresh emits it on completion (it can finish after `session_start`), through
  the same channel. A route the build rejects as malformed is reported once per
  process through the same channel (the first five ids), so it neither vanishes
  silently nor repeats on every refresh.
  No in-flight guard: pi already supersedes a provider refresh with an abort
  and a generation check, and an extension guard would make
  `/opper-refresh` (`force: true`) silently a no-op.
- **R24.** Tests cover pagination, merge precedence, filtering, TTL, `force`,
  the cache-only phase (no fetch, no key read), failure updating `checkedAt`
  (with a stored entry, R17),
  tier pricing and `thinkingLevelMap` derivation, with fixtures and no live
  network. The regression fixture is generated on demand in route-id space by
  `tools/make-fixture.ts` and is not committed (the fixture is ~2.7 MB); the
  test skips with a message when it is absent. The 2026-12-10 `models.json`
  block is not a usable fixture (bare aliases with endpoint-dependent prices,
  no thinking levels). Cost is compared with a tolerance.
- **R25.** One opt-in end-to-end Opper integration test (not a test of
  extension logic), run with a temporary HOME/agent directory and a temporary
  0600 key file, cleaned up afterwards: a tool call, an abort, and a context overflow, plus the
  R14 compat assertions and the R15 tier check. The tier check verifies pi's
  calculator applies the mapped tier rate; Opper's own billing is not
  observable from the API, so the whole-request charge assumption stays
  live-unverified. Harness: a subprocess running `pi -e ./src/extension.ts`
  (lands with src).

## Precedence

Layers, lowest first:

```text
Opper API
models.dev (fills empty fields only)
extension override map (per-model corrections)
models.json modelOverrides (applied last by pi)
```

R10's override map must beat Opper's own values, otherwise it cannot correct a
wrong price; `models.json` still wins over the extension because pi applies it
last.

## Success criteria

- After one interactive session or `/opper-refresh`, `pi --list-models` lists
  Opper models; a cold cache plus `--list-models` lists none, by design.
- A newly added Opper route appears after a forced refresh, without code
  changes.
- Starting offline with no cache starts pi with an explicit "no Opper catalog
  yet" notice (delivered via R23's channel), not a fetch failure.
- `grep -r` of the repository and the cache for the key finds nothing.
- Cost, context, modalities and thinking levels match the generated fixture
  (R24) for every model present in both (cost within tolerance).
- Two concurrent refreshes do not duplicate or corrupt the snapshot; pi's own
  supersede already guarantees it.

## Publishing

`pi-provider-kit` is published first, compiled to JS and `.d.ts` (Node cannot
type-strip a package inside `node_modules`); only then is the `file:`
dependency replaced with a version range. `make publish` refuses
`file:`/`link:`/`workspace:` specs until then.

## Phases

1. Provider + discovery + merge + persistence + `/opper-refresh`.
2. Reasoning/compat mapping and pricing tiers.
3. (Deferred, display-only) picker grouping: route-qualified names and a
   deterministic sort. Any grouping is a picker layer that keeps every
   physical route - the provider catalog is never collapsed (R7).

## Open questions

- Collapse the picker to one route per model/region by default, or list every
  fetched route (855 by default)? Any grouping is display-only and never
  changes the provider catalog.
- Keep only the latest snapshot or a short history? Start with the latest.
