/**
 * The two catalog GETs (PRD R4, R9).
 *
 * The Opper catalog fetch is one-shot JSON, so it uses the kit's helper and lets
 * `HttpError`/`MalformedJsonError` reach the refresh caller. models.dev is a
 * conditional GET: it reads the response status (304) and the `ETag` header
 * through the kit's `fetchJsonWithResponse`.
 */

import { describeError as describeKitError, fetchJson, fetchJsonWithResponse, type FetchLike } from "pi-provider-kit";

export const OPPER_MODELS_URL = "https://api.opper.ai/v3/models";
export const MODELS_DEV_URL = "https://models.dev/api.json";
export const OPPER_CATALOG_PAGE_LIMIT = 2000;
/** pi callers abort a refresh at 15 s; the shorter internal deadline makes a hung GET a failure, not an abort. */
export const FETCH_TIMEOUT_MS = 12_000;

const MAX_CATALOG_PAGES = 100;

export interface OpperReasoningParams {
  supported?: string[] | null;
  default?: string | null;
  wire?: string | null;
  history?: string | null;
}

export interface OpperPricing {
  billing_unit?: string | null;
  input?: number[] | null;
  output?: number[] | null;
  cached_input?: number[] | null;
  cache_creation?: number[] | null;
  cache_creation_1h?: number[] | null;
  cache_creation_12h?: number[] | null;
  thresholds?: number[] | null;
  image_output?: number[] | null;
  [field: string]: unknown;
}

/** One route of `GET /v3/models?type=llm`. The API publishes far more; these are the fields pi uses. */
export interface OpperModelListItem {
  id: string;
  type?: string | null;
  name?: string | null;
  model?: string | null;
  model_id?: string | null;
  service_tier?: string | null;
  context_window?: number | null;
  max_output_tokens?: number | null;
  input_modalities?: string[] | null;
  capabilities?: string[] | null;
  params?: { reasoning?: OpperReasoningParams | null } | null;
  pricing?: OpperPricing | null;
  region?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Error text safe to show: no headers, no credential, no request body. */
export function describeFetchError(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "the request timed out";
  return describeKitError(error);
}

function isOpperModelListItem(value: unknown): value is OpperModelListItem {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0;
}

/**
 * Fetches every page of the LLM catalog (PRD R4).
 *
 * The key comes from the resolved pi credential; this function never reads a
 * file. `signal` must already carry the caller's cancellation and the refresh
 * deadline. `limit=2000` normally fits in one page, but `has_more` is honoured.
 */
export async function fetchOpperCatalogItems(
  key: string,
  signal: AbortSignal,
  fetchImpl: FetchLike = fetch,
  modelsUrl: string = OPPER_MODELS_URL,
): Promise<OpperModelListItem[]> {
  const items: OpperModelListItem[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const url = new URL(modelsUrl);
    url.searchParams.set("type", "llm");
    url.searchParams.set("limit", String(OPPER_CATALOG_PAGE_LIMIT));
    if (offset > 0) url.searchParams.set("offset", String(offset));
    const body = await fetchJson<unknown>(fetchImpl, url.href, {
      signal,
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
    if (!isRecord(body) || !Array.isArray(body.models)) {
      throw new Error("Opper catalog response is malformed");
    }
    items.push(...body.models.filter(isOpperModelListItem));
    if (body.has_more !== true) return items;
    const pageOffset =
      typeof body.offset === "number" && Number.isFinite(body.offset) ? body.offset : offset;
    const nextOffset = pageOffset + body.models.length;
    if (body.models.length === 0 || nextOffset <= offset) return items;
    offset = nextOffset;
  }
  throw new Error("Opper catalog pagination did not terminate");
}

export type ModelsDevFetchResult =
  | { status: "ok"; doc: unknown; etag?: string }
  | { status: "not-modified" }
  | { status: "failed"; reason: string };

async function requestModelsDev(
  etag: string | undefined,
  signal: AbortSignal,
  fetchImpl: FetchLike,
  modelsDevUrl: string,
): Promise<ModelsDevFetchResult> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (etag) headers["If-None-Match"] = etag;
  try {
    const response = await fetchJsonWithResponse<unknown>(fetchImpl, modelsDevUrl, { headers, signal });
    if (response.status === 304) return { status: "not-modified" };
    if (!response.ok) return { status: "failed", reason: `HTTP ${response.status}` };
    if (response.data === undefined) return { status: "failed", reason: "empty body" };
    return { status: "ok", doc: response.data, etag: response.headers.get("etag") ?? undefined };
  } catch (error) {
    return { status: "failed", reason: describeFetchError(error) };
  }
}

/**
 * Fetches models.dev and revalidates it with the stored validator (PRD R9).
 *
 * models.dev is optional for an Opper refresh, so every failure is a value and
 * never an exception. A 304 without stored contributions retries once without
 * `If-None-Match`; the retry is bounded by the same caller signal.
 */
export async function fetchModelsDevCatalog(
  etag: string | undefined,
  hasStoredContributions: boolean,
  signal: AbortSignal,
  fetchImpl: FetchLike = fetch,
  modelsDevUrl: string = MODELS_DEV_URL,
): Promise<ModelsDevFetchResult> {
  const first = await requestModelsDev(etag, signal, fetchImpl, modelsDevUrl);
  if (first.status === "not-modified" && !hasStoredContributions) {
    return requestModelsDev(undefined, signal, fetchImpl, modelsDevUrl);
  }
  return first;
}
