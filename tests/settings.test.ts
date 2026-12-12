import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_TTL_MS, parseOpperSettings } from "../src/settings.ts";

test("zero configuration resolves to the documented defaults", () => {
  assert.deepEqual(parseOpperSettings(undefined), {
    ttlMs: DEFAULT_TTL_MS,
    include: [],
    exclude: [],
    includeTierRoutes: false,
    includeUnknownCost: false,
    overrides: {},
  });
  assert.deepEqual(parseOpperSettings({}), parseOpperSettings(undefined));
  assert.equal(DEFAULT_TTL_MS, 24 * 60 * 60 * 1000);
});

test("malformed values fall back instead of breaking the refresh", () => {
  const resolved = parseOpperSettings({
    ttlMs: -5,
    include: "anthropic/*",
    exclude: [1, "*-eu", null],
    includeTierRoutes: "yes",
    includeUnknownCost: 1,
    overrides: "nope",
  });
  assert.equal(resolved.ttlMs, DEFAULT_TTL_MS);
  assert.deepEqual(resolved.include, []);
  assert.deepEqual(resolved.exclude, ["*-eu"]);
  assert.equal(resolved.includeTierRoutes, false);
  assert.equal(resolved.includeUnknownCost, false);
  assert.deepEqual(resolved.overrides, {});

  assert.equal(parseOpperSettings({ ttlMs: 0 }).ttlMs, 0);
  assert.equal(parseOpperSettings({ ttlMs: 3_600_000 }).ttlMs, 3_600_000);
  assert.equal(parseOpperSettings({ ttlMs: Number.NaN }).ttlMs, DEFAULT_TTL_MS);
});

test("booleans are opt-in only when literally true", () => {
  assert.equal(parseOpperSettings({ includeTierRoutes: true }).includeTierRoutes, true);
  assert.equal(parseOpperSettings({ includeUnknownCost: true }).includeUnknownCost, true);
  assert.equal(parseOpperSettings({ includeTierRoutes: false }).includeTierRoutes, false);
});

test("overrides keep known fields and reject malformed entries", () => {
  const { overrides } = parseOpperSettings({
    overrides: {
      "anthropic/claude-opus-4-7": {
        name: "Claude Opus",
        input: ["text", "image", "pdf"],
        reasoning: true,
        thinkingLevelMap: { off: "none", high: "high" },
        contextWindow: 200_000,
        maxTokens: 0,
        cost: { input: 5, output: 25 },
        compat: { maxTokensField: "max_tokens" },
      },
      "bad/entry": "not an object",
      "bad/context": { contextWindow: -1, maxTokens: "lots" },
    },
  });
  assert.deepEqual(Object.keys(overrides).sort(), ["anthropic/claude-opus-4-7", "bad/context"]);
  assert.deepEqual(overrides["anthropic/claude-opus-4-7"], {
    name: "Claude Opus",
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: { off: "none", high: "high" },
    contextWindow: 200_000,
    cost: { input: 5, output: 25 },
    compat: { maxTokensField: "max_tokens" },
  });
  assert.deepEqual(overrides["bad/context"], {});
});
