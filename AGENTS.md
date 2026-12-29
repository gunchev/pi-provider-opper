# AGENTS.md

Release procedure for `pi-provider-opper`. Run it before every `make publish`.

## 0. Environment and cross-repo sync

- Check for a new pi version (`pi --version`,
  `npm view @earendil-works/pi-coding-agent version`) and use the latest unless
  strictly instructed otherwise. Then run `make link`; `make check` refuses
  another pi in `node_modules`.
- Run `make preflight`: it checks the installed pi against the
  `<!-- tested-pi -->` spans in the docs, the kit version against both
  consumers' ranges, reserved ids and documentation links. `make sync-pi`
  rewrites the spans after a pi upgrade.
- Check the sibling repos for drift before testing - `pi-provider-kit` and
  `pi-provider-local` in `~/github/gunchev`: shared code and style, new kit
  helpers this extension should adopt, helpers duplicated here, and facts
  repeated across README/PRD files that changed elsewhere. Fix the drift here
  first.

## 1. Tests

- Run everything: `make check`. The opt-in live e2e (`OPPER_E2E=1 npm test`)
  spends real Opper credits - it is a paid suite, so do not run it unless
  explicitly asked.

## 2. Documentation

- Check the documentation thoroughly for needed updates and corrections:
  - README: setup, install/enable/configure/use steps, dependency specs,
    catalog counts (labeled as snapshots), version numbers.
  - `docs/PRD.md`: every requirement still matches the code; counts are
    labeled as snapshots; no requirement contradicts another.
  - This file and `make help`.
- Fix anything stale or wrong before review.

## 3. Subagent review

- Hand the changes to a reviewer subagent (Qwen 4 local, from ms-s1-max).
- Fix its findings and re-review.
- After three review/fix cycles with open problems, stop and ask the maintainer
  for instructions.

## 4. Release

- Commit everything, then `make V=X.Y.Z release` and `make publish`.
- Push the commits and tag once a remote exists.

## Publishing

Never publish to npm without the user's explicit approval. Publishes go through
npm's staged publishes: stage with `npm stage publish` (never `npm publish`), then the user
approves it at https://www.npmjs.com/settings/gunchev/staged-packages. Report
which packages and versions were staged and wait for that approval — never
approve a staged publish yourself. This holds even when the task says "release".

