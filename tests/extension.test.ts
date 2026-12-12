import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { jsonResponse } from "pi-provider-kit/testing";

import type { OpperModelListItem } from "../src/api.ts";
import { OPPER_COMPAT_BASE_URL, buildModels } from "../src/catalog.ts";
import opperExtension, {
  NO_CATALOG_MESSAGE,
  OPPER_API_KEY_COMMAND,
  registerOpperExtension,
  type OpperExtensionDeps,
} from "../src/extension.ts";
import type { OpperRuntimeModel } from "../src/settings.ts";
import {
  commandContext,
  fakeContext,
  fakeFetch,
  fakePi,
  refreshContext,
  route,
  settings,
  type FakePiOptions,
  type RefreshContext,
} from "./helpers.ts";

const NOW = 1_700_000_000_000;

function storedModel(overrides: Partial<OpperModelListItem> = {}): OpperRuntimeModel {
  return buildModels([route(overrides)], { settings: settings() }).models[0];
}

function upstream(items: OpperModelListItem[] = [route()], modelsDev: unknown = { opper: { models: {} } }) {
  return fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.hostname === "models.dev") {
      return jsonResponse(modelsDev, { headers: { etag: '"models-dev-v1"' } });
    }
    return jsonResponse({
      models: items,
      total: items.length,
      offset: 0,
      limit: 2000,
      has_more: false,
    });
  });
}

function tempKeyFile(mode = 0o600, content = "test-key\n"): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-provider-opper-test-"));
  const path = join(dir, "opper.key");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return { path, dir };
}

function setup(
  options: FakePiOptions & { deps?: OpperExtensionDeps } = {},
): {
  captured: ReturnType<typeof fakePi>["captured"];
  refresh: NonNullable<NonNullable<ReturnType<typeof fakePi>["captured"]["providerConfig"]>["refreshModels"]>;
} {
  const { pi, captured } = fakePi(options);
  registerOpperExtension(pi, { now: () => NOW, ...options.deps });
  const refreshModels = captured.providerConfig?.refreshModels;
  assert.equal(typeof refreshModels, "function");
  return { captured, refresh: refreshModels as NonNullable<typeof refreshModels> };
}

function storedEntry(models: OpperRuntimeModel[], overrides: Record<string, unknown> = {}) {
  return { models, checkedAt: NOW - 1000, ...overrides } as unknown as RefreshContext["stored"];
}

test("the default factory registers the provider from the extension factory", () => {
  const { pi, captured } = fakePi();
  opperExtension(pi);
  assert.equal(captured.providerName, "opper");
  assert.equal(captured.providerConfig?.baseUrl, OPPER_COMPAT_BASE_URL);
  assert.ok(captured.commands.has("opper-refresh"));
});

test("registers the Opper provider with the fixed credential command and one command", () => {
  const { captured } = setup();
  assert.equal(captured.providerName, "opper");
  assert.equal(captured.providerConfig?.name, "Opper");
  assert.equal(captured.providerConfig?.baseUrl, OPPER_COMPAT_BASE_URL);
  assert.equal(captured.providerConfig?.api, "openai-completions");
  assert.equal(captured.providerConfig?.apiKey, OPPER_API_KEY_COMMAND);
  assert.equal(OPPER_API_KEY_COMMAND, "!cat $HOME/.pi/agent/bin/opper.key");
  assert.equal(typeof captured.providerConfig?.refreshModels, "function");
  assert.ok(captured.commands.has("opper-refresh"));
  assert.ok(captured.handlers.has("session_start"));
});

