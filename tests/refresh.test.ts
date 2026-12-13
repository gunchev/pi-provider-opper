/**
 * The two-phase refresh contract (PRD R16, R17, R22, R23). Network and clock are
 * injected; the HTTP boundary itself is covered against the kit's mock server.
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { Credential, ModelsPublication, RefreshModelsContext } from "@earendil-works/pi-ai";
import { startMockServer } from "pi-provider-kit/testing";

import { fetchModelsDevCatalog, fetchOpperCatalogItems, type ModelsDevFetchResult } from "../src/api.ts";
import { buildModels } from "../src/catalog.ts";
import {
  createRefreshState,
  runRefresh,
  type OpperStoreEntry,
  type RefreshDeps,
  type RefreshFailure,
  type RefreshObserver,
} from "../src/refresh.ts";
import type { OpperRuntimeModel, ResolvedOpperSettings } from "../src/settings.ts";
import { chatModel, route, settings } from "./helpers.ts";

const NOW = 1_700_000_000_000;
const API_KEY: Credential = { type: "api_key", key: "test-key" };

function fakeModel(id: string): OpperRuntimeModel {
  return buildModels([route({ id })], { settings: settings() }).models[0];
}

function storedEntry(overrides: Partial<OpperStoreEntry> = {}): OpperStoreEntry {
  return { models: [fakeModel("route/cached")], checkedAt: NOW - 1000, ...overrides };
}

interface ContextOptions {
  allowNetwork?: boolean;
  force?: boolean;
  stored?: OpperStoreEntry;
  credential?: Credential;
  signal?: AbortSignal;
  published?: boolean;
}

function makeContext(options: ContextOptions = {}): {
  context: RefreshModelsContext;
  publications: ModelsPublication[];
} {
  const publications: ModelsPublication[] = [];
  const context: RefreshModelsContext = {
    allowNetwork: options.allowNetwork ?? true,
    force: options.force,
    stored: options.stored,
    credential: "credential" in options ? options.credential : API_KEY,
    signal: options.signal ?? new AbortController().signal,
    publish: async (publication) => {
      publications.push(publication);
      return options.published ?? true;
    },
  };
  return { context, publications };
}

interface DepsOptions {
  items?: ReturnType<typeof route>[];
  catalogError?: Error;
  /** Held open so a superseded attempt can finish after its successor. */
  catalogGate?: Promise<void>;
  modelsDev?:
    | ModelsDevFetchResult
    | ((etag: string | undefined, hasStoredContributions: boolean) => ModelsDevFetchResult);
  now?: number;
  rawSettings?: Record<string, unknown>;
  preBind?: boolean;
  deadlineMs?: number;
  build?: RefreshDeps["build"];
}

interface DepsCalls {
  catalog: number;
  modelsDev: number;
  modelsDevEtags: (string | undefined)[];
  hasStoredContributions: boolean[];
}

function makeDeps(options: DepsOptions = {}): { deps: RefreshDeps; calls: DepsCalls } {
  const calls: DepsCalls = { catalog: 0, modelsDev: 0, modelsDevEtags: [], hasStoredContributions: [] };
  const modelsDev = options.modelsDev ?? { status: "ok", doc: { opper: { models: {} } }, etag: '"etag-1"' };
  const deps: RefreshDeps = {
    fetchOpperCatalog: async () => {
      calls.catalog++;
      if (options.catalogGate) await options.catalogGate;
      if (options.catalogError) throw options.catalogError;
      return options.items ?? [route()];
    },
    fetchModelsDev: async (etag, hasStoredContributions) => {
      calls.modelsDev++;
      calls.modelsDevEtags.push(etag);
      calls.hasStoredContributions.push(hasStoredContributions);
      return typeof modelsDev === "function" ? modelsDev(etag, hasStoredContributions) : modelsDev;
    },
    readSettings: (): ResolvedOpperSettings => {
      if (options.preBind) throw new Error("Extension runtime not initialized. Action methods cannot be called.");
      return settings(options.rawSettings);
    },
    now: () => options.now ?? NOW,
    deadlineMs: options.deadlineMs,
    build: options.build,
  };
  return { deps, calls };
}

