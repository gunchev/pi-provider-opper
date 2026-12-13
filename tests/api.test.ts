import test from "node:test";
import assert from "node:assert/strict";

import { HttpError, MalformedJsonError } from "pi-provider-kit";
import { startMockServer } from "pi-provider-kit/testing";

import { fetchModelsDevCatalog, fetchOpperCatalogItems } from "../src/api.ts";
import { route } from "./helpers.ts";

const signal = new AbortController().signal;

test("the catalog fetch sends the key, asks for llm routes and follows has_more", async (t) => {
  const server = await startMockServer((request) => {
    const offset = request.query.get("offset");
    if (offset === "2") {
      return { json: { models: [route({ id: "c/third" })], total: 3, offset: 2, limit: 2, has_more: false } };
    }
    return {
      json: {
        models: [route({ id: "a/first" }), route({ id: "b/second" })],
        total: 3,
        offset: 0,
        limit: 2,
        has_more: true,
      },
    };
  });
  t.after(() => server.close());

  const items = await fetchOpperCatalogItems("secret-key", signal, fetch, `${server.url}/v3/models`);
  assert.deepEqual(items.map((item) => item.id), ["a/first", "b/second", "c/third"]);
  assert.equal(server.requests.length, 2);
  const [first, second] = server.requests;
  assert.equal(first.path, "/v3/models");
  assert.equal(first.query.get("type"), "llm");
  assert.equal(first.query.get("limit"), "2000");
  assert.equal(first.query.get("offset"), null);
  assert.equal(first.authorization, "Bearer secret-key");
  assert.equal(second.query.get("offset"), "2");
  assert.equal(second.authorization, "Bearer secret-key");
});

test("an empty catalog page is returned as an empty list", async (t) => {
  const server = await startMockServer({ json: { models: [], total: 0, offset: 0, limit: 2000, has_more: false } });
  t.after(() => server.close());

  assert.deepEqual(await fetchOpperCatalogItems("k", signal, fetch, `${server.url}/v3/models`), []);
});

test("a catalog HTTP failure throws the kit's HttpError without the key", async (t) => {
  const server = await startMockServer((request) => {
    assert.equal(request.authorization, "Bearer super-secret-token");
    return { status: 503, text: "nope" };
  });
  t.after(() => server.close());

  const url = `${server.url}/v3/models`;
  await assert.rejects(
    fetchOpperCatalogItems("super-secret-token", signal, fetch, url),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 503);
      assert.match(error.message, /503/);
      assert.equal(error.message.includes("super-secret-token"), false);
      return true;
    },
  );
});

test("a catalog body that is not JSON throws the kit's MalformedJsonError", async (t) => {
  const server = await startMockServer({ text: "{not json" });
  t.after(() => server.close());

  await assert.rejects(
    fetchOpperCatalogItems("k", signal, fetch, `${server.url}/v3/models`),
    (error: unknown) => {
      assert.ok(error instanceof MalformedJsonError);
      assert.match(error.message, /Malformed JSON/);
      return true;
    },
  );
});

test("a catalog body without a models array is rejected as malformed", async (t) => {
  const server = await startMockServer({ json: { models: "no" } });
  t.after(() => server.close());

  await assert.rejects(
    fetchOpperCatalogItems("k", signal, fetch, `${server.url}/v3/models`),
    /malformed/,
  );
});

test("pagination terminates when the server stops advancing", async (t) => {
  const server = await startMockServer((request) => {
    // The second page claims more data but repeats offset 0, so the loop must stop.
    const offset = request.query.get("offset");
    return offset === null
      ? { json: { models: [route({ id: "a/one" })], offset: 0, has_more: true } }
      : { json: { models: [route({ id: "b/two" })], offset: 0, has_more: true } };
  });
  t.after(() => server.close());

  const items = await fetchOpperCatalogItems("k", signal, fetch, `${server.url}/v3/models`);
  assert.deepEqual(items.map((item) => item.id), ["a/one", "b/two"]);
  assert.equal(server.requests.length, 2);
});

test("models.dev sends If-None-Match from the stored validator and answers 304", async (t) => {
  const server = await startMockServer({ status: 304 });
  t.after(() => server.close());

  const result = await fetchModelsDevCatalog('W/"abc"', true, signal, fetch, server.url);
  assert.deepEqual(result, { status: "not-modified" });
  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request.headers["if-none-match"], 'W/"abc"');
  // R18: models.dev requests never carry the Opper Authorization header.
  assert.equal(request.authorization, undefined);
});

test("a 304 without stored contributions retries unconditionally", async (t) => {
  const server = await startMockServer((request) => {
    if (request.headers["if-none-match"] === undefined) {
      return { json: { opper: { models: {} } }, headers: { etag: '"fresh"' } };
    }
    return { status: 304 };
  });
  t.after(() => server.close());

  const result = await fetchModelsDevCatalog('W/"stale"', false, signal, fetch, server.url);
  assert.equal(result.status, "ok");
  assert.equal(result.status === "ok" ? result.etag : undefined, '"fresh"');
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[0].headers["if-none-match"], 'W/"stale"');
  assert.equal(server.requests[1].headers["if-none-match"], undefined);
});

test("models.dev failures are values, not exceptions", async (t) => {
  const down = await startMockServer({ status: 500, text: "down" });
  t.after(() => down.close());
  assert.deepEqual(await fetchModelsDevCatalog(undefined, false, signal, fetch, down.url), {
    status: "failed",
    reason: "HTTP 500",
  });

  const network = async (): Promise<Response> => {
    throw new Error("fetch failed");
  };
  assert.deepEqual(await fetchModelsDevCatalog(undefined, false, signal, network, "http://127.0.0.1:1"), {
    status: "failed",
    reason: "fetch failed",
  });
});

test("a truncated models.dev body is a failure value", async (t) => {
  const server = await startMockServer({ text: "{truncated" });
  t.after(() => server.close());

  const result = await fetchModelsDevCatalog(undefined, false, signal, fetch, server.url);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /JSON/);
});
