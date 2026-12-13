import test from "node:test";
import assert from "node:assert/strict";

import { globMatch } from "pi-provider-kit";

import {
  buildModels,
  buildModelsDevContributions,
  classifyRouteTier,
  deriveReasoningMetadata,
  parsePricing,
  UNKNOWN_COST_SUFFIX,
  type ModelsDevContributions,
} from "../src/catalog.ts";
import type { OpperRuntimeModel } from "../src/settings.ts";
import { pricing, route, settings } from "./helpers.ts";

function build(
  items: Parameters<typeof buildModels>[0],
  raw: Record<string, unknown> = {},
  contributions?: ModelsDevContributions,
) {
  return buildModels(items, { settings: settings(raw), contributions });
}

function onlyModel(
  items: Parameters<typeof buildModels>[0],
  raw: Record<string, unknown> = {},
): OpperRuntimeModel {
  const { models, rejected } = build(items, raw);
  assert.equal(rejected.length, 0, `unexpected rejections: ${JSON.stringify(rejected)}`);
  assert.equal(models.length, 1);
  return models[0];
}

test("include/exclude use the kit's case-sensitive full-match glob", () => {
  assert.equal(globMatch("anthropic/*", "anthropic/claude-opus-4-7"), true);
  assert.equal(globMatch("anthropic/*", "Anthropic/claude-opus-4-7"), false);
  assert.equal(globMatch("*claude*", "anthropic/claude-opus-4-7"), true);
  assert.equal(globMatch("gcp/claude-????-4-7", "gcp/claude-opus-4-7"), true);
  assert.equal(globMatch("claude", "anthropic/claude"), false);
  assert.equal(globMatch("anthropic/*-eu", "anthropic/claude-opus-4-7"), false);
  // Regex metacharacters are literal, so a route id never needs escaping.
  assert.equal(globMatch("a+b", "a+b"), true);
  assert.equal(globMatch("a+b", "aab"), false);
});

test("only type=llm entries are included", () => {
  const { models, rejected } = build([
    route({ id: "a/llm" }),
    route({ id: "a/decision", type: "decision" }),
    route({ id: "a/missing", type: undefined }),
  ]);
  assert.deepEqual(models.map((model) => model.id), ["a/llm"]);
  assert.deepEqual(rejected, [
    { id: "a/decision", reason: "type" },
    { id: "a/missing", reason: "type" },
  ]);
});

test("service tiers come from service_tier, never the route id", () => {
  assert.equal(classifyRouteTier(null), "standard");
  assert.equal(classifyRouteTier(undefined), "standard");
  assert.equal(classifyRouteTier("default"), "standard");
  assert.equal(classifyRouteTier("flex"), "callable");
  assert.equal(classifyRouteTier("priority"), "callable");
  assert.equal(classifyRouteTier("ultrafast"), "callable");
  assert.equal(classifyRouteTier("economy"), "callable");
  assert.equal(classifyRouteTier("batch"), "batch");
  assert.equal(classifyRouteTier("background_2h"), "background");
  assert.equal(classifyRouteTier("background_8h"), "background");
  assert.equal(classifyRouteTier("something-new"), "unknown");
  // An id substring never promotes a standard route to a tier.
  const standard = onlyModel([route({ id: "anthropic/priority-model", service_tier: null })]);
  assert.equal(standard.id, "anthropic/priority-model");
});

test("callable tiers are opt-in and batch/background are never included", () => {
  const items = [
    route({ id: "a/standard" }),
    route({ id: "a/flex", service_tier: "flex" }),
    route({ id: "a/batch", service_tier: "batch" }),
    route({ id: "a/background", service_tier: "background_8h" }),
    route({ id: "a/unknown-tier", service_tier: "experimental" }),
  ];
  const byDefault = build(items);
  assert.deepEqual(byDefault.models.map((model) => model.id), ["a/standard"]);
  assert.deepEqual(
    byDefault.rejected.map((entry) => entry.reason),
    ["tier", "batch", "background", "unknown-tier"],
  );
  const withTiers = build(items, { includeTierRoutes: true });
  assert.deepEqual(withTiers.models.map((model) => model.id), ["a/standard", "a/flex"]);
  assert.deepEqual(
    withTiers.rejected.map((entry) => entry.reason),
    ["batch", "background", "unknown-tier"],
  );
});