function makeObserver(): {
  observer: RefreshObserver;
  failures: RefreshFailure[];
  missing: () => number;
  malformed: string[][];
} {
  const failures: RefreshFailure[] = [];
  const malformed: string[][] = [];
  let missing = 0;
  return {
    observer: {
      failed: (failure) => {
        failures.push(failure);
      },
      catalogMissing: () => {
        missing += 1;
      },
      malformed: (ids) => {
        malformed.push([...ids]);
      },
    },
    failures,
    missing: () => missing,
    malformed,
  };
}

test("phase 1 returns a mutable copy of the stored snapshot without fetching or reading settings", async () => {
  const { context, publications } = makeContext({ allowNetwork: false, stored: storedEntry() });
  const { deps, calls } = makeDeps();
  const state = createRefreshState();
  let settingsReads = 0;
  const readSettings = deps.readSettings;
  deps.readSettings = () => {
    settingsReads += 1;
    return readSettings();
  };

  const models = await runRefresh(context, deps, state);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.notEqual(models, context.stored?.models, "phase 1 must return a mutable copy");
  models.push(fakeModel("injected/model"));
  assert.equal(context.stored?.models.length, 1, "the stored array is untouched");
  assert.equal(calls.catalog, 0);
  assert.equal(calls.modelsDev, 0);
  assert.equal(publications.length, 0);
  assert.equal(settingsReads, 0);
  assert.equal(state.catalogMissing, false);
});

test("phase 1 records a missing or empty stored catalog for the no-catalog notice", async () => {
  const { deps } = makeDeps();
  const state = createRefreshState();

  const models = await runRefresh(makeContext({ allowNetwork: false }).context, deps, state);
  assert.deepEqual(models, []);
  assert.equal(state.catalogMissing, true);
});

test("a fresh snapshot is served without fetching and without publishing", async () => {
  const { context, publications } = makeContext({ stored: storedEntry() });
  const { deps, calls } = makeDeps({ now: NOW });
  const state = createRefreshState();

  const models = await runRefresh(context, deps, state);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.equal(calls.catalog, 0);
  assert.equal(publications.length, 0);
  assert.equal(state.catalogMissing, false);
});

test("a fresh but empty snapshot still announces the missing catalog", async () => {
  const { context } = makeContext({ stored: { models: [], checkedAt: NOW - 1000 } });
  const { deps } = makeDeps({ now: NOW });
  const state = createRefreshState();
  const { observer, failures, missing } = makeObserver();

  await runRefresh(context, deps, state, observer);

  assert.equal(state.catalogMissing, true);
  assert.equal(missing(), 1);
  assert.deepEqual(failures, []);
});

test("a missing checkedAt is stale and a stale snapshot is refreshed", async () => {
  for (const checkedAt of [undefined, NOW - 25 * 60 * 60 * 1000]) {
    const { context } = makeContext({ stored: storedEntry({ checkedAt }) });
    const { deps, calls } = makeDeps({ items: [route({ id: "new/route" })] });

    const models = await runRefresh(context, deps, createRefreshState());

    assert.deepEqual(models.map((model) => model.id), ["new/route"]);
    assert.equal(calls.catalog, 1);
  }
});

test("force bypasses a fresh snapshot", async () => {
  const { context } = makeContext({ force: true, stored: storedEntry() });
  const { deps, calls } = makeDeps({ items: [route({ id: "new/route" })] });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.deepEqual(models.map((model) => model.id), ["new/route"]);
  assert.equal(calls.catalog, 1);
});

test("settings are read at refresh time and drive filters, overrides and the TTL", async () => {
  const { context } = makeContext({ stored: storedEntry() });
  const { deps } = makeDeps({
    items: [route({ id: "keep/one" }), route({ id: "drop/two" }), route({ id: "keep/three" })],
    rawSettings: { ttlMs: 0, include: ["keep/*"], overrides: { "keep/one": { maxTokens: 12_345, name: "Corrected" } } },
  });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.deepEqual(models.map((model) => model.id), ["keep/one", "keep/three"]);
  assert.equal(models[0].name, "Corrected");
  assert.equal(chatModel(models).maxTokens, 12_345);
});

