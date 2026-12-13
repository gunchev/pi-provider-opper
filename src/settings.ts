import type { Model, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { validateCompat } from "pi-provider-kit";

/** The runtime chat model pi persists and streams through `openai-completions`. */
export type OpperChatModel = Model<"openai-completions">;

export type OpperModelCost = OpperChatModel["cost"];
export type OpperThinkingLevelMap = OpperChatModel["thinkingLevelMap"];
export type OpperCompat = OpenAICompletionsCompat;

/** The chat variant of the legacy provider config; pi does not export it by name. */
export type OpperProviderModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

/**
 * Per-model corrections, applied above both Opper and models.dev (PRD R10).
 * Fields mirror the runtime model exactly, so a correction can change any of them.
 */
export type OpperModelOverride = Pick<
  OpperChatModel,
  "name" | "input" | "reasoning" | "thinkingLevelMap" | "contextWindow" | "maxTokens" | "cost" | "compat"
>;

/** The complete runtime model the extension persists (PRD R17). */
export type OpperRuntimeModel = OpperProviderModelConfig & {
  api: "openai-completions";
  provider: string;
  baseUrl: string;
  compat?: OpperCompat;
};

/** The `piProviderOpper` key in pi's settings.json (PRD R22). */
export interface OpperSettings {
  ttlMs?: number;
  include?: string[];
  exclude?: string[];
  includeTierRoutes?: boolean;
  includeUnknownCost?: boolean;
  overrides?: Record<string, Partial<OpperModelOverride>>;
}

export interface ResolvedOpperSettings {
  ttlMs: number;
  include: string[];
  exclude: string[];
  includeTierRoutes: boolean;
  includeUnknownCost: boolean;
  overrides: Record<string, Partial<OpperModelOverride>>;
}

/** 24 h: the catalog changes often, but not between two runs of the same working day. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** Limits are integer token counts; a fractional or non-positive one could make the model invalid. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Keeps only well-formed levels; a malformed map would otherwise reach the runtime model and drop the route. */
function thinkingLevelMap(value: unknown): OpperThinkingLevelMap | undefined {
  if (!isRecord(value)) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    const entry = value[level];
    if (entry === null || typeof entry === "string") map[level] = entry;
  }
  return Object.keys(map).length > 0 ? (map as OpperThinkingLevelMap) : undefined;
}

type CostTier = NonNullable<OpperModelCost["tiers"]>[number];

function isCostTier(value: unknown): value is CostTier {
  return (
    isRecord(value) &&
    isRate(value.input) &&
    isRate(value.output) &&
    isRate(value.cacheRead) &&
    isRate(value.cacheWrite) &&
    positiveInteger(value.inputTokensAbove) !== undefined
  );
}

/** Keeps only valid rates and tiers, so a typo corrects nothing instead of invalidating the model. */
function costOverride(value: unknown): OpperModelCost | undefined {
  if (!isRecord(value)) return undefined;
  const cost: Record<string, unknown> = {};
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
    if (isRate(value[field])) cost[field] = value[field];
  }
  // A partly valid tier ladder would misprice the surviving tiers; keep all of it or none.
  if (Array.isArray(value.tiers) && value.tiers.every(isCostTier)) {
    cost.tiers = value.tiers.map((tier) => ({
      input: tier.input,
      output: tier.output,
      cacheRead: tier.cacheRead,
      cacheWrite: tier.cacheWrite,
      inputTokensAbove: tier.inputTokensAbove,
    }));
  }
  return Object.keys(cost).length > 0 ? (cost as OpperModelCost) : undefined;
}

function overrideEntry(value: unknown): Partial<OpperModelOverride> | undefined {
  if (!isRecord(value)) return undefined;
  const override: Partial<OpperModelOverride> = {};
  if (typeof value.name === "string" && value.name.trim()) override.name = value.name;
  const input = stringList(value.input)?.filter((entry) => entry === "text" || entry === "image");
  if (input && input.length > 0) override.input = input as ("text" | "image")[];
  if (typeof value.reasoning === "boolean") override.reasoning = value.reasoning;
  const levels = thinkingLevelMap(value.thinkingLevelMap);
  if (levels) override.thinkingLevelMap = levels;
  const contextWindow = positiveInteger(value.contextWindow);
  if (contextWindow !== undefined) override.contextWindow = contextWindow;
  const maxTokens = positiveInteger(value.maxTokens);
  if (maxTokens !== undefined) override.maxTokens = maxTokens;
  // Cost and compat are merged field by field at use time, so a partial object is useful.
  const cost = costOverride(value.cost);
  if (cost) override.cost = cost;
  // A malformed compat would reach the runtime model unvalidated; keep only the fields that pass.
  if (value.compat !== undefined) {
    const compat = validateCompat(value.compat, "compat");
    if (compat.compat) override.compat = compat.compat;
  }
  return override;
}

function overrideMap(value: unknown): Record<string, Partial<OpperModelOverride>> {
  if (!isRecord(value)) return {};
  const overrides: Record<string, Partial<OpperModelOverride>> = {};
  for (const [key, entry] of Object.entries(value)) {
    const override = overrideEntry(entry);
    if (override) overrides[key] = override;
  }
  return overrides;
}

/** Zero configuration must work, so every absent or malformed field falls back to its default. */
export function parseOpperSettings(raw: unknown): ResolvedOpperSettings {
  const settings: OpperSettings = isRecord(raw) ? (raw as OpperSettings) : {};
  const ttlMs =
    typeof settings.ttlMs === "number" && Number.isFinite(settings.ttlMs) && settings.ttlMs >= 0
      ? settings.ttlMs
      : DEFAULT_TTL_MS;
  return {
    ttlMs,
    include: stringList(settings.include) ?? [],
    exclude: stringList(settings.exclude) ?? [],
    includeTierRoutes: settings.includeTierRoutes === true,
    includeUnknownCost: settings.includeUnknownCost === true,
    overrides: overrideMap(settings.overrides),
  };
}