test("include/exclude filter route ids after the tier filter", () => {
  const items = [
    route({ id: "anthropic/claude-opus-4-7" }),
    route({ id: "gcp/claude-opus-4-7-eu" }),
    route({ id: "anthropic/claude-haiku-4" }),
  ];
  assert.deepEqual(
    build(items, { include: ["anthropic/*"] }).models.map((model) => model.id),
    ["anthropic/claude-opus-4-7", "anthropic/claude-haiku-4"],
  );
  assert.deepEqual(
    build(items, { exclude: ["*-eu"] }).models.map((model) => model.id),
    ["anthropic/claude-opus-4-7", "anthropic/claude-haiku-4"],
  );
  assert.deepEqual(
    build(items, { include: ["anthropic/*"], exclude: ["*haiku*"] }).models.map((model) => model.id),
    ["anthropic/claude-opus-4-7"],
  );
  assert.deepEqual(build(items, { include: ["Anthropic/*"] }).models, []);
});

test("input is input_modalities intersected with pi's text and image", () => {
  const model = onlyModel([route({ input_modalities: ["text", "image", "pdf", "audio"] })]);
  assert.deepEqual(model.input, ["text", "image"]);
  const textOnly = onlyModel([route({ input_modalities: [] })]);
  assert.deepEqual(textOnly.input, ["text"]);
});

test("models.dev fills only missing context and output limits", () => {
  const contributions: ModelsDevContributions = {
    model: { contextWindow: 999_000, maxTokens: 777 },
  };
  const filled = build([route({ context_window: 0, max_output_tokens: null })], {}, contributions).models[0];
  assert.equal(filled.contextWindow, 999_000);
  assert.equal(filled.maxTokens, 777);

  const opperWins = build([route()], {}, contributions).models[0];
  assert.equal(opperWins.contextWindow, 128_000);
  assert.equal(opperWins.maxTokens, 4096);

  // models.dev never contributes cost, input, reasoning or the name.
  const other = build(
    [route({ context_window: 0, max_output_tokens: null })],
    {},
    { model: { contextWindow: 1000, maxTokens: 100 } },
  ).models[0];
  assert.deepEqual(other.input, ["text"]);
  assert.equal(other.reasoning, false);
  assert.equal(other.name, "Route Model");
  assert.deepEqual(other.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
});

test("pinned defaults replace absent metadata and the name falls back to the route id", () => {
  const model = onlyModel([
    route({
      id: "unknown/model",
      name: null,
      context_window: null,
      max_output_tokens: -1,
      input_modalities: null,
      capabilities: null,
    }),
  ]);
  assert.equal(model.name, "unknown/model");
  assert.equal(model.contextWindow, 128_000);
  assert.equal(model.maxTokens, 16_384);
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.reasoning, false);
  assert.deepEqual(model.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  assert.equal(model.api, "openai-completions");
  assert.equal(model.provider, "opper");
  assert.equal(model.baseUrl, "https://api.opper.ai/v3/compat");
});

test("pricing maps base rates, caches and tiers", () => {
  const model = onlyModel([
    route({
      pricing: pricing({
        input: [5, 10],
        output: [20, 40],
        cached_input: [0.5, 1],
        cache_creation: [6.25, 12.5],
        thresholds: [128_000],
      }),
    }),
  ]);
  assert.deepEqual(model.cost, {
    input: 5,
    output: 20,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    tiers: [{ inputTokensAbove: 128_000, input: 10, output: 40, cacheRead: 1, cacheWrite: 12.5 }],
  });
});

test("a tiered route without cache arrays keeps the route with zero cache rates", () => {
  const model = onlyModel([
    route({
      pricing: pricing({ input: [5, 10], output: [20, 40], thresholds: [128_000] }),
    }),
  ]);
  assert.deepEqual(model.cost, {
    input: 5,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 128_000, input: 10, output: 40, cacheRead: 0, cacheWrite: 0 }],
  });
});

test("cache_creation_1h, cache_creation_12h and image_output are not mapped", () => {
  const model = onlyModel([
    route({
      pricing: pricing({
        input: [1],
        output: [2],
        cached_input: [0.1],
        cache_creation: [1.25],
        cache_creation_1h: [2],
        cache_creation_12h: [3],
        image_output: [30],
      }),
    }),
  ]);
  assert.equal(model.cost.cacheWrite, 1.25);
  assert.equal(model.cost.imageOutput, undefined);
});

