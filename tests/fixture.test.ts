import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildModels,
  type ModelsDevContributions,
} from "../src/catalog.ts";
import { parseOpperSettings, type OpperRuntimeModel } from "../src/settings.ts";
import type { OpperModelListItem } from "../src/api.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = join(ROOT, "tests", "fixtures", "opper.json");
const SKIP = existsSync(FIXTURE_PATH)
  ? false
  : "tests/fixtures/opper.json is absent; run: node tools/make-fixture.ts";

interface Fixture {
  generatedAt: string;
  raw: OpperModelListItem[];
  modelsDevContributions: ModelsDevContributions;
  expected: Record<string, OpperRuntimeModel>;
  expectedAll: Record<string, OpperRuntimeModel>;
}

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;
}

const TOLERANCE = 1e-9;

function compareCost(
  actual: OpperRuntimeModel["cost"],
  expected: OpperRuntimeModel["cost"],
  id: string,
): void {
  for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    assert.ok(
      Math.abs(actual[field] - expected[field]) <= TOLERANCE,
      `${id}: cost.${field} ${actual[field]} != ${expected[field]}`,
    );
  }
  assert.equal(actual.tiers?.length ?? 0, expected.tiers?.length ?? 0, `${id}: tier count`);
  for (const [index, expectedTier] of (expected.tiers ?? []).entries()) {
    const actualTier = actual.tiers?.[index];
    assert.ok(actualTier, `${id}: missing tier ${index}`);
    assert.equal(actualTier.inputTokensAbove, expectedTier.inputTokensAbove, `${id}: tier threshold`);
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      assert.ok(
        Math.abs(actualTier[field] - expectedTier[field]) <= TOLERANCE,
        `${id}: tier ${index} ${field}`,
      );
    }
  }
}

function compareModels(
  actual: OpperRuntimeModel[],
  expected: Record<string, OpperRuntimeModel>,
): void {
  assert.deepEqual(actual.map((model) => model.id).sort(), Object.keys(expected).sort(), "route id set");
  for (const model of actual) {
    const golden = expected[model.id];
    assert.ok(golden, `${model.id}: absent from the fixture`);
    assert.equal(model.name, golden.name, `${model.id}: name`);
    assert.equal(model.contextWindow, golden.contextWindow, `${model.id}: contextWindow`);
    assert.equal(model.maxTokens, golden.maxTokens, `${model.id}: maxTokens`);
    assert.deepEqual(model.input, golden.input, `${model.id}: input`);
    assert.equal(model.reasoning, golden.reasoning, `${model.id}: reasoning`);
    assert.deepEqual(model.thinkingLevelMap, golden.thinkingLevelMap, `${model.id}: thinkingLevelMap`);
    assert.equal(model.compat?.thinkingFormat, golden.compat?.thinkingFormat, `${model.id}: thinkingFormat`);
    assert.equal(
      model.compat?.requiresReasoningContentOnAssistantMessages,
      golden.compat?.requiresReasoningContentOnAssistantMessages,
      `${model.id}: reasoning replay`,
    );
    compareCost(model.cost, golden.cost, model.id);
  }
}

test("the generated catalog matches the golden fixture (default filters)", { skip: SKIP }, () => {
  const fixture = loadFixture();
  const { models } = buildModels(fixture.raw, {
    settings: parseOpperSettings({}),
    contributions: fixture.modelsDevContributions,
  });
  compareModels(models, fixture.expected);
});

test("the generated catalog matches the golden fixture (tiers and unknown cost)", { skip: SKIP }, () => {
  const fixture = loadFixture();
  const { models } = buildModels(fixture.raw, {
    settings: parseOpperSettings({ includeTierRoutes: true, includeUnknownCost: true }),
    contributions: fixture.modelsDevContributions,
  });
  compareModels(models, fixture.expectedAll);
  assert.ok(models.length > Object.keys(fixture.expected).length, "tier routes add models");
  assert.ok(
    models.some((model) => model.name.endsWith(" [unknown cost]")),
    "the all fixture includes unpriced routes",
  );
});
