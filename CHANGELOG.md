# Changelog

All notable changes to this project are documented here.

## Unreleased

- `make check` refuses a pi in `node_modules` that is not the installed one, and `make link` replaces the copy that npm
  installed there.

## 0.1.3 - 2026-12-21

- Relicensed from MIT to MIT + NO CLAUDE (MITNC-1.0): MIT-style terms for
  everyone except Anthropic, PBC, its affiliates and personnel, and its crawlers,
  models and training/evaluation pipelines. Source-available, not OSI open source;
  the package metadata now reads `SEE LICENSE IN LICENSE`.

## 0.1.2 - 2026-12-13

- Added a release procedure (AGENTS.md), `make preflight`/`make sync-pi`, and a
  1.0.0 roadmap (DoS protection and hardening).
- Added `make e2e-paid` for the opt-in live test.
- Checked against pi 1.10.0.

## 0.1.1 - 2026-12-13

- README quick start: install, enable, configure and model selection.

## 0.1.0 - 2026-12-13

- First release, built on `pi-provider-kit`: the Opper provider with a persisted merged catalog, tier
  pricing, thinking metadata and `/opper-refresh`.