test("invalid tier array lengths drop the route", () => {
  for (const bad of [
    pricing({ input: [1, 2], output: [3, 4] }),
    pricing({ input: [1], output: [2], thresholds: [1000] }),
    pricing({ input: [1, 2], output: [3], thresholds: [1000] }),
    pricing({ input: [1, 2], output: [3, 4], thresholds: [1000], cached_input: [0.1] }),
  ]) {
    const { models, rejected } = build([route({ pricing: bad })]);
    assert.deepEqual(models, []);
    assert.deepEqual(rejected, [{ id: "route/model", reason: "invalid-pricing" }]);
  }
});

test("missing, negative or non-finite input/output is unknown cost, not invalid pricing", () => {
  assert.deepEqual(parsePricing(null), { kind: "unknown" });
  assert.deepEqual(parsePricing(pricing({ input: [] })), { kind: "unknown" });
  assert.deepEqual(parsePricing(pricing({ output: [-1] })), { kind: "unknown" });
  assert.deepEqual(parsePricing(pricing({ input: [Number.NaN] })), { kind: "unknown" });
});

test("unknown-cost routes are excluded by default and marked when included", () => {
  const unpriced = route({ pricing: null, name: "Gemma" });
  const excluded = build([unpriced]);
  assert.deepEqual(excluded.models, []);
  assert.deepEqual(excluded.rejected, [{ id: "route/model", reason: "unknown-cost" }]);

  const included = build([unpriced], { includeUnknownCost: true }).models[0];
  assert.equal(included.name, `Gemma${UNKNOWN_COST_SUFFIX}`);
  assert.deepEqual(included.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("zero is a known price and is never marked", () => {
  const model = onlyModel([route({ pricing: pricing({ input: [0], output: [0] }) })]);
  assert.equal(model.name, "Route Model");
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("overrides win by route id first, then by the API model key", () => {
  const items = [
    route({ id: "anthropic/claude-opus-4-7", model: "claude-opus-4-7" }),
    route({ id: "gcp/claude-opus-4-7-eu", model: "claude-opus-4-7" }),
  ];
  const byModel = build(items, {
    overrides: { "claude-opus-4-7": { maxTokens: 64_000, name: "Claude" } },
  }).models;
  assert.deepEqual(byModel.map((model) => model.maxTokens), [64_000, 64_000]);
  assert.deepEqual(byModel.map((model) => model.name), ["Claude", "Claude"]);

  const mixed = build(items, {
    overrides: {
      "claude-opus-4-7": { maxTokens: 64_000 },
      "gcp/claude-opus-4-7-eu": { maxTokens: 32_000 },
    },
  }).models;
  assert.deepEqual(mixed.map((model) => model.maxTokens), [64_000, 32_000]);
});

test("overrides beat Opper for every exposed field and can make cost known", () => {
  const model = onlyModel(
    [
      route({
        id: "x/unpriced",
        pricing: null,
        context_window: 10_000,
        max_output_tokens: 1000,
        input_modalities: ["text"],
        capabilities: ["text"],
      }),
    ],
    {
      includeUnknownCost: false,
      overrides: {
        "x/unpriced": {
          name: "Corrected",
          input: ["text", "image"],
          reasoning: true,
          thinkingLevelMap: { off: null, low: "low" },
          contextWindow: 200_000,
          maxTokens: 32_000,
          cost: { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 0 },
          compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
        },
      },
    },
  );
  assert.equal(model.name, "Corrected");
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, { off: null, low: "low" });
  assert.equal(model.contextWindow, 200_000);
  assert.equal(model.maxTokens, 32_000);
  assert.deepEqual(model.cost, { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 0 });
  assert.equal(model.compat?.thinkingFormat, "openai");
});

test("overrides never make an unpriced route known with only cache rates", () => {
  const { models } = build(
    [route({ pricing: null })],
    { overrides: { "route/model": { cost: { cacheRead: 1 } } } },
  );
  assert.deepEqual(models, []);
});

test("thinkingLevelMap maps none to off and unsupported levels to null", () => {
  const metadata = deriveReasoningMetadata(
    route({
      params: { reasoning: { supported: ["none", "low", "high", "max"], wire: "reasoning_effort" } },
      capabilities: ["text", "reasoning"],
    }),
  );
  assert.equal(metadata.reasoning, true);
  assert.deepEqual(metadata.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  });
});

test("a supported list without the reasoning capability still reasons (the list wins)", () => {
  const model = onlyModel([
    route({
      capabilities: ["text", "tools"],
      params: { reasoning: { supported: ["none", "medium"] } },
    }),
  ]);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: null,
    medium: "medium",
    high: null,
    xhigh: null,
    max: null,
  });
});

test("an absent or empty list leaves thinkingLevelMap unset", () => {
  for (const supported of [undefined, [] as string[]]) {
    const model = onlyModel([
      route({ capabilities: ["text", "reasoning"], params: { reasoning: { supported } } }),
    ]);
    assert.equal(model.reasoning, true);
    assert.equal(model.thinkingLevelMap, undefined);
    assert.equal(model.compat?.thinkingFormat, "openai");
    assert.equal(model.compat?.supportsReasoningEffort, true);
  }
});

test("no list and no reasoning capability means reasoning false and no thinking format", () => {
  const model = onlyModel([route({ capabilities: ["text"] })]);
  assert.equal(model.reasoning, false);
  assert.equal(model.thinkingLevelMap, undefined);
  assert.equal(model.compat?.thinkingFormat, undefined);
  assert.equal(model.compat?.supportsReasoningEffort, undefined);
});

test("compat pins max_tokens, store and usage-in-streaming on every route", () => {
  const model = onlyModel([route()]);
  assert.equal(model.compat?.maxTokensField, "max_tokens");
  assert.equal(model.compat?.supportsStore, true);
  assert.equal(model.compat?.supportsUsageInStreaming, true);
});

test("reasoning_content history sets requiresReasoningContentOnAssistantMessages", () => {
  const replay = onlyModel([
    route({
      capabilities: ["text", "reasoning"],
      params: { reasoning: { supported: ["none", "high"], history: "reasoning_content" } },
    }),
  ]);
  assert.equal(replay.compat?.requiresReasoningContentOnAssistantMessages, true);
  const other = onlyModel([route({ params: { reasoning: { supported: ["none", "high"] } } })]);
  assert.notEqual(other.compat?.requiresReasoningContentOnAssistantMessages, true);
});

test("routes are never deduplicated by model or model_id", () => {
  const { models } = build([
    route({ id: "anthropic/claude-opus-4-7", model: "claude-opus-4-7", model_id: "claude-opus-4-7", region: "US" }),
    route({ id: "gcp/claude-opus-4-7-eu", model: "claude-opus-4-7", model_id: "claude-opus-4-7", region: "EU" }),
  ]);
  assert.deepEqual(models.map((model) => model.id), ["anthropic/claude-opus-4-7", "gcp/claude-opus-4-7-eu"]);
});

test("models.dev contributions are stored by the API model key", () => {
  const contributions = buildModelsDevContributions({
    opper: {
      models: {
        "claude-opus-4-7": { limit: { context: 200_000, output: 64_000 } },
        // Stored too, but a route-shaped key is never a join key.
        "anthropic/claude-opus-4-7": { limit: { context: 1, output: 1 } },
        "no-limits": { name: "No limits" },
      },
    },
  });
  assert.deepEqual(contributions, {
    "claude-opus-4-7": { contextWindow: 200_000, maxTokens: 64_000 },
    "anthropic/claude-opus-4-7": { contextWindow: 1, maxTokens: 1 },
  });
});

test("a route the last models.dev fetch never saw still joins its model's contribution", () => {
  const { models } = build(
    [route({ id: "new/route", model: "claude-opus-4-7", context_window: null, max_output_tokens: null })],
    {},
    { "claude-opus-4-7": { contextWindow: 200_000, maxTokens: 64_000 } },
  );
  assert.equal(models[0].contextWindow, 200_000);
  assert.equal(models[0].maxTokens, 64_000);
});

test("maxTokens never exceeds the context window", () => {
  const clamped = onlyModel([route({ context_window: 128_000, max_output_tokens: 1_048_576 })]);
  assert.equal(clamped.contextWindow, 128_000);
  assert.equal(clamped.maxTokens, 128_000);
  const override = onlyModel([route({ context_window: 8_000, max_output_tokens: null })], {
    overrides: { "route/model": { maxTokens: 16_000 } },
  });
  assert.equal(override.maxTokens, 8_000);
  const contribution = build(
    [route({ context_window: 8_000, max_output_tokens: null })],
    {},
    { model: { maxTokens: 16_000 } },
  ).models[0];
  assert.equal(contribution.maxTokens, 8_000);
});