test("phase 1 returns a mutable copy of the stored snapshot without fetching", async () => {
  const key = tempKeyFile();
  const fetchCalls: string[] = [];
  const deps = {
    fetch: (async (input: string | URL | Request) => {
      fetchCalls.push(String(input));
      return jsonResponse({ models: [] });
    }) as OpperExtensionDeps["fetch"],
    keyFilePath: key.path,
  };
  const { refresh, captured } = setup({ deps });
  try {
    const stored = storedEntry([storedModel()]);
    const first = await refresh(refreshContext({ allowNetwork: false, stored }));
    const second = await refresh(refreshContext({ allowNetwork: false, stored }));
    assert.deepEqual(first, stored?.models);
    assert.notEqual(first, stored?.models);
    assert.notEqual(first, second);
    first.push(storedModel({ id: "injected/model" }));
    assert.equal(second.length, 1);
    assert.deepEqual(fetchCalls, []);
    assert.equal(captured.settingsCalls, 0, "phase 1 must not read settings");
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a fresh snapshot is served without fetching and without publishing", async () => {
  const key = tempKeyFile();
  const { fetchImpl, calls } = upstream();
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const stored = storedEntry([storedModel()]);
    const models = await refresh(
      refreshContext({
        stored,
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.deepEqual(models, stored?.models);
    assert.deepEqual(calls, []);
    assert.deepEqual(publications, []);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a missing checkedAt is stale and a stale snapshot is refreshed", async () => {
  for (const checkedAt of [undefined, NOW - 25 * 60 * 60 * 1000]) {
    const key = tempKeyFile();
    const { fetchImpl, calls } = upstream([route({ id: "new/route" })]);
    const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
    try {
      const models = await refresh(
        refreshContext({
          stored: storedEntry([storedModel()], { checkedAt }),
          credential: { type: "api_key", key: "k" },
        }),
      );
      assert.deepEqual(models.map((model) => model.id), ["new/route"]);
      assert.equal(calls.length, 2);
    } finally {
      rmSync(key.dir, { recursive: true, force: true });
    }
  }
});

test("force bypasses a fresh snapshot", async () => {
  const key = tempKeyFile();
  const { fetchImpl, calls } = upstream([route({ id: "new/route" })]);
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const models = await refresh(
      refreshContext({
        force: true,
        stored: storedEntry([storedModel()]),
        credential: { type: "api_key", key: "k" },
      }),
    );
    assert.deepEqual(models.map((model) => model.id), ["new/route"]);
    assert.equal(calls.length, 2);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("settings are read at refresh time and drive filters, overrides and the TTL", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = upstream([
    route({ id: "keep/one" }),
    route({ id: "drop/two" }),
    route({ id: "keep/three" }),
  ]);
  const { refresh } = setup({
    settings: {
      piProviderOpper: {
        ttlMs: 0,
        include: ["keep/*"],
        overrides: { "keep/one": { maxTokens: 12_345, name: "Corrected" } },
      },
    },
    deps: { fetch: fetchImpl, keyFilePath: key.path },
  });
  try {
    const models = (await refresh(
      refreshContext({
        stored: storedEntry([storedModel()]),
        credential: { type: "api_key", key: "k" },
      }),
    )) as OpperRuntimeModel[];
    assert.deepEqual(models.map((model) => model.id), ["keep/one", "keep/three"]);
    assert.equal(models[0].name, "Corrected");
    assert.equal(models[0].maxTokens, 12_345);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a successful refresh persists complete runtime models and the models.dev state", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = upstream(
    [route({ id: "anthropic/claude-opus-4-7", model: "claude-opus-4-7", max_output_tokens: null })],
    { opper: { models: { "claude-opus-4-7": { limit: { context: 200_000, output: 64_000 } } } } },
  );
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const models = await refresh(
      refreshContext({
        force: true,
        credential: { type: "api_key", key: "super-secret-key" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.equal(models.length, 1);
    const refreshed = models as OpperRuntimeModel[];
    assert.equal(refreshed[0].api, "openai-completions");
    assert.equal(refreshed[0].provider, "opper");
    assert.equal(refreshed[0].baseUrl, OPPER_COMPAT_BASE_URL);
    assert.equal(refreshed[0].maxTokens, 64_000);

    const persisted = publications[0] as {
      persist: {
        models: OpperRuntimeModel[];
        checkedAt: number;
        modelsDevEtag?: string;
        modelsDevContributions?: Record<string, unknown>;
      };
    };
    assert.equal(persisted.persist.checkedAt, NOW);
    assert.equal(persisted.persist.modelsDevEtag, '"models-dev-v1"');
    assert.deepEqual(persisted.persist.modelsDevContributions, {
      "claude-opus-4-7": { contextWindow: 200_000, maxTokens: 64_000 },
    });
    const serialized = JSON.stringify(publications);
    assert.equal(serialized.includes("super-secret-key"), false);
    assert.equal(serialized.toLowerCase().includes("authorization"), false);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a failed fetch with a stored snapshot updates checkedAt and keeps the models", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return jsonResponse({ opper: { models: {} } });
    throw new Error("network down");
  });
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const stored = storedEntry([storedModel()], { modelsDevEtag: '"old"', modelsDevContributions: { x: {} } });
    const models = await refresh(
      refreshContext({
        force: true,
        stored,
        credential: { type: "api_key", key: "k" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.deepEqual(models, stored?.models);
    const persisted = publications[0] as { persist: Record<string, unknown> };
    assert.equal(persisted.persist.checkedAt, NOW);
    assert.deepEqual(persisted.persist.models, stored?.models);
    assert.equal(persisted.persist.modelsDevEtag, '"old"');
    assert.deepEqual(persisted.persist.modelsDevContributions, { x: {} });
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a failed first fetch publishes nothing, so the next start retries", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return jsonResponse({ opper: { models: {} } });
    throw new Error("network down");
  });
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const models = await refresh(
      refreshContext({
        force: true,
        credential: { type: "api_key", key: "k" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.deepEqual(models, []);
    assert.deepEqual(publications, []);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("an aborted caller signal is recorded and never persists", async () => {
  const key = tempKeyFile();
  const { fetchImpl, calls } = upstream();
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const controller = new AbortController();
    controller.abort();
    const stored = storedEntry([storedModel()]);
    const models = await refresh(
      refreshContext({
        force: true,
        signal: controller.signal,
        stored,
        credential: { type: "api_key", key: "k" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.deepEqual(models, stored?.models);
    assert.deepEqual(calls, []);
    assert.deepEqual(publications, []);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("models.dev failure does not fail the Opper refresh and keeps the validator", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return new Response("down", { status: 500 });
    return jsonResponse({
      models: [{ ...route({ id: "a/one", max_output_tokens: null }) }],
      offset: 0,
      has_more: false,
    });
  });
  const publications: unknown[] = [];
  const { refresh } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const stored = storedEntry([], {
      modelsDevEtag: '"stored-etag"',
      modelsDevContributions: { model: { maxTokens: 42_000 } },
    });
    const models = await refresh(
      refreshContext({
        force: true,
        stored,
        credential: { type: "api_key", key: "k" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.equal((models[0] as OpperRuntimeModel).maxTokens, 42_000);
    const persisted = publications[0] as { persist: Record<string, unknown> };
    assert.equal(persisted.persist.modelsDevEtag, '"stored-etag"');
    assert.deepEqual(persisted.persist.modelsDevContributions, { model: { maxTokens: 42_000 } });
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("phase 2 before extensions bind returns the snapshot without publishing", async () => {
  const key = tempKeyFile();
  const { fetchImpl, calls } = upstream();
  const publications: unknown[] = [];
  const stored = storedEntry([storedModel()]);
  const { refresh } = setup({
    settingsError: new Error("Extension runtime not initialized. Action methods cannot be called."),
    deps: { fetch: fetchImpl, keyFilePath: key.path },
  });
  try {
    const models = await refresh(
      refreshContext({
        force: true,
        stored,
        credential: { type: "api_key", key: "k" },
        publish: async (publication) => {
          publications.push(publication);
          return true;
        },
      }),
    );
    assert.deepEqual(models, stored?.models);
    assert.deepEqual(calls, []);
    assert.deepEqual(publications, []);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("an empty cache is announced at session start and once per process", async () => {
  const key = tempKeyFile();
  const { refresh, captured } = setup({ deps: { keyFilePath: key.path } });
  try {
    await refresh(refreshContext({ allowNetwork: false }));
    const { ctx, log } = fakeContext();
    const handler = captured.handlers.get("session_start");
    assert.ok(handler);
    await handler({ type: "session_start", reason: "startup" }, ctx as ExtensionContext);
    await handler({ type: "session_start", reason: "reload" }, ctx as ExtensionContext);
    assert.deepEqual(
      log.messages.filter((entry) => entry.message === NO_CATALOG_MESSAGE),
      [{ message: NO_CATALOG_MESSAGE, type: "warning" }],
    );
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a fresh empty snapshot is still announced at session start", async () => {
  const key = tempKeyFile();
  const { refresh, captured } = setup({ deps: { keyFilePath: key.path } });
  try {
    const { ctx, log } = fakeContext();
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    // A cached but empty catalog must not wait for the next forced refresh to be announced.
    await refresh(refreshContext({ stored: storedEntry([]) }));
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    assert.equal(log.messages.some((entry) => entry.message === NO_CATALOG_MESSAGE), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a fetch failure is notified through the session context, deduped per failure class", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return jsonResponse({ opper: { models: {} } });
    throw new Error("network down");
  });
  const { refresh, captured } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const { ctx, log } = fakeContext();
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    const stored = storedEntry([storedModel()]);
    for (const _attempt of [0, 1]) {
      await refresh(refreshContext({ force: true, stored, credential: { type: "api_key", key: "k" } }));
    }
    const failures = log.messages.filter((entry) => entry.message.includes("Could not refresh"));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].type, "warning");
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a route the build rejects is notified once instead of vanishing silently", async () => {
  const key = tempKeyFile();
  const malformed = Array.from({ length: 7 }, (_, index) => route({ id: `bad/${index}` }));
  const { fetchImpl } = upstream([...malformed, route({ id: "good/one" })]);
  const { refresh, captured } = setup({
    deps: {
      fetch: fetchImpl,
      keyFilePath: key.path,
      warn: () => undefined,
      // Force the malformed rejections the notice reports.
      build: (items) => ({
        models: [],
        rejected: items
          .filter((item) => item.id.startsWith("bad/"))
          .map((item) => ({ id: item.id, reason: "malformed" as const })),
      }),
    },
  });
  try {
    const { ctx, log } = fakeContext();
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    for (const _attempt of [0, 1]) {
      await refresh(refreshContext({ force: true, credential: { type: "api_key", key: "k" } }));
    }
    const notices = log.messages.filter((entry) => entry.message.includes("malformed Opper route"));
    assert.equal(notices.length, 1, "a malformed rejection is reported once per process");
    assert.match(notices[0].message, /Skipped 7 malformed Opper routes/u);
    // Only the first five ids are shown, then the remainder count.
    assert.match(notices[0].message, /bad\/0, bad\/1, bad\/2, bad\/3, bad\/4 and 2 more/u);
    assert.equal(notices[0].type, "warning");
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("the startup refresh announces a missing catalog when the fetch fails", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return jsonResponse({ opper: { models: {} } });
    throw new Error("network down");
  });
  const { refresh, captured } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const { ctx, log } = fakeContext();
    // The refresh starts before session_start and finishes after it (RPC startup).
    const pending = refresh(refreshContext({ force: true, credential: { type: "api_key", key: "k" } }));
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    await pending;
    assert.equal(log.messages.some((entry) => entry.message === NO_CATALOG_MESSAGE), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("the key file is checked once and warns about a non-0600 mode", async () => {
  const key = tempKeyFile(0o644);
  const { captured } = setup({ deps: { keyFilePath: key.path } });
  try {
    const { ctx, log } = fakeContext();
    const handler = captured.handlers.get("session_start");
    await handler?.({}, ctx as ExtensionContext);
    await handler?.({}, ctx as ExtensionContext);
    const warnings = log.messages.filter((entry) => entry.message.includes("mode 644"));
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].message.includes("chmod 600"));
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("a missing key file warns once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-provider-opper-test-"));
  const { captured } = setup({ deps: { keyFilePath: join(dir, "absent.key") } });
  try {
    const { ctx, log } = fakeContext();
    await captured.handlers.get("session_start")?.({}, ctx as ExtensionContext);
    const warnings = log.messages.filter((entry) => entry.message.includes("missing or unreadable"));
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/opper-refresh forces a network refresh and reports the result", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = upstream([route()]);
  const { refresh, captured } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    let seenOptions: { providers?: string[]; allowNetwork?: boolean; force?: boolean; signal?: AbortSignal } = {};
    const registry = {
      async refresh(options: unknown) {
        seenOptions = options as typeof seenOptions;
        const models = await refresh(
          refreshContext({ force: seenOptions.force, credential: { type: "api_key", key: "k" } }),
        );
        assert.equal(models.length, 1);
        return { aborted: false, errors: new Map<string, Error>() };
      },
      getModelsOfType() {
        return [route()];
      },
    };
    const { ctx, log } = commandContext(registry);
    await captured.commands.get("opper-refresh")?.handler("", ctx);
    assert.deepEqual(seenOptions.providers, ["opper"]);
    assert.equal(seenOptions.allowNetwork, true);
    assert.equal(seenOptions.force, true);
    assert.ok(seenOptions.signal instanceof AbortSignal);
    assert.equal(log.messages.some((entry) => entry.message.includes("refreshed: 1 models")), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("/opper-refresh reports aborts, provider errors and swallowed fetch failures", async () => {
  const key = tempKeyFile();
  const { captured } = setup({ deps: { keyFilePath: key.path } });
  try {
    const aborted = commandContext({
      async refresh() {
        return { aborted: true, errors: new Map<string, Error>() };
      },
      getModelsOfType: () => [],
    });
    await captured.commands.get("opper-refresh")?.handler("", aborted.ctx);
    assert.equal(aborted.log.messages.some((entry) => entry.message.includes("aborted")), true);

    const failed = commandContext({
      async refresh() {
        return { aborted: false, errors: new Map([["opper", new Error("boom")]]) };
      },
      getModelsOfType: () => [],
    });
    await captured.commands.get("opper-refresh")?.handler("", failed.ctx);
    assert.equal(failed.log.messages.some((entry) => entry.message.includes("failed for opper: boom")), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("/opper-refresh reports the shared 15 s deadline as a timeout", async () => {
  const key = tempKeyFile();
  const { captured } = setup({ deps: { keyFilePath: key.path, deadlineMs: 10 } });
  try {
    const registry = {
      async refresh(options: { signal?: AbortSignal }) {
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { aborted: true, errors: new Map<string, Error>() };
      },
      getModelsOfType: () => [],
    };
    const { ctx, log } = commandContext(registry);
    await captured.commands.get("opper-refresh")?.handler("", ctx);
    assert.equal(log.messages.some((entry) => entry.message.includes("timed out")), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("/opper-refresh reports an unresolved key instead of a phantom success", async () => {
  const key = tempKeyFile();
  const { captured } = setup({ deps: { keyFilePath: key.path } });
  try {
    const registry = {
      async refresh() {
        // pi skips phase 2 when the credential cannot be resolved.
        return { aborted: false, errors: new Map<string, Error>() };
      },
      getModelsOfType: () => [],
    };
    const { ctx, log } = commandContext(registry);
    await captured.commands.get("opper-refresh")?.handler("", ctx);
    assert.equal(log.messages.some((entry) => entry.message.includes("no refresh attempt ran")), true);
    assert.equal(log.messages.some((entry) => entry.message.includes("catalog refreshed:")), false);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});

test("/opper-refresh reports a fetch failure recorded in extension state", async () => {
  const key = tempKeyFile();
  const { fetchImpl } = fakeFetch((call) => {
    if (new URL(call.url).hostname === "models.dev") return jsonResponse({ opper: { models: {} } });
    throw new Error("network down");
  });
  const { refresh, captured } = setup({ deps: { fetch: fetchImpl, keyFilePath: key.path } });
  try {
    const registry = {
      async refresh() {
        await refresh(refreshContext({ force: true, credential: { type: "api_key", key: "k" } }));
        return { aborted: false, errors: new Map<string, Error>() };
      },
      getModelsOfType: () => [],
    };
    const { ctx, log } = commandContext(registry);
    await captured.commands.get("opper-refresh")?.handler("", ctx);
    assert.equal(log.messages.some((entry) => entry.message.includes("network down")), true);
  } finally {
    rmSync(key.dir, { recursive: true, force: true });
  }
});
