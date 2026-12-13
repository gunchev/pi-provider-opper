/**
 * The two-phase refresh contract (PRD R16, R17, R19, R22, R23).
 *
 * Phase 1 restores the stored catalog with no network, credential or write;
 * phase 2 fetches when the snapshot is stale or `force` is set, persists it,
 * and falls back to the stored list on failure or abort. Copy/freshness/
 * publication plumbing comes from the kit; the policy stays here.
 */

import type { AnyModel, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  abortKind,
  apiKeyOf,
  isStoredFresh,
  publishCatalog,
  publishFailedCheck,
  storedModels,
  storeExtras,
  withDeadline,
  type ModelsStoreExtra,
} from "pi-provider-kit";

import { FETCH_TIMEOUT_MS, type ModelsDevFetchResult, type OpperModelListItem, describeFetchError } from "./api.ts";
import {
  buildModels,
  buildModelsDevContributions,
  type BuildModelsOptions,
  type BuildModelsResult,
  type ModelsDevContributions,
} from "./catalog.ts";
import type { ResolvedOpperSettings } from "./settings.ts";

/** The persisted store entry, extended with the models.dev revalidation fields (PRD R17). */
export interface OpperStoreEntry extends ModelsStoreEntry {
  /** models.dev ETag; deliberately not `etag`, which is the provider's own catalog validator. */
  modelsDevEtag?: string;
  /** models.dev contributions, keyed by Opper's API `model` key (PRD R9). */
  modelsDevContributions?: ModelsDevContributions;
}

export interface RefreshFailure {
  kind: "failed" | "aborted";
  message: string;
}

/** In-memory bookkeeping for `/opper-refresh` and the no-catalog notice (PRD R19, R23). */
export interface RefreshState {
  /** Generation counter: a superseded refresh must not overwrite the state of its successor. */
  attempt: number;
  lastFailure: RefreshFailure | undefined;
  catalogMissing: boolean;
}

export function createRefreshState(): RefreshState {
  return { attempt: 0, lastFailure: undefined, catalogMissing: false };
}

/** Side effects the extension owns: UI delivery and dedupe stay out of the contract. */
export interface RefreshObserver {
  /** A network attempt failed (never called for a caller abort). */
  failed(failure: RefreshFailure): void;
  /** The catalog is known to be empty; the extension emits the "no catalog yet" notice. */
  catalogMissing(): void;
  /** Routes the build rejected as malformed; one call per refresh that produced any. */
  malformed(ids: readonly string[]): void;
}

export interface RefreshDeps {
  fetchOpperCatalog(key: string, signal: AbortSignal): Promise<OpperModelListItem[]>;
  fetchModelsDev(
    etag: string | undefined,
    hasStoredContributions: boolean,
    signal: AbortSignal,
  ): Promise<ModelsDevFetchResult>;
  /** The extension settings; throws when the runner has not bound yet (PRD R22). */
  readSettings(): ResolvedOpperSettings;
  now(): number;
  /** Test seam for the shared 12 s deadline; production always uses R4's limit. */
  deadlineMs?: number;
  /** Test seam for the pure catalog build; production always uses `buildModels`. */
  build?: (items: readonly OpperModelListItem[], options: BuildModelsOptions) => BuildModelsResult;
}

const SILENT_OBSERVER: RefreshObserver = {
  failed: () => undefined,
  catalogMissing: () => undefined,
  malformed: () => undefined,
};