test("a successful refresh persists complete runtime models and the models.dev state", async () => {
  const { context, publications } = makeContext({});
  const { deps } = makeDeps({
    items: [route({ id: "anthropic/claude-opus-4-7", model: "claude-opus-4-7", max_output_tokens: null })],
    modelsDev: {
      status: "ok",
      etag: '"models-dev-v1"',
      doc: { opper: { models: { "claude-opus-4-7": { limit: { context: 200_000, output: 64_000 } } } } },
    },
  });
  const state = createRefreshState();

  const models = await runRefresh(context, deps, state);

  assert.equal(models.length, 1);
  const model = chatModel(models);
  assert.equal(model.api, "openai-completions");
  assert.equal(model.provider, "opper");
  assert.equal(model.baseUrl, "https://api.opper.ai/v3/compat");
  assert.equal(model.maxTokens, 64_000);
  assert.equal(state.lastFailure, undefined);

  const persisted = publications[0].persist as OpperStoreEntry;
  assert.equal(persisted.checkedAt, NOW);
  assert.equal(persisted.models.length, 1);
  assert.equal(persisted.modelsDevEtag, '"models-dev-v1"');
  assert.deepEqual(persisted.modelsDevContributions, {
    "claude-opus-4-7": { contextWindow: 200_000, maxTokens: 64_000 },
  });
  const serialized = JSON.stringify(publications);
  assert.equal(serialized.includes("test-key"), false);
  assert.equal(serialized.toLowerCase().includes("authorization"), false);
});

test("models.dev failure does not fail the Opper refresh and keeps the validator", async () => {
  const stored = storedEntry({
    modelsDevEtag: '"stored-etag"',
    modelsDevContributions: { model: { maxTokens: 42_000 } },
  });
  const { context, publications } = makeContext({ stored, force: true });
  const { deps } = makeDeps({
    items: [route({ id: "a/one", max_output_tokens: null })],
    modelsDev: { status: "failed", reason: "HTTP 500" },
  });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.equal(chatModel(models).maxTokens, 42_000);
  const persisted = publications[0].persist as OpperStoreEntry;
  assert.equal(persisted.modelsDevEtag, '"stored-etag"');
  assert.deepEqual(persisted.modelsDevContributions, { model: { maxTokens: 42_000 } });
});

test("a 304 reuses the stored contributions and a missing one retries without the validator", async () => {
  const stored = storedEntry({
    modelsDevEtag: '"stored-etag"',
    modelsDevContributions: { model: { maxTokens: 42_000 } },
  });
  const { context, publications } = makeContext({ stored, force: true });
  const { deps, calls } = makeDeps({
    items: [route({ id: "a/one", max_output_tokens: null })],
    modelsDev: (etag, hasStoredContributions) => {
      if (!hasStoredContributions) return { status: "ok", doc: { opper: { models: {} } }, etag: '"new"' };
      return { status: "not-modified" };
    },
  });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.equal(chatModel(models).maxTokens, 42_000);
  assert.deepEqual(calls.modelsDevEtags, ['"stored-etag"']);
  assert.deepEqual(calls.hasStoredContributions, [true]);
  const persisted = publications[0].persist as OpperStoreEntry;
  assert.equal(persisted.modelsDevEtag, '"stored-etag"');
});

test("a failed fetch with a stored snapshot updates checkedAt and keeps the models", async () => {
  const stored = storedEntry({
    modelsDevEtag: '"old"',
    modelsDevContributions: { x: {} },
  });
  const { context, publications } = makeContext({ stored, force: true });
  const { deps } = makeDeps({ catalogError: new Error("network down") });
  const state = createRefreshState();
  const { observer, failures } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  const persisted = publications[0].persist as OpperStoreEntry;
  assert.equal(persisted.checkedAt, NOW);
  assert.deepEqual(persisted.models, [fakeModel("route/cached")]);
  assert.equal(persisted.modelsDevEtag, '"old"');
  assert.deepEqual(persisted.modelsDevContributions, { x: {} });
  assert.deepEqual(state.lastFailure, { kind: "failed", message: "network down" });
  assert.deepEqual(failures, [{ kind: "failed", message: "network down" }]);
});

test("a failed first fetch publishes nothing, so the next start retries", async () => {
  const { context, publications } = makeContext({ stored: undefined });
  const { deps } = makeDeps({ catalogError: new Error("network down") });
  const state = createRefreshState();
  const { observer, missing } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, []);
  assert.deepEqual(publications, []);
  assert.equal(missing(), 1, "an empty cache announces that no catalog exists");
});

