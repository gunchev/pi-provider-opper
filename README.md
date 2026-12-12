# pi-provider-opper

A [pi](https://github.com/earendil-works/pi) extension that registers
[Opper](https://opper.ai) as a model provider and keeps its model catalog current.

> Status: skeleton. The product requirements live in [docs/PRD.md](docs/PRD.md);
> the reviews are in `docs/REVIEW-*.md`.

## Why

Opper exposes 1272 LLM routes over 577 upstream models behind one
OpenAI-compatible endpoint (859 standard routes, 853 by default after
unpriced models are excluded at the 2026-12-10 snapshot; batch and background
routes are always filtered, other tiers are opt-in), and its
catalog changes often. Listing models statically in
`~/.pi/agent/models.json` drifts the moment a route is added or retired. This
extension registers the provider with a `refreshModels` callback instead, so pi
discovers the catalog from Opper's own API - which already publishes pricing,
modalities, context and reasoning parameters - and only fills genuinely missing
fields from models.dev.

Opper also publishes `@opperai/pi-provider`. This one differs by persisting the
catalog for offline `-p`/`--list-models` use and keeping tier pricing and
thinking metadata. They share the provider id `opper`: install only one.

## Setup

1. Put the key in `~/.pi/agent/bin/opper.key` and `chmod 600` it. The extension
   registers the fixed command `!cat $HOME/.pi/agent/bin/opper.key`, so pi
   resolves the credential before any network refresh; the key never enters a
   config or cache file.
2. Install the extension (`pi install npm:pi-provider-opper`, or `pi -e
   ./src/extension.ts` while developing).
3. If `models.json` has static Opper entries, migrate them first (R21 in
   [docs/PRD.md](docs/PRD.md)): extension-owned `models` entries are discarded
   when the extension loads, so only `modelOverrides` survive.
4. Start pi and run `/opper-refresh` once. A cold cache plus
   `pi --list-models` shows no Opper models by design: `--list-models` is
   cache-only, and `pi update --models` never loads extensions.

## Layout

```text
docs/PRD.md                                      product requirements
docs/REVIEW-2026-12-11-deepseek-v4.1-flash.md     first review
src/extension.ts                                 entry point (stub)
tests/                                           test files
tools/                                           fixture generator (pending)
Makefile                                         development entry points (make help)
```

## Development

```sh
make setup      # npm install
make link       # point node_modules at the installed pi (run last)
make check      # typecheck + tests
make help       # everything else
```

The layout and Makefile follow the sibling repo `pi-provider-local` (local
checkout: `../pi-provider-local`), which shares the house style of
`pi-kv-compact` and `pi-resource-guard`.

## License

MIT - see [LICENSE](LICENSE).
