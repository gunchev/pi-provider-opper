/**
 * Regenerates the on-demand regression fixture in tests/fixtures/opper.json.
 *
 * This is a developer tool, not extension code: it reads the local 0600 key file (or
 * OPPER_API_KEY) and talks to Opper and models.dev directly. The fixture is not committed
 * because the catalog is ~2.4 MB. Run it, then run the tests; when the mapping changes on
 * purpose, regenerate so the golden output moves with it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildModels,
  buildModelsDevContributions,
  type ModelsDevContributions,
} from "../src/catalog.ts";
import { fetchOpperCatalogItems, MODELS_DEV_URL, type OpperModelListItem } from "../src/api.ts";
import { parseOpperSettings, type OpperRuntimeModel } from "../src/settings.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = join(ROOT, "tests", "fixtures", "opper.json");
const FETCH_TIMEOUT_MS = 60_000;

interface Fixture {
  generatedAt: string;
  source: { opper: string; modelsDev: string };
  raw: OpperModelListItem[];
  modelsDevContributions: ModelsDevContributions;
  expected: Record<string, OpperRuntimeModel>;
  expectedAll: Record<string, OpperRuntimeModel>;
}

function readKey(): string {
  const fromEnv = process.env.OPPER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const key = readFileSync(join(homedir(), ".pi", "agent", "bin", "opper.key"), "utf8").trim();
    if (key) return key;
  } catch {
    // Fall through to the actionable error.
  }
  throw new Error("No Opper key: set OPPER_API_KEY or create ~/.pi/agent/bin/opper.key");
}

async function fetchWithRetry(url: string, init: RequestInit = {}): Promise<Response> {
  let lastError: unknown;
  for (const delayMs of [0, 5000, 15_000]) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      return response;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Keeps only the fields the extension reads, so the fixture stays reviewable. */
function reduceItem(item: OpperModelListItem): OpperModelListItem {
  const reasoning = item.params?.reasoning;
  return {
    id: item.id,
    type: item.type,
    name: item.name,
    model: item.model,
    model_id: item.model_id,
    service_tier: item.service_tier,
    context_window: item.context_window,
    max_output_tokens: item.max_output_tokens,
    input_modalities: item.input_modalities,
    capabilities: item.capabilities,
    params: reasoning ? { reasoning } : {},
    pricing: item.pricing,
    region: item.region,
  };
}

function byRouteId(models: OpperRuntimeModel[]): Record<string, OpperRuntimeModel> {
  return Object.fromEntries(models.map((model) => [model.id, model]));
}

async function main(): Promise<void> {
  const key = readKey();
  const catalogResponse = await fetchWithRetry(
    "https://api.opper.ai/v3/models?type=llm&limit=2000",
    { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } },
  );
  const catalog = (await catalogResponse.json()) as { models?: OpperModelListItem[] };
  if (!Array.isArray(catalog.models)) throw new Error("Opper catalog response has no models array");

  const modelsDevResponse = await fetchWithRetry(MODELS_DEV_URL, { headers: { Accept: "application/json" } });
  const modelsDev = await modelsDevResponse.json();

  const items = catalog.models;
  const contributions = buildModelsDevContributions(items, modelsDev);
  const expected = buildModels(items, { settings: parseOpperSettings({}), contributions });
  const expectedAll = buildModels(items, {
    settings: parseOpperSettings({ includeTierRoutes: true, includeUnknownCost: true }),
    contributions,
  });

  const fixture: Fixture = {
    generatedAt: new Date().toISOString(),
    source: {
      opper: "https://api.opper.ai/v3/models?type=llm&limit=2000",
      modelsDev: MODELS_DEV_URL,
    },
    raw: items.map(reduceItem),
    modelsDevContributions: contributions,
    expected: byRouteId(expected.models),
    expectedAll: byRouteId(expectedAll.models),
  };

  mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(
    `Wrote ${FIXTURE_PATH}: ${items.length} routes, ` +
      `${expected.models.length} default models, ${expectedAll.models.length} with tiers and unpriced routes.`,
  );
}

await main();
