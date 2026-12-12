import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ProviderConfig,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import type { AnyModel, Api, Model } from "@earendil-works/pi-ai";
import { isModelType } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { FetchLike } from "pi-provider-kit";

import type { OpperModelListItem, OpperPricing } from "../src/api.ts";
import { parseOpperSettings, type ResolvedOpperSettings } from "../src/settings.ts";

export type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

/** Narrows a refresh result the way pi does, so tests read chat-model fields without a cast. */
export function chatModel(models: readonly AnyModel[], index = 0): Model<Api> {
  const model = models[index];
  assert.ok(isModelType(model, "chat"), `model at ${index} is not a chat model`);
  return model;
}

export function settings(raw: Record<string, unknown> = {}): ResolvedOpperSettings {
  return parseOpperSettings(raw);
}

/** A route with sane defaults; every test overrides only the fields it is about. */
export function route(overrides: Partial<OpperModelListItem> = {}): OpperModelListItem {
  return {
    id: "route/model",
    type: "llm",
    name: "Route Model",
    model: "model",
    model_id: "upstream/model",
    service_tier: null,
    context_window: 128_000,
    max_output_tokens: 4096,
    input_modalities: ["text"],
    capabilities: ["text", "tools"],
    params: {},
    pricing: pricing(),
    region: "US",
    ...overrides,
  };
}

export function pricing(overrides: OpperPricing = {}): OpperPricing {
  return {
    billing_unit: "per_mtok",
    input: [1],
    output: [2],
    ...overrides,
  };
}

export interface FakeFetchCall {
  url: string;
  init: RequestInit | undefined;
}

/** A fetch double that answers by URL; the catalog endpoints are not configurable in tests. */
export function fakeFetch(handler: (call: FakeFetchCall) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: FakeFetchCall[];
} {
  const calls: FakeFetchCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

export interface CapturedPi {
  providerName?: string;
  providerConfig?: ProviderConfig;
  commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
  handlers: Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>;
  settingsCalls: number;
}

export interface FakePiOptions {
  settings?: unknown;
  settingsError?: Error;
}

export function fakePi(options: FakePiOptions = {}): { pi: ExtensionAPI; captured: CapturedPi } {
  const captured: CapturedPi = {
    commands: new Map(),
    handlers: new Map(),
    settingsCalls: 0,
  };
  const pi = {
    registerProvider(name: string, config: ProviderConfig) {
      captured.providerName = name;
      captured.providerConfig = config;
    },
    registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      captured.commands.set(name, command);
    },
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
      captured.handlers.set(name, handler);
    },
    getSettings() {
      captured.settingsCalls += 1;
      if (options.settingsError) throw options.settingsError;
      return options.settings ?? {};
    },
  } as unknown as ExtensionAPI;
  return { pi, captured };
}

export interface UiLog {
  messages: { message: string; type?: string }[];
}

export function fakeContext(overrides: Partial<ExtensionContext> = {}): { ctx: ExtensionContext; log: UiLog } {
  const log: UiLog = { messages: [] };
  const ctx = {
    ui: {
      notify(message: string, type?: "info" | "warning" | "error") {
        log.messages.push({ message, type });
      },
    },
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    signal: undefined,
    ...overrides,
  } as unknown as ExtensionContext;
  return { ctx, log };
}

export interface RegistryResult {
  aborted: boolean;
  errors: Map<string, Error>;
}

export interface FakeRegistry {
  refresh(options: unknown): Promise<RegistryResult>;
  getModelsOfType(type: string, provider?: string): unknown[];
}

export function commandContext(
  registry: FakeRegistry,
  overrides: Partial<ExtensionCommandContext> = {},
): { ctx: ExtensionCommandContext; log: UiLog } {
  const { ctx, log } = fakeContext();
  const commandCtx = { ...ctx, modelRegistry: registry, ...overrides } as unknown as ExtensionCommandContext;
  return { ctx: commandCtx, log };
}

export function refreshContext(overrides: Partial<RefreshContext> = {}): RefreshContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => true,
    ...overrides,
  } as RefreshContext;
}

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-opper-"));
}

export async function removeDir(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}

/** A ModelRuntime on a temp models.json and an injected store, with no startup fetch. */
export async function makeRuntime(
  directory: string,
  options: { store?: InMemoryModelsStore; credentials?: InMemoryCredentialStore; modelsJson?: unknown } = {},
): Promise<ModelRuntime> {
  const modelsPath = join(directory, "models.json");
  await writeFile(modelsPath, `${JSON.stringify(options.modelsJson ?? {}, null, 2)}\n`, "utf8");
  return ModelRuntime.create({
    modelsPath,
    modelsStore: options.store ?? new InMemoryModelsStore(),
    credentials: options.credentials ?? new InMemoryCredentialStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
}

/**
 * ModelRuntime.registerProvider starts an unawaited cache-only refresh that
 * supersedes (aborts) a refresh started concurrently. Wait for its generation
 * bump and drained controllers/publications before the test's own refresh.
 */
export async function settleRegistration(runtime: ModelRuntime): Promise<void> {
  const internals = (runtime as unknown as {
    models: {
      refreshControllers: Map<string, unknown>;
      publicationChains: Map<string, unknown>;
      refreshGenerations: Map<string, number>;
    };
  }).models;
  const before = new Map(internals.refreshGenerations);
  const delay = () => new Promise((resolve) => setTimeout(resolve, 2));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const bumped = [...internals.refreshGenerations].some(([id, generation]) => before.get(id) !== generation);
    if (bumped || internals.refreshControllers.size > 0) break;
    await delay();
  }
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (internals.refreshControllers.size === 0 && internals.publicationChains.size === 0) return;
    await delay();
  }
  throw new Error("the registration refresh did not settle");
}
