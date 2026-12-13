/**
 * R20: `models.json` static `opper` models are replaced by the extension's list,
 * while `providers.opper.modelOverrides` still apply last (pi composition).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";

import { registerOpperExtension } from "../src/extension.ts";
import { fakePi, makeRuntime, removeDir, settleRegistration, tempDir } from "./helpers.ts";

function catalogResponse(): Response {
  const models = [
    {
      id: "model-a",
      type: "llm",
      name: "A",
      model: "model-a",
      context_window: 8192,
      max_output_tokens: 4096,
      input_modalities: ["text"],
      capabilities: [],
      params: {},
      pricing: { billing_unit: "per_mtok", input: [1], output: [5] },
    },
  ];
  return new Response(JSON.stringify({ models, total: 1, offset: 0, limit: 2000, has_more: false }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("models.json models are replaced and modelOverrides still win", async (t) => {
  const directory = await tempDir();
  t.after(() => removeDir(directory));
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("opper", async () => ({ type: "api_key", key: "test-key" }));
  const runtime = await makeRuntime(directory, {
    store: new InMemoryModelsStore(),
    credentials,
    modelsJson: {
      providers: {
        opper: {
          baseUrl: "https://api.opper.ai/v3/compat",
          modelOverrides: { "model-a": { name: "Override A", contextWindow: 1234, cost: { input: 7 } } },
          models: [
            {
              id: "ghost",
              name: "Ghost",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 4096,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  });
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://api.opper.ai/v3/models")) {
      return catalogResponse();
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const { pi, captured } = fakePi();
  registerOpperExtension(pi, { fetch: fetchFn, warn: () => {} });
  const config = captured.providerConfig;
  assert.ok(config);
  runtime.registerProvider("opper", config);
  await settleRegistration(runtime);

  const result = await runtime.refresh({ providers: ["opper"], allowNetwork: true, force: true });
  assert.equal(result.errors.size, 0);
  const models = runtime.getModels("opper");
  assert.deepEqual(models.map((model) => model.id), ["model-a"]);
  assert.equal(models[0].name, "Override A");
  assert.equal(models[0].contextWindow, 1234);
  assert.equal(models[0].cost.input, 7);
  assert.equal(models[0].cost.output, 5);
});