test("a missing credential records a failure and never fetches", async () => {
  const { context, publications } = makeContext({ credential: undefined });
  const { deps, calls } = makeDeps();
  const state = createRefreshState();
  const { observer, failures, missing } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, []);
  assert.equal(calls.catalog, 0);
  assert.deepEqual(publications, []);
  assert.deepEqual(state.lastFailure, { kind: "failed", message: "no Opper API key is available" });
  assert.deepEqual(failures, [{ kind: "failed", message: "no Opper API key is available" }]);
  assert.equal(missing(), 1);
});

test("an OAuth credential never yields a key", async () => {
  const { context } = makeContext({
    credential: { type: "oauth", refresh: "r", access: "a", expires: 0 } as Credential,
  });
  const { deps, calls } = makeDeps();
  const state = createRefreshState();

  await runRefresh(context, deps, state);

  assert.equal(calls.catalog, 0);
  assert.equal(state.lastFailure?.message, "no Opper API key is available");
});

test("phase 2 before extensions bind returns the snapshot without publishing", async () => {
  const { context, publications } = makeContext({ stored: storedEntry() });
  const { deps, calls } = makeDeps({ preBind: true });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.equal(calls.catalog, 0);
  assert.deepEqual(publications, []);
});

test("a caller signal that already timed out records an abort and publishes nothing", async () => {
  // pi's auth login and /opper-refresh pass a timeout signal as the caller signal; any
  // abort of it - whatever the reason - means the caller stopped caring (PRD R4).
  const callerTimeout = AbortSignal.timeout(0);
  await new Promise((resolve) => callerTimeout.addEventListener("abort", resolve, { once: true }));
  const { context, publications } = makeContext({
    signal: callerTimeout,
    stored: storedEntry(),
    force: true,
  });
  const { deps, calls } = makeDeps();
  const state = createRefreshState();
  const { observer, failures } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.equal(calls.catalog, 0);
  assert.deepEqual(publications, []);
  assert.deepEqual(state.lastFailure, { kind: "aborted", message: "the refresh was aborted" });
  assert.deepEqual(failures, [], "an abort is not a failure notification");
});

test("a route added since a models.dev 304 still joins the stored model-keyed contributions", async () => {
  const stored = storedEntry({
    models: [],
    modelsDevEtag: '"models-dev"',
    modelsDevContributions: { "claude-opus-4-7": { contextWindow: 200_000, maxTokens: 64_000 } },
  });
  const { context } = makeContext({ stored, force: true });
  const { deps, calls } = makeDeps({
    items: [route({ id: "new/route", model: "claude-opus-4-7", context_window: null, max_output_tokens: null })],
    modelsDev: { status: "not-modified" },
  });

  const models = await runRefresh(context, deps, createRefreshState());

  assert.deepEqual(calls.hasStoredContributions, [true]);
  const built = chatModel(models, 0);
  assert.equal(built.contextWindow, 200_000);
  assert.equal(built.maxTokens, 64_000);
});

test("malformed build rejections are reported once, without failing the refresh", async () => {
  const { context, publications } = makeContext({ stored: storedEntry(), force: true });
  const { deps } = makeDeps({
    build: () => ({
      models: [fakeModel("route/ok")],
      rejected: [
        { id: "bad/one", reason: "malformed" },
        { id: "bad/two", reason: "invalid-pricing" },
      ],
    }),
  });
  const state = createRefreshState();
  const { observer, malformed, failures } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models.map((model) => model.id), ["route/ok"]);
  assert.deepEqual(malformed, [["bad/one"]], "only malformed rejections are surfaced");
  assert.deepEqual(failures, []);
  assert.equal(publications.length, 1);
});

test("a caller abort is recorded and never persists", async () => {
  const controller = new AbortController();
  controller.abort();
  const { context, publications } = makeContext({ signal: controller.signal, stored: storedEntry(), force: true });
  const { deps, calls } = makeDeps();
  const state = createRefreshState();
  const { observer, failures } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.equal(calls.catalog, 0);
  assert.deepEqual(publications, []);
  assert.deepEqual(state.lastFailure, { kind: "aborted", message: "the refresh was aborted" });
  assert.deepEqual(failures, [], "an abort is not a failure notification");
});

