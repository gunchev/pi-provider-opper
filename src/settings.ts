import type { Model, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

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

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function overrideEntry(value: unknown): Partial<OpperModelOverride> | undefined {
  if (!isRecord(value)) return undefined;
  const override: Partial<OpperModelOverride> = {};
  if (typeof value.name === "string" && value.name.trim()) override.name = value.name;
  const input = stringList(value.input)?.filter((entry) => entry === "text" || entry === "image");
  if (input) override.input = input as ("text" | "image")[];
  if (typeof value.reasoning === "boolean") override.reasoning = value.reasoning;
  if (isRecord(value.thinkingLevelMap)) {
    override.thinkingLevelMap = { ...value.thinkingLevelMap } as OpperThinkingLevelMap;
  }
  const contextWindow = positiveNumber(value.contextWindow);
  if (contextWindow !== undefined) override.contextWindow = contextWindow;
  const maxTokens = positiveNumber(value.maxTokens);
  if (maxTokens !== undefined) override.maxTokens = maxTokens;
  // Cost and compat are merged field by field at use time, so a partial object is useful.
  if (isRecord(value.cost)) override.cost = { ...value.cost } as OpperModelCost;
  if (isRecord(value.compat)) override.compat = { ...value.compat } as OpperCompat;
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
