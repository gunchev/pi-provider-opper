# pi-provider-opper

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

A [pi](https://github.com/earendil-works/pi) extension that registers
[Opper](https://opper.ai) as a model provider and keeps its model catalog current.

The product requirements live in [docs/PRD.md](docs/PRD.md); the five-way
implementation review is in `docs/REVIEW-*.md`.

## Why

Opper exposes a catalog that changes often: a snapshot on 2026-12-11 held
1278 LLM routes over 578 upstream models behind one OpenAI-compatible endpoint
(861 standard routes, 855 by default after unpriced models are excluded; batch
and background routes are always filtered, other tiers are opt-in). Listing
models statically in `~/.pi/agent/models.json` drifts the moment a route is
added or retired. This extension registers the provider with a `refreshModels`
callback instead, so pi discovers the catalog from Opper's own API - which
already publishes pricing, modalities, context and reasoning parameters - and
only fills genuinely missing fields from models.dev (54 models there reach 469
of the 1278 routes, and 43 of the 129 routes without `max_output_tokens` get
their budget from it).

Opper also publishes `@opperai/pi-provider`. This one differs by persisting the
catalog for offline `-p`/`--list-models` use and keeping tier pricing and
thinking metadata. They share the provider id `opper`: install only one.

## Setup

1. Put the key in `~/.pi/agent/bin/opper.key` and `chmod 600` it. The extension
   registers the fixed command `!cat $HOME/.pi/agent/bin/opper.key`, so pi
   resolves the credential before any network refresh; the key never enters a
   config or cache file. The extension only stats the file to warn about a wrong
   mode or a missing key.
2. Install the extension (`pi install npm:pi-provider-opper`, or `pi -e
   ./src/extension.ts` while developing). It loads automatically once
   installed; `pi config` enables or disables it, and `/reload` applies a
   change.
3. If `models.json` has static Opper entries, migrate them first (R21 in
   [docs/PRD.md](docs/PRD.md)): extension-owned `models` entries are discarded
   when the extension loads, so only `modelOverrides` survive. Before deleting
   the block, check `settings.defaultModel` and `enabledModels` for bare names.
4. Start pi and run `/opper-refresh` once. A cold cache plus
   `pi --list-models` shows no Opper models by design: `--list-models` is
   cache-only, and `pi update --models` never loads extensions. The cache lives
   in pi's models store and includes the models.dev validator and the
   per-model contributions, so a warm start never touches the network. Pick a
   route with `/model` (listed as `opper/<route>`).

## Configuration

Optional settings live under the top-level `piProviderOpper` key in pi's
`settings.json`; zero configuration works. They are read at refresh time, so
run `/opper-refresh` after changing them.

```json
{
  "piProviderOpper": {
    "ttlMs": 3600000,
    "exclude": ["anthropic/*-eu"],
    "includeUnknownCost": true,
    "overrides": { "anthropic/claude-opus-4-7": { "maxTokens": 64000 } }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `ttlMs` | 24 h | How long a persisted snapshot counts as fresh. |
| `include` | all | Glob list; a route must match one entry. |
| `exclude` | none | Glob list; a matching route is dropped. |
| `includeTierRoutes` | `false` | Also list `flex`/`priority`/`ultrafast`/`economy` routes. |
| `includeUnknownCost` | `false` | Keep unpriced routes, marked ` [unknown cost]`. |
| `overrides` | none | Per-model corrections by route id or Opper `model` key. |

Globs are case-sensitive full matches: `*` matches any run of characters, `?`
exactly one. `models.json` `modelOverrides` for `opper` are applied by pi after
the extension, so they still win.

## Layout

```text
docs/PRD.md                                      product requirements
docs/REVIEW-2026-12-11-deepseek-v4.1-flash.md     independent review
src/extension.ts                                 provider registration, command, notices
src/refresh.ts                                   two-phase refresh contract and persistence
src/catalog.ts                                   pure route-to-model mapping and filtering
src/api.ts                                       the Opper and models.dev catalog GETs
src/settings.ts                                  piProviderOpper parsing and override types
tests/                                           unit, contract and opt-in live tests
tools/make-fixture.ts                            regenerates the regression fixture
tools/check-publish-deps.mjs                      refuses a local dependency at publish time
Makefile                                         development entry points (make help)
```

The generic provider-lifecycle code is not implemented here: glob matching,
deadline/abort classification, one-shot JSON fetching with classified errors,
credential narrowing, complete-model assembly and the stored-catalog
bookkeeping come from [pi-provider-kit](https://github.com/gunchev/pi-provider-kit),
published on npm and declared here as `^0.1.1`.

## Publishing

`make publish` runs the tests and packs the tarball; `guard-publish` refuses any
`file:`/`link:`/`workspace:` dependency (npm would publish it verbatim).
`pi-provider-kit` is already published, so bump this package with
`make V=X.Y.Z release` and publish with `make publish`.

Tested on pi <!-- tested-pi -->1.12.0<!-- /tested-pi --> (Node 22.19+).

## Development

```sh
make setup      # npm install (the published pi-provider-kit)
make link       # replace the pi in node_modules by links to the installed one (run last)
make check      # pi version in node_modules + typecheck + tests
make help       # everything else
```

The regression fixture is not committed (the fixture is ~2.7 MB). Generate it
with `node tools/make-fixture.ts` (needs the key or `OPPER_API_KEY`); the
fixture test skips with a message while it is absent. The one opt-in live test
spends real credits: `OPPER_E2E=1 npm test` drives `pi -e ./src/extension.ts`
against the live API for a tool call, an abort, a context overflow and a tiered
request.

## Roadmap

- **1.0.0 - DoS protection and hardening.** Cap the maximum response size
  accepted from the Opper and models.dev catalogs, validate every catalog field
  (prices, tier arrays, context, thinking levels) against its range and length,
  and reject oversized or adversarial payloads.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) — MIT-style terms for everyone except Anthropic, PBC (and
its affiliates, personnel acting for it, and its crawlers, models and training/evaluation
pipelines). Source-available, not OSI open source; the license text is the [LICENSE](LICENSE)
file.