test("a superseded publication is recorded as an abort", async () => {
  const { context, publications } = makeContext({ stored: storedEntry(), force: true, published: false });
  const { deps } = makeDeps();
  const state = createRefreshState();

  const models = await runRefresh(context, deps, state);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.equal(publications.length, 1);
  assert.equal(state.lastFailure?.kind, "aborted");
});

test("a successful refresh clears the last failure", async () => {
  const { context } = makeContext({});
  const { deps } = makeDeps();
  const state = createRefreshState();
  state.lastFailure = { kind: "failed", message: "stale failure" };

  await runRefresh(context, deps, state);

  assert.equal(state.lastFailure, undefined);
});

test("an empty fetched catalog announces the missing catalog", async () => {
  const { context } = makeContext({});
  const { deps } = makeDeps({ items: [] });
  const state = createRefreshState();
  const { observer, missing } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, []);
  assert.equal(state.catalogMissing, true);
  assert.equal(missing(), 1);
});

test("filters that remove every route are not reported as a missing catalog", async () => {
  const { context } = makeContext({});
  const { deps } = makeDeps({ items: [route({ id: "a/one" })], rawSettings: { include: ["nothing/*"] } });
  const state = createRefreshState();
  const { observer, missing } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, []);
  assert.equal(state.catalogMissing, false);
  assert.equal(missing(), 0);
});

test("a caller abort during the fetch stops the refresh and publishes nothing", async (t) => {
  const server = await startMockServer({ delayMs: 200, json: { models: [route()], has_more: false } });
  t.after(() => server.close());
  const controller = new AbortController();
  const { context, publications } = makeContext({ signal: controller.signal, stored: storedEntry(), force: true });
  const deps: RefreshDeps = {
    fetchOpperCatalog: (key, signal) => fetchOpperCatalogItems(key, signal, fetch, `${server.url}/v3/models`),
    fetchModelsDev: (etag, hasStored, signal) =>
      fetchModelsDevCatalog(etag, hasStored, signal, fetch, `${server.url}/api.json`),
    readSettings: () => settings(),
    now: () => NOW,
  };
  const state = createRefreshState();
  setTimeout(() => controller.abort(), 10);

  const models = await runRefresh(context, deps, state);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.deepEqual(publications, []);
  assert.equal(state.lastFailure?.kind, "aborted");
});

test("a deadline miss degrades: it records a failure and keeps the stored catalog", async (t) => {
  const server = await startMockServer({ delayMs: 200, json: { models: [route()], has_more: false } });
  t.after(() => server.close());
  const { context, publications } = makeContext({ stored: storedEntry(), force: true });
  const deps: RefreshDeps = {
    fetchOpperCatalog: (key, signal) => fetchOpperCatalogItems(key, signal, fetch, `${server.url}/v3/models`),
    fetchModelsDev: (etag, hasStored, signal) =>
      fetchModelsDevCatalog(etag, hasStored, signal, fetch, `${server.url}/api.json`),
    readSettings: () => settings(),
    now: () => NOW,
    deadlineMs: 20,
  };
  const state = createRefreshState();
  const { observer, failures } = makeObserver();

  const models = await runRefresh(context, deps, state, observer);

  assert.deepEqual(models, [fakeModel("route/cached")]);
  assert.deepEqual(state.lastFailure, { kind: "failed", message: "the request timed out" });
  assert.deepEqual(failures, [{ kind: "failed", message: "the request timed out" }]);
  assert.equal(publications.length, 1, "a deadline miss still moves checkedAt forward");
  assert.equal((publications[0].persist as OpperStoreEntry).checkedAt, NOW);
});

test("a superseded attempt does not overwrite its successor's state", async () => {
  const { context } = makeContext({ stored: storedEntry(), force: true });
  const state = createRefreshState();
  let releaseSlow: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const { deps: slowDeps } = makeDeps({ catalogError: new Error("slow failure"), catalogGate: gate });
  const { deps: fastDeps } = makeDeps({ items: [route({ id: "new/route" })] });

  const slow = runRefresh(context, slowDeps, state);
  const fast = runRefresh(context, fastDeps, state);
  await fast;
  // The slow attempt completes only after its successor, so only the generation guard can save the state.
  releaseSlow();
  await slow;

  assert.equal(state.lastFailure, undefined, "the newer successful attempt wins");
});
