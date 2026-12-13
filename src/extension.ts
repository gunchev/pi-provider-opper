/**
 * Extension factory: provider registration, `/opper-refresh`, the key-file
 * mode check and the session-bound notification channel (PRD R1-R3, R19, R23).
 *
 * The refresh contract itself lives in `refresh.ts`; this file owns pi wiring,
 * UI delivery and per-process dedupe.
 */

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { isTimeoutAbort, withDeadline, type FetchLike } from "pi-provider-kit";

import {
  FETCH_TIMEOUT_MS,
  MODELS_DEV_URL,
  OPPER_MODELS_URL,
  describeFetchError,
  fetchModelsDevCatalog,
  fetchOpperCatalogItems,
} from "./api.ts";
import { OPPER_COMPAT_BASE_URL } from "./catalog.ts";
import {
  createRefreshState,
  runRefresh,
  type RefreshDeps,
  type RefreshFailure,
  type RefreshObserver,
} from "./refresh.ts";
import { parseOpperSettings, type ResolvedOpperSettings } from "./settings.ts";

export const OPPER_PROVIDER_ID = "opper";
export const OPPER_DISPLAY_NAME = "Opper";
/**
 * Fixed on purpose (PRD R2): pi resolves this command before the network phase. A configurable
 * path would need shell interpolation and the native Provider form, which is future work.
 */
export const OPPER_API_KEY_COMMAND = "!cat $HOME/.pi/agent/bin/opper.key";
/** Longer than the refresh's R4 deadline so the command sees a failure, not its own abort. */
const COMMAND_TIMEOUT_MS = 16_000;
export const OPPER_KEY_FILE_LABEL = "~/.pi/agent/bin/opper.key";
export const NO_CATALOG_MESSAGE = "No Opper model catalog yet. Run /opper-refresh to fetch it.";

export interface OpperExtensionDeps {
  /** Injected in tests; production uses the global fetch. */
  fetch?: FetchLike;
  now?: () => number;
  keyFilePath?: string;
  warn?: (message: string) => void;
  /** Test seams for the two catalog endpoints; production uses the public URLs. */
  modelsUrl?: string;
  modelsDevUrl?: string;
  /** Test seam for the shared 12 s deadline. */
  deadlineMs?: number;
  /** Test seam for the pure catalog build; production always uses `buildModels`. */
  build?: RefreshDeps["build"];
}

/**
 * Registers the provider, its catalog refresh and the `/opper-refresh` command.
 * Exported (beyond the default factory) so tests can drive the registered callbacks.
 */
