/**
 * Independent spot checks (R24): three real routes from the live catalog with
 * expectations derived by hand from the PRD, not from the implementation.
 * The generated fixture freezes regressions; these literals check correctness.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { buildModels } from "../src/catalog.ts";
import type { OpperModelListItem } from "../src/api.ts";
import { chatModel, settings } from "./helpers.ts";

function mapOne(entry: OpperModelListItem, raw: Record<string, unknown> = {}) {
  const { models } = buildModels([entry], { settings: settings(raw) });
  return chatModel(models, 0);
}

function compatOf(model: ReturnType<typeof chatModel>): Record<string, unknown> {
  return (model.compat ?? {}) as Record<string, unknown>;
}

test("spot check: a free reasoning route maps zero cost and the full thinking map", () => {
  const model = mapOne({
    id: "alephalpha/bienenelfe-1.1",
    name: "Bienenelfe 1.1",
    model: "bienenelfe-1.1",
    type: "llm",
    service_tier: null,
    context_window: 262144,
    max_output_tokens: 131072,
    input_modalities: ["text"],
    capabilities: ["text", "tools", "reasoning", "thinking"],
    params: { reasoning: { supported: ["none", "low", "medium", "high"] } },
    pricing: { billing_unit: "per_mtok", input: [0], output: [0] },
  } as OpperModelListItem);
  assert.equal(model.id, "alephalpha/bienenelfe-1.1");
  assert.equal(model.name, "Bienenelfe 1.1");
  assert.deepEqual(model.input, ["text"]);
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(model.contextWindow, 262144);
  assert.equal(model.maxTokens, 131072);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  });
  assert.equal(compatOf(model).thinkingFormat, "openai");
  assert.equal(compatOf(model).supportsReasoningEffort, true);
  assert.equal(compatOf(model).maxTokensField, "max_tokens");
});

test("spot check: a tiered route maps thresholds to tiers with zero cache rates", () => {
  const model = mapOne({
    id: "alibaba:eu/qwen3-vl-plus",
    name: "Qwen3-VL-Plus",
    model: "qwen3-vl-plus",
    type: "llm",
    service_tier: null,
    context_window: 262144,
    max_output_tokens: 32768,
    input_modalities: ["text", "image", "video"],
    capabilities: ["text", "tools", "reasoning", "vision"],
    params: {},
    pricing: { billing_unit: "per_mtok", thresholds: [128000], input: [0.2, 0.6], output: [1.6, 4.8] },
  } as OpperModelListItem);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(model.cost, {
    input: 0.2,
    output: 1.6,
    cacheRead: 0,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 128000, input: 0.6, output: 4.8, cacheRead: 0, cacheWrite: 0 }],
  });
  assert.equal(model.reasoning, true);
  assert.equal(model.thinkingLevelMap, undefined);
});

test("spot check: an unpriced route is dropped by default and marked when included", () => {
  const entry = {
    id: "gemini/gemma-4-26b-moe",
    name: "Gemma 4 26B A4B IT",
    model: "gemma-4-26b-a4b-it",
    type: "llm",
    service_tier: null,
    context_window: 256000,
    max_output_tokens: 8192,
    input_modalities: ["text", "image", "video"],
    capabilities: ["text", "tools", "vision", "reasoning"],
    params: { reasoning: { supported: ["low", "medium", "high"] } },
    pricing: null,
  } as OpperModelListItem;
  assert.deepEqual(buildModels([entry], { settings: settings() }).models, []);
  const model = mapOne(entry, { includeUnknownCost: true });
  assert.equal(model.name, "Gemma 4 26B A4B IT [unknown cost]");
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(model.contextWindow, 256000);
  assert.equal(model.maxTokens, 8192);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(model.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  });
});
