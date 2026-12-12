/**
 * Opt-in live Opper integration test (R25). It is not a test of extension logic: it seeds a
 * temporary agent directory with the real catalog, then drives `pi -e ./src/extension.ts`
 * as a subprocess against the real API.
 *
 *   OPPER_E2E=1 npm test
 *
 * The test spends real Opper credits: a tool call, an abort, a context overflow and one
 * request above a pricing threshold. It is skipped unless OPPER_E2E=1.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildModels,
  buildModelsDevContributions,
} from "../src/catalog.ts";
import { fetchModelsDevCatalog, fetchOpperCatalogItems, type OpperModelListItem } from "../src/api.ts";
import { parseOpperSettings, type OpperRuntimeModel } from "../src/settings.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION = join(ROOT, "src", "extension.ts");
const KEY_PATH = process.env.OPPER_E2E_KEY ?? join(homedir(), ".pi", "agent", "bin", "opper.key");
const ENABLED = process.env.OPPER_E2E === "1";
const SKIP = !ENABLED
  ? "opt-in live test: set OPPER_E2E=1 (spends Opper credits)"
  : !existsSync(KEY_PATH)
    ? `no Opper key at ${KEY_PATH}`
    : false;

const FETCH_TIMEOUT_MS = 90_000;

interface JsonEvent {
  type: string;
  message?: { role?: string; content?: unknown; usage?: Usage; stopReason?: string };
  usage?: Usage;
  aborted?: boolean;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runPi(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, abortAfterMs?: number) {
  return new Promise<RunResult>((resolve) => {
    const child = spawn("pi", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const abortTimer = abortAfterMs === undefined ? undefined : setTimeout(() => child.kill("SIGINT"), abortAfterMs);
    child.on("close", (code, signal) => {
      clearTimeout(killTimer);
      if (abortTimer) clearTimeout(abortTimer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function parseEvents(stdout: string): JsonEvent[] {
  const events: JsonEvent[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      events.push(JSON.parse(line) as JsonEvent);
    } catch {
      // Diagnostics may interleave with JSONL; only the parseable records matter.
    }
  }
  return events;
}

function assistantUsages(events: JsonEvent[]): Usage[] {
  return events
    .filter((event) => event.type === "message_end" && event.message?.role === "assistant")
    .map((event) => event.message?.usage)
    .filter((usage): usage is Usage => usage !== undefined && usage.totalTokens > 0);
}

function piArgs(modelId: string, extra: string[]): string[] {
  return [
    "-e",
    EXTENSION,
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--no-session",
    "--mode",
    "json",
    "--model",
    `opper/${modelId}`,
    ...extra,
  ];
}

function cheapest(
  models: OpperRuntimeModel[],
  predicate: (model: OpperRuntimeModel) => boolean,
): OpperRuntimeModel | undefined {
  return models
    .filter(predicate)
    .sort((left, right) => left.cost.input + left.cost.output - (right.cost.input + right.cost.output))[0];
}

function promptFile(path: string, characters: number): string {
  writeFileSync(path, "The quick brown fox jumps over the lazy dog. ".repeat(Math.ceil(characters / 45)), "utf8");
  return path;
}

test("live Opper integration: tool call, abort, overflow, compat and tiers", { skip: SKIP }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "opper-e2e-"));
  const agentDir = join(home, ".pi", "agent");
  const project = join(home, "project");
  const keyDir = join(agentDir, "bin");
  mkdirSync(keyDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  const keyFile = join(keyDir, "opper.key");
  writeFileSync(keyFile, readFileSync(KEY_PATH, "utf8"), { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  const key = readFileSync(KEY_PATH, "utf8").trim();
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const items: OpperModelListItem[] = await fetchOpperCatalogItems(key, signal);
  const modelsDev = await fetchModelsDevCatalog(undefined, false, signal);
  assert.equal(modelsDev.status, "ok");
  const contributions =
    modelsDev.status === "ok" ? buildModelsDevContributions(items, modelsDev.doc) : {};
  const { models } = buildModels(items, { settings: parseOpperSettings({}), contributions });
  writeFileSync(
    join(agentDir, "models-store.json"),
    `${JSON.stringify(
      {
        opper: {
          models,
          checkedAt: Date.now(),
          modelsDevContributions: contributions,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir };
  delete env.PI_OFFLINE;

  try {
    await t.test("a tool call succeeds with the pinned compat fields", async () => {
      const capabilities = new Map(items.map((item) => [item.id, new Set(item.capabilities ?? [])]));
      const supportsTools = (model: OpperRuntimeModel) => capabilities.get(model.id)?.has("tools") === true;
      const replaysReasoning = (model: OpperRuntimeModel) =>
        model.compat?.requiresReasoningContentOnAssistantMessages === true;
      const withHistory =
        cheapest(models, (model) => model.reasoning && supportsTools(model) && replaysReasoning(model)) ??
        cheapest(models, (model) => model.reasoning && supportsTools(model));
      const model =
        withHistory ?? cheapest(models, (candidate) => candidate.reasoning && candidate.input.includes("text"));
      assert.ok(model, "no usable reasoning model in the catalog");
      const result = await runPi(
        piArgs(model.id, [
          "--tools",
          "write",
          "--thinking",
          "high",
          "-p",
          "--",
          "Create a file named hello.txt in the current directory containing exactly: hello",
        ]),
        project,
        env,
        180_000,
      );
      assert.equal(result.timedOut, false, "pi timed out");
      assert.equal(result.code, 0, `pi failed: ${result.stderr.slice(-2000)}`);
      assert.equal(readFileSync(join(project, "hello.txt"), "utf8").trim(), "hello");
      const usages = assistantUsages(parseEvents(result.stdout));
      assert.ok(usages.length > 0, "no assistant usage reported");
      assert.ok(usages.at(-1)!.totalTokens > 0, "usage total is zero");
      assert.ok(usages.at(-1)!.cost.total > 0, "cost was not computed from the catalog");
      assert.equal(result.stderr.includes("Unhandled"), false);
    });

    await t.test("an aborted turn terminates instead of hanging", async () => {
      const model = cheapest(models, (candidate) => candidate.reasoning) ?? models[0];
      const result = await runPi(
        piArgs(model.id, ["-p", "--", "Write an extremely long essay about the history of computing."]),
        project,
        env,
        30_000,
        3000,
      );
      assert.equal(result.timedOut, false, "pi did not exit after SIGINT");
      assert.notEqual(result.code, null, "pi was killed instead of settling");
      const aborted = parseEvents(result.stdout).some((event) => event.aborted === true);
      assert.ok(aborted || result.code === 0 || result.signal === "SIGINT");
    });

    await t.test("a prompt beyond the context window is handled explicitly", async () => {
      const small = models
        .filter((candidate) => candidate.contextWindow > 0)
        .sort((left, right) => left.contextWindow - right.contextWindow)[0];
      assert.ok(small, "no model with a context window");
      const file = promptFile(join(project, "overflow.txt"), (small.contextWindow + 2000) * 4);
      const result = await runPi(
        piArgs(small.id, ["--no-tools", "-p", "--", `@${file}`, "Reply with exactly OK."]),
        project,
        env,
        300_000,
      );
      assert.equal(result.timedOut, false, "pi hung on the oversized prompt");
      if (result.code !== 0) {
        assert.match(
          `${result.stdout}\n${result.stderr}`,
          /context|overflow|too (long|large)|maximum|token/i,
          "the failure does not explain the context limit",
        );
      }
    });

    await t.test("a request above a pricing threshold is charged the tier rate", async () => {
      const tiered = models
        .filter((candidate) => (candidate.cost.tiers?.length ?? 0) > 0)
        .sort(
          (left, right) =>
            (left.cost.tiers?.[0].inputTokensAbove ?? 0) - (right.cost.tiers?.[0].inputTokensAbove ?? 0),
        )[0];
      assert.ok(tiered, "no tiered route in the catalog");
      const tier = tiered.cost.tiers![0];
      assert.ok(
        tiered.contextWindow > tier.inputTokensAbove + 2000,
        "the tiered route cannot hold a prompt above its threshold",
      );
      const file = promptFile(join(project, "tier.txt"), (tier.inputTokensAbove + 2000) * 4);
      const result = await runPi(
        piArgs(tiered.id, ["--no-tools", "-p", "--", `@${file}`, "Reply with exactly OK."]),
        project,
        env,
        300_000,
      );
      assert.equal(result.timedOut, false);
      assert.equal(result.code, 0, `tiered request failed: ${result.stderr.slice(-2000)}`);
      const usage = assistantUsages(parseEvents(result.stdout)).at(-1);
      assert.ok(usage, "no usage for the tiered request");
      assert.ok(usage.input + usage.cacheRead + usage.cacheWrite > tier.inputTokensAbove, "below the tier");
      const expected =
        (tier.input * usage.input +
          tier.output * usage.output +
          tier.cacheRead * usage.cacheRead +
          tier.cacheWrite * usage.cacheWrite) /
        1_000_000;
      assert.ok(
        Math.abs(usage.cost.total - expected) <= Math.max(0.0001, expected * 0.01),
        `cost ${usage.cost.total} does not use the tier rate (${expected})`,
      );
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
