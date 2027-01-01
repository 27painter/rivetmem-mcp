import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DashScopeEmbeddingClient,
  EmbeddingProviderError,
} from "../src/providers/index.js";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("maps out-of-order data[].index back to original input order", async () => {
  const fetchFn: typeof fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as { input: string[]; dimensions: number };
    assert.equal(req.input.length, 2);
    assert.equal(req.dimensions, 4);
    // Intentionally return reversed index order: [1, 0]
    return makeJsonResponse({
      model: "qwen3.7-text-embedding-flash",
      data: [
        { index: 1, embedding: [0, 1, 0, 0] },
        { index: 0, embedding: [1, 0, 0, 0] },
      ],
      usage: { prompt_tokens: 12, total_tokens: 12 },
    });
  };

  const client = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    batchSize: 10,
    timeoutMs: 5000,
    fetchFn,
  });

  const res = await client.embed(["first", "second"]);
  assert.equal(res.vectors.length, 2);
  assert.deepEqual([...res.vectors[0]!], [1, 0, 0, 0]);
  assert.deepEqual([...res.vectors[1]!], [0, 1, 0, 0]);
  assert.equal(res.promptTokens, 12);
  assert.equal(res.batchCount, 1);
});

test("splits into batches of batchSize with independent per-batch requests", async () => {
  const seenBatchSizes: number[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as { input: string[] };
    seenBatchSizes.push(req.input.length);
    return makeJsonResponse({
      model: "qwen3.7-text-embedding-flash",
      data: req.input.map((_, i) => ({ index: i, embedding: [i, 1, 0, 0] })),
      usage: { prompt_tokens: req.input.length * 3, total_tokens: req.input.length * 3 },
    });
  };

  const client = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    batchSize: 10,
    timeoutMs: 5000,
    fetchFn,
  });

  const inputs = Array.from({ length: 25 }, (_, i) => `item-${i}`);
  const res = await client.embed(inputs);
  assert.deepEqual(seenBatchSizes, [10, 10, 5]);
  assert.equal(res.vectors.length, 25);
  assert.equal(res.batchCount, 3);
  assert.equal(res.promptTokens, 75);
});

test("rejects wrong vector length and non-finite elements (NaN/Infinity) as dimension_mismatch", async () => {
  const badLenClient = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    fetchFn: async () =>
      makeJsonResponse({
        data: [{ index: 0, embedding: [1, 2, 3] }],
      }),
  });
  await assert.rejects(
    () => badLenClient.embed(["x"]),
    (err: unknown) =>
      err instanceof EmbeddingProviderError &&
      err.category === "dimension_mismatch" &&
      err.retryable === false
  );

  // Use raw JSON text containing null/non-number and a non-finite mock via custom Response.text()
  const nanClient = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    fetchFn: async () =>
      makeJsonResponse({
        data: [{ index: 0, embedding: [1, "NaN", 0, 0] }],
      }),
  });
  await assert.rejects(
    () => nanClient.embed(["x"]),
    (err: unknown) =>
      err instanceof EmbeddingProviderError &&
      err.category === "dimension_mismatch"
  );

  const infClient = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    fetchFn: async () =>
      makeJsonResponse({
        data: [{ index: 0, embedding: [1e309, 0, 0, 0] }],
      }),
  });
  // JSON.stringify(1e309) produces null -> still rejected as non-finite/dimension_mismatch
  await assert.rejects(
    () => infClient.embed(["x"]),
    (err: unknown) =>
      err instanceof EmbeddingProviderError &&
      err.category === "dimension_mismatch"
  );
});

test("classifies HTTP 401/403, 400, 429/503, and timeout accurately", async () => {
  const cases: Array<{
    status: number;
    expectedCategory: EmbeddingProviderError["category"];
    expectedRetryable: boolean;
  }> = [
    { status: 401, expectedCategory: "auth", expectedRetryable: false },
    { status: 403, expectedCategory: "auth", expectedRetryable: false },
    { status: 400, expectedCategory: "bad_request", expectedRetryable: false },
    { status: 429, expectedCategory: "retryable_http", expectedRetryable: true },
    { status: 503, expectedCategory: "retryable_http", expectedRetryable: true },
  ];

  for (const c of cases) {
    const client = new DashScopeEmbeddingClient({
      baseUrl: "https://mock.local/compatible-mode/v1",
      apiKey: "test-placeholder",
      modelId: "qwen3.7-text-embedding-flash",
      dimensions: 4,
      fetchFn: async () => makeJsonResponse({ error: "mock" }, c.status),
    });
    await assert.rejects(
      () => client.embed(["x"]),
      (err: unknown) =>
        err instanceof EmbeddingProviderError &&
        err.category === c.expectedCategory &&
        err.httpStatus === c.status &&
        err.retryable === c.expectedRetryable
    );
  }

  // Timeout test using 80ms timeout and 400ms slow mock
  const slowClient = new DashScopeEmbeddingClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    modelId: "qwen3.7-text-embedding-flash",
    dimensions: 4,
    timeoutMs: 80,
    fetchFn: async (_url, init) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(makeJsonResponse({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] })),
          400
        );
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          const abortErr = Object.assign(new Error("aborted"), { name: "TimeoutError" });
          reject(abortErr);
        });
      }),
  });
  await assert.rejects(
    () => slowClient.embed(["slow"]),
    (err: unknown) =>
      err instanceof EmbeddingProviderError &&
      err.category === "timeout" &&
      err.retryable === true
  );
});