export function registerOpperExtension(pi: ExtensionAPI, deps: OpperExtensionDeps = {}): void {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(`[pi-provider-opper] ${message}`));

  const state = createRefreshState();
  let sessionCtx: ExtensionContext | undefined;
  let keyChecked = false;
  const notified = new Set<string>();

  // A function boundary keeps control-flow analysis from narrowing `lastFailure` to its
  // last assignment in this scope; the refresh writes it from a callback.
  const currentFailure = (): RefreshFailure | undefined => state.lastFailure;

  const notifyOnce = (failureClass: string, message: string, ctx?: ExtensionContext): void => {
    if (notified.has(failureClass)) return;
    notified.add(failureClass);
    // A post-bind notice goes through the captured session context; pre-bind falls back to
    // stderr because a plain stdout write would corrupt the fullscreen TUI (PRD R23).
    const target = ctx ?? sessionCtx;
    if (target) target.ui.notify(message, "warning");
    else warn(message);
  };

  const readSettings = (): ResolvedOpperSettings => {
    const settings = pi.getSettings() as { piProviderOpper?: unknown };
    return parseOpperSettings(settings.piProviderOpper);
  };

  const refreshDeps: RefreshDeps = {
    fetchOpperCatalog: (key, signal) =>
      fetchOpperCatalogItems(key, signal, fetchImpl, deps.modelsUrl ?? OPPER_MODELS_URL),
    fetchModelsDev: (etag, hasStoredContributions, signal) =>
      fetchModelsDevCatalog(etag, hasStoredContributions, signal, fetchImpl, deps.modelsDevUrl ?? MODELS_DEV_URL),
    readSettings,
    now,
    deadlineMs: deps.deadlineMs,
    build: deps.build,
  };

  const observer: RefreshObserver = {
    failed: (failure: RefreshFailure) => {
      notifyOnce("catalog-fetch", `Could not refresh the Opper model catalog: ${failure.message}.`);
    },
    catalogMissing: () => {
      notifyOnce("no-catalog", NO_CATALOG_MESSAGE);
    },
    malformed: (ids: readonly string[]) => {
      // Deduped per process like every other notice: the first refresh that loses routes reports them.
      const shown = ids.slice(0, 5).join(", ");
      const rest = ids.length > 5 ? ` and ${ids.length - 5} more` : "";
      notifyOnce(
        "malformed-routes",
        `Skipped ${ids.length} malformed Opper route${ids.length === 1 ? "" : "s"}: ${shown}${rest}. ` +
          "Check the route in piProviderOpper overrides or in the Opper catalog.",
      );
    },
  };

  const checkKeyFileOnce = (ctx: ExtensionContext): void => {
    if (keyChecked) return;
    keyChecked = true;
    const path = deps.keyFilePath ?? join(homedir(), ".pi", "agent", "bin", "opper.key");
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(path);
      accessSync(path, fsConstants.R_OK);
    } catch {
      notifyOnce(
        "key-file",
        `Opper API key file ${OPPER_KEY_FILE_LABEL} is missing or unreadable; ` +
          "pi cannot resolve the opper credential. Create it and chmod 600.",
        ctx,
      );
      return;
    }
    if (!stats.isFile()) {
      notifyOnce("key-file", `Opper API key path ${OPPER_KEY_FILE_LABEL} is not a regular file.`, ctx);
      return;
    }
    const mode = stats.mode & 0o777;
    if (mode !== 0o600) {
      const octal = mode.toString(8).padStart(3, "0");
      notifyOnce("key-file", `Opper API key file ${OPPER_KEY_FILE_LABEL} has mode ${octal}; run chmod 600 on it.`, ctx);
    }
  };

  const refreshModels: NonNullable<ProviderConfig["refreshModels"]> = (context) =>
    runRefresh(context, refreshDeps, state, observer);

  pi.registerProvider(OPPER_PROVIDER_ID, {
    name: OPPER_DISPLAY_NAME,
    baseUrl: OPPER_COMPAT_BASE_URL,
    api: "openai-completions",
    apiKey: OPPER_API_KEY_COMMAND,
    refreshModels,
  });

  pi.registerCommand("opper-refresh", {
    description: "Refresh the Opper model catalog",
    handler: async (_args, ctx) => {
      // There is usually no active turn during a command, so ctx.signal is typically
      // undefined. The command outlives the refresh's 12 s internal deadline, so a hung
      // GET is recorded as a failure rather than an abort (PRD R19).
      const signal = withDeadline(ctx.signal, deps.deadlineMs ?? COMMAND_TIMEOUT_MS);
      state.lastFailure = undefined;
      const attemptBefore = state.attempt;
      const result = await ctx.modelRegistry
        .refresh({
          providers: [OPPER_PROVIDER_ID],
          allowNetwork: true,
          force: true,
          signal,
        })
        .catch((error: unknown) => {
          ctx.ui.notify(`Opper catalog refresh failed: ${describeFetchError(error)}`, "error");
          return undefined;
        });
      if (!result) return;
      const attempted = state.attempt !== attemptBefore;
      // Fetch failures are swallowed by the cache-first contract, so the command reports
      // the recorded state as well (PRD R19).
      const failure = currentFailure();
      const aborted = result.aborted || failure?.kind === "aborted";
      if (aborted) {
        const message = signal.aborted && isTimeoutAbort(signal)
          ? "Opper catalog refresh timed out."
          : "Opper catalog refresh aborted.";
        ctx.ui.notify(message, "warning");
      } else if (failure?.kind === "failed") {
        ctx.ui.notify(`Opper catalog refresh failed: ${failure.message}`, "error");
      }
      for (const [providerId, error] of result.errors) {
        ctx.ui.notify(`Opper catalog refresh failed for ${providerId}: ${error.message}`, "error");
      }
      if (!aborted && failure === undefined) {
        if (!attempted && result.errors.size === 0) {
          ctx.ui.notify(
            "Opper catalog was not refreshed: no refresh attempt ran " +
              `(the API key at ${OPPER_KEY_FILE_LABEL} may be unresolved, or the refresh was superseded).`,
            "warning",
          );
          return;
        }
        if (result.errors.size === 0) {
          const count = ctx.modelRegistry.getModelsOfType("chat", OPPER_PROVIDER_ID).length;
          if (count > 0) ctx.ui.notify(`Opper catalog refreshed: ${count} models.`, "info");
          else {
            ctx.ui.notify(
              "Opper catalog refreshed, but no models are available. Check the Opper key and the filters.",
              "warning",
            );
          }
        }
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionCtx = ctx;
    checkKeyFileOnce(ctx);
    if (state.catalogMissing) notifyOnce("no-catalog", NO_CATALOG_MESSAGE, ctx);
  });
}

export default function opperExtension(pi: ExtensionAPI): void {
  registerOpperExtension(pi);
}