export async function runRefresh(
  context: RefreshModelsContext,
  deps: RefreshDeps,
  state: RefreshState,
  observer: RefreshObserver = SILENT_OBSERVER,
): Promise<AnyModel[]> {
  // The store is plain JSON, so R17's custom fields round-trip next to the documented ones.
  const store = storeExtras<OpperStoreEntry>(context.stored);
  const models = storedModels(context);

  // Phase 1 is cache-only: no network, no key access, no write, and a mutable copy for pi.
  if (!context.allowNetwork) {
    state.catalogMissing = store === undefined || store.models.length === 0;
    return models;
  }

  let settings: ResolvedOpperSettings;
  try {
    settings = deps.readSettings();
  } catch {
    // Pre-bind (RPC starts its refresh early): the store is the only safe answer. Pinned
    // defaults here could overwrite a customized snapshot, so publish nothing (PRD R22).
    return models;
  }

  if (!context.force && isStoredFresh(store, settings.ttlMs, deps.now())) {
    // A fresh but empty snapshot still owes the R23 "no catalog yet" notice.
    state.catalogMissing = models.length === 0;
    if (state.catalogMissing) observer.catalogMissing();
    return models;
  }

  const attempt = ++state.attempt;
  const record = (failure: RefreshFailure): void => {
    // A superseded refresh keeps running until its abort lands; it must not overwrite the
    // state of the attempt that replaced it (R19, R23).
    if (attempt !== state.attempt) return;
    state.lastFailure = failure;
    if (failure.kind === "failed") observer.failed(failure);
  };

  if (abortKind(context.signal) !== "none") {
    record({ kind: "aborted", message: "the refresh was aborted" });
    return models;
  }

  const key = apiKeyOf(context.credential);
  if (!key) {
    record({ kind: "failed", message: "no Opper API key is available" });
    if (models.length === 0) observer.catalogMissing();
    return models;
  }

  // One 12 s deadline shared by the parallel catalog GETs; the caller's signal still wins (R4).
  const signal = withDeadline(context.signal, deps.deadlineMs ?? FETCH_TIMEOUT_MS);
  const catalogOutcome = deps.fetchOpperCatalog(key, signal).then(
    (items) => ({ ok: true as const, items }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const modelsDevOutcome = deps.fetchModelsDev(
    store?.modelsDevEtag,
    store?.modelsDevContributions !== undefined,
    signal,
  ).then(
    (result) => result,
    (error: unknown): ModelsDevFetchResult => ({ status: "failed", reason: describeFetchError(error) }),
  );
  const [catalog, modelsDevResult] = await Promise.all([catalogOutcome, modelsDevOutcome]);

  if (abortKind(context.signal) !== "none") {
    record({ kind: "aborted", message: "the refresh was aborted" });
    return models;
  }

  if (!catalog.ok) {
    // A deadline miss degrades like any other failure: the stored catalog stays.
    record({ kind: "failed", message: describeFetchError(catalog.error) });
    // A broken endpoint must not be retried on every session start when a cache exists (R17).
    await publishFailedCheck(context, store, deps.now());
    if (models.length === 0) observer.catalogMissing();
    return models;
  }

  let etag = store?.modelsDevEtag;
  let contributions = store?.modelsDevContributions;
  if (modelsDevResult.status === "ok") {
    etag = modelsDevResult.etag;
    contributions = buildModelsDevContributions(modelsDevResult.doc);
  }
  // "not-modified" and "failed" both keep the previous contributions and validator.

  const { models: built, rejected } = (deps.build ?? buildModels)(catalog.items, { settings, contributions });
  // A route the build could not assemble would otherwise vanish silently from the picker.
  const malformed = rejected.filter((route) => route.reason === "malformed").map((route) => route.id);
  if (malformed.length > 0) observer.malformed(malformed);
  const extra: ModelsStoreExtra = {};
  if (etag !== undefined) extra.modelsDevEtag = etag;
  if (contributions !== undefined) extra.modelsDevContributions = contributions;
  const published = await publishCatalog(context, built, deps.now(), extra);
  if (!published || abortKind(context.signal) !== "none") {
    record({ kind: "aborted", message: "the refresh was superseded" });
    return models;
  }

  if (attempt === state.attempt) {
    state.lastFailure = undefined;
    // The notice is about Opper's catalog, not about how many routes survived the filters.
    state.catalogMissing = catalog.items.length === 0;
    if (state.catalogMissing) observer.catalogMissing();
  }
  return built;
}
