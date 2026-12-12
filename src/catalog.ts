/**
 * Pure catalog mapping: Opper routes plus models.dev fallbacks plus overrides
 * become complete runtime models (PRD R5-R15).
 *
 * Filtering and glob matching come from the shared kit; nothing here performs
 * I/O, so the mapping is replayable against a fixture without a network.
 */

import {
  clampMaxTokens,
  completeModel,
  matchesAnyGlob,
  type CompleteModelFields,
} from "pi-provider-kit";

import type { OpperModelListItem, OpperPricing } from "./api.ts";
import type {
  OpperChatModel,
  OpperCompat,
  OpperModelCost,
  OpperModelOverride,
  OpperRuntimeModel,
  OpperThinkingLevelMap,
  ResolvedOpperSettings,
} from "./settings.ts";

export const OPPER_COMPAT_BASE_URL = "https://api.opper.ai/v3/compat";
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;
export const UNKNOWN_COST_SUFFIX = " [unknown cost]";

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const OPPER_LEVEL_FOR_PI_LEVEL: Record<(typeof PI_THINKING_LEVELS)[number], string> = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

export interface ModelsDevContribution {
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * Keyed by Opper's API `model` key, not the route id: a 304 re-merges the stored
 * document by model, and a route added since the last models.dev fetch still finds
 * its model's fallback.
 */
export type ModelsDevContributions = Record<string, ModelsDevContribution>;

export type RejectionReason =
  | "malformed"
  | "type"
  | "batch"
  | "background"
  | "tier"
  | "unknown-tier"
  | "filtered"
  | "invalid-pricing"
  | "unknown-cost";

export interface RejectedRoute {
  id: string;
  reason: RejectionReason;
}

export interface BuildModelsOptions {
  settings: ResolvedOpperSettings;
  contributions?: ModelsDevContributions;
  baseUrl?: string;
}

export interface BuildModelsResult {
  models: OpperRuntimeModel[];
  rejected: RejectedRoute[];
}

export type ParsedPricing =
  | { kind: "valid"; cost: OpperModelCost }
  | { kind: "unknown" }
  | { kind: "invalid" };

export type RouteTier = "standard" | "callable" | "batch" | "background" | "unknown";

export type RouteBuild = { model: OpperRuntimeModel } | { rejected: RejectedRoute };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function zeroCost(): OpperModelCost {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function readRateArray(value: unknown, expectedLength: number): unknown[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  if (value.length !== 0 && value.length !== expectedLength) return undefined;
  return [...value];
}

/**
 * Opper's `pricing` arrays are `thresholds.length + 1` long: index 0 is the base rate and
 * index i+1 applies above `thresholds[i]`. Any other length is not representable in pi's
 * cost model and drops the route; a missing or non-finite base rate is merely unknown cost.
 */
export function parsePricing(pricing: OpperPricing | null | undefined): ParsedPricing {
  if (!isRecord(pricing)) return { kind: "unknown" };
  const rawThresholds = pricing.thresholds;
  let thresholds: number[] = [];
  if (rawThresholds !== undefined && rawThresholds !== null) {
    if (!Array.isArray(rawThresholds) || !rawThresholds.every(isRate)) return { kind: "invalid" };
    thresholds = [...rawThresholds];
  }
  const expectedLength = thresholds.length + 1;
  const input = readRateArray(pricing.input, expectedLength);
  const output = readRateArray(pricing.output, expectedLength);
  const cachedInput = readRateArray(pricing.cached_input, expectedLength);
  const cacheCreation = readRateArray(pricing.cache_creation, expectedLength);
  if (!input || !output || !cachedInput || !cacheCreation) return { kind: "invalid" };
  if (input.length === 0 || output.length === 0) return { kind: "unknown" };
  if (!isRate(input[0]) || !isRate(output[0])) return { kind: "unknown" };
  const cost: OpperModelCost = {
    input: input[0],
    output: output[0],
    cacheRead: isRate(cachedInput[0]) ? cachedInput[0] : 0,
    cacheWrite: isRate(cacheCreation[0]) ? cacheCreation[0] : 0,
  };
  if (thresholds.length === 0) return { kind: "valid", cost };
  const tiers = thresholds.map((inputTokensAbove, index) => {
    const tierInput = input[index + 1];
    const tierOutput = output[index + 1];
    const tierCacheRead = cachedInput[index + 1] ?? 0;
    const tierCacheWrite = cacheCreation[index + 1] ?? 0;
    if (!isRate(tierInput) || !isRate(tierOutput) || !isRate(tierCacheRead) || !isRate(tierCacheWrite)) {
      return undefined;
    }
    return {
      inputTokensAbove,
      input: tierInput,
      output: tierOutput,
      cacheRead: tierCacheRead,
      cacheWrite: tierCacheWrite,
    };
  });
  if (tiers.some((tier) => tier === undefined)) return { kind: "invalid" };
  cost.tiers = tiers as NonNullable<OpperModelCost["tiers"]>;
  return { kind: "valid", cost };
}

/**
 * `batch` is served only by `POST /v3/batches` and `background_*` needs the Responses API,
 * so neither can work through the compat endpoint. The callable tiers are opt-in (PRD R6).
 */
export function classifyRouteTier(serviceTier: unknown): RouteTier {
  if (serviceTier === null || serviceTier === undefined || serviceTier === "" || serviceTier === "default") {
    return "standard";
  }
  if (typeof serviceTier !== "string") return "unknown";
  if (serviceTier === "batch") return "batch";
  if (serviceTier.startsWith("background_")) return "background";
  if (
    serviceTier === "flex" ||
    serviceTier === "priority" ||
    serviceTier === "ultrafast" ||
    serviceTier === "economy"
  ) {
    return "callable";
  }
  return "unknown";
}

export interface ReasoningMetadata {
  reasoning: boolean;
  thinkingLevelMap?: OpperThinkingLevelMap;
}

/**
 * A non-empty `supported` list wins even when `capabilities` omits `reasoning` (15 routes).
 * With no list, the capability alone still means pi offers `off..high` and `off` sends nothing.
 */
export function deriveReasoningMetadata(item: OpperModelListItem): ReasoningMetadata {
  const supported = item.params?.reasoning?.supported;
  if (Array.isArray(supported) && supported.length > 0) {
    const supportedLevels = new Set(supported);
    const thinkingLevelMap: OpperThinkingLevelMap = {};
    for (const level of PI_THINKING_LEVELS) {
      const opperLevel = OPPER_LEVEL_FOR_PI_LEVEL[level];
      thinkingLevelMap[level] = supportedLevels.has(opperLevel) ? opperLevel : null;
    }
    return { reasoning: true, thinkingLevelMap };
  }
  if (Array.isArray(item.capabilities) && item.capabilities.includes("reasoning")) {
    return { reasoning: true };
  }
  return { reasoning: false };
}

/** Opper publishes reasoning-side history replay for some routes; pi must echo it back. */
export function deriveCompat(item: OpperModelListItem, reasoning: boolean): OpperCompat {
  const compat = {
    supportsStore: true,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
  } as OpperCompat;
  if (reasoning) {
    compat.thinkingFormat = "openai";
    compat.supportsReasoningEffort = true;
  }
  if (item.params?.reasoning?.history === "reasoning_content") {
    compat.requiresReasoningContentOnAssistantMessages = true;
  }
  return compat;
}

function mergeCost(base: OpperModelCost, override: OpperModelCost | undefined): OpperModelCost {
  if (!override) return base;
  const merged: OpperModelCost = {
    input: isRate(override.input) ? override.input : base.input,
    output: isRate(override.output) ? override.output : base.output,
    cacheRead: isRate(override.cacheRead) ? override.cacheRead : base.cacheRead,
    cacheWrite: isRate(override.cacheWrite) ? override.cacheWrite : base.cacheWrite,
  };
  const tiers = Array.isArray(override.tiers) ? override.tiers : base.tiers;
  if (tiers) merged.tiers = tiers;
  if (isRate(override.imageOutput)) merged.imageOutput = override.imageOutput;
  return merged;
}

function overrideHasKnownCost(override: Partial<OpperModelOverride> | undefined): boolean {
  return override?.cost !== undefined && isRate(override.cost.input) && isRate(override.cost.output);
}

export function findOverride(
  overrides: Record<string, Partial<OpperModelOverride>>,
  routeId: string,
  modelKey: string | null | undefined,
): Partial<OpperModelOverride> | undefined {
  if (Object.hasOwn(overrides, routeId)) return overrides[routeId];
  if (typeof modelKey === "string" && modelKey && Object.hasOwn(overrides, modelKey)) {
    return overrides[modelKey];
  }
  return undefined;
}

function inputModalities(value: unknown): ("text" | "image")[] {
  if (!Array.isArray(value)) return [];
  const modalities: ("text" | "image")[] = [];
  for (const modality of value) {
    if ((modality === "text" || modality === "image") && !modalities.includes(modality)) {
      modalities.push(modality);
    }
  }
  return modalities;
}

/**
 * Validates the assembled fields with the kit; the generic pins the API type.
 */
function assembleModel(fields: CompleteModelFields): OpperChatModel {
  return completeModel<"openai-completions">({ ...fields, api: "openai-completions" });
}

function reject(item: OpperModelListItem, reason: RejectionReason): RouteBuild {
  return { rejected: { id: item.id, reason } };
}

export function buildModel(
  item: OpperModelListItem,
  settings: ResolvedOpperSettings,
  contribution: ModelsDevContribution | undefined,
  baseUrl: string = OPPER_COMPAT_BASE_URL,
): RouteBuild {
  if (typeof item.id !== "string" || item.id.length === 0) {
    return { rejected: { id: String(item.id), reason: "malformed" } };
  }
  if (item.type !== "llm") return reject(item, "type");
  const tier = classifyRouteTier(item.service_tier);
  if (tier === "batch") return reject(item, "batch");
  if (tier === "background") return reject(item, "background");
  if (tier === "unknown") return reject(item, "unknown-tier");
  if (tier === "callable" && !settings.includeTierRoutes) return reject(item, "tier");
  if (settings.include.length > 0 && !matchesAnyGlob(settings.include, item.id)) {
    return reject(item, "filtered");
  }
  if (matchesAnyGlob(settings.exclude, item.id)) return reject(item, "filtered");

  const pricing = parsePricing(item.pricing);
  if (pricing.kind === "invalid") return reject(item, "invalid-pricing");
  const override = findOverride(settings.overrides, item.id, item.model);
  const baseCost = pricing.kind === "valid" ? pricing.cost : zeroCost();
  const costKnown = pricing.kind === "valid" || overrideHasKnownCost(override);
  if (!costKnown && !settings.includeUnknownCost) return reject(item, "unknown-cost");

  const derivedReasoning = deriveReasoningMetadata(item);
  const reasoning = override?.reasoning ?? derivedReasoning.reasoning;
  let thinkingLevelMap = derivedReasoning.thinkingLevelMap;
  if (override?.thinkingLevelMap) {
    thinkingLevelMap = { ...thinkingLevelMap, ...override.thinkingLevelMap };
  }
  const compat = deriveCompat(item, reasoning);
  const mergedCompat = override?.compat ? { ...compat, ...override.compat } : compat;

  const opperName = typeof item.name === "string" && item.name.trim() ? item.name : item.id;
  let name = typeof override?.name === "string" && override.name ? override.name : opperName;
  if (!costKnown && !name.endsWith(UNKNOWN_COST_SUFFIX)) name += UNKNOWN_COST_SUFFIX;

  const opperInput = inputModalities(item.input_modalities);
  const input = override?.input ?? (opperInput.length > 0 ? opperInput : ["text"]);
  const contextWindow =
    positiveNumber(override?.contextWindow) ??
    positiveNumber(item.context_window) ??
    contribution?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW;
  // Pi divides by the context window; a route whose output budget exceeds it (4 live) must not be emitted raw.
  const maxTokens = clampMaxTokens(
    positiveNumber(override?.maxTokens) ??
      positiveNumber(item.max_output_tokens) ??
      contribution?.maxTokens ??
      DEFAULT_MAX_TOKENS,
    contextWindow,
  );

  return {
    model: assembleModel({
      type: "chat",
      id: item.id,
      name,
      api: "openai-completions",
      provider: "opper",
      baseUrl,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input,
      cost: mergeCost(baseCost, override?.cost),
      contextWindow,
      maxTokens,
      compat: mergedCompat,
    }),
  };
}

export function buildModels(items: readonly OpperModelListItem[], options: BuildModelsOptions): BuildModelsResult {
  const models: OpperRuntimeModel[] = [];
  const rejected: RejectedRoute[] = [];
  const baseUrl = options.baseUrl ?? OPPER_COMPAT_BASE_URL;
  for (const item of items) {
    try {
      const contribution = contributionFor(options.contributions, item);
      const result = buildModel(item, options.settings, contribution, baseUrl);
      if ("model" in result) models.push(result.model);
      else rejected.push(result.rejected);
    } catch {
      // One malformed override or route must not fail the whole catalog refresh.
      rejected.push({ id: item.id, reason: "malformed" });
    }
  }
  return { models, rejected };
}

/** The models.dev join key is the API's `model` field; a route id never matches (PRD R9). */
function contributionFor(
  contributions: ModelsDevContributions | undefined,
  item: OpperModelListItem,
): ModelsDevContribution | undefined {
  if (!contributions || typeof item.model !== "string" || !item.model) return undefined;
  return contributions[item.model];
}

/** The models.dev join key is the API's `model` field; a route id never matches (PRD R9). */
export function buildModelsDevContributions(document: unknown): ModelsDevContributions {
  const contributions: ModelsDevContributions = {};
  if (!isRecord(document)) return contributions;
  const opper = document.opper;
  if (!isRecord(opper) || !isRecord(opper.models)) return contributions;
  // Every model models.dev knows, not only the routes in this catalog: after a
  // 304 the catalog can gain a route whose model key was unseen before (R9).
  for (const [modelKey, entry] of Object.entries(opper.models)) {
    if (!modelKey || !isRecord(entry) || !isRecord(entry.limit)) continue;
    const contextWindow = positiveNumber(entry.limit.context);
    const maxTokens = positiveNumber(entry.limit.output);
    if (contextWindow === undefined && maxTokens === undefined) continue;
    contributions[modelKey] = {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  }
  return contributions;
}
