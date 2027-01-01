import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  CircuitBreakerManager,
  MemoryDatabase,
  createEntry,
  hybridSearch,
  initMemoryWorkspace,
} from "../src/core/index.js";
import {
  DashScopeRerankClient,
  RerankProviderError,
  UsageLedger,
  createRerankHook,
  validateRerankUrlProtocol,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("dual-protocol parity (dashscope-compatible vs dashscope-native) and URL validation", async () => {
  assert.equal(
    validateRerankUrlProtocol(
      "https://dashscope.aliyuncs.com/compatible-mode/v1/reranks",
      "dashscope-compatible"
    ).ok,
    false
  );
  assert.equal(
    validateRerankUrlProtocol(
      "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank",
      "dashscope-compatible"
    ).ok,
    false
  );
  assert.equal(
    validateRerankUrlProtocol(
      "https://dashscope.aliyuncs.com/compatible-api/v1/reranks",
      "dashscope-native"
    ).ok,
    false
  );
  assert.equal(
    validateRerankUrlProtocol(
      "https://dashscope.aliyuncs.com/compatible-api/v1/reranks",
      "dashscope-compatible"
    ).ok,
    true
  );

  assert.throws(
    () =>
      new DashScopeRerankClient({
        url: "https://dashscope.aliyuncs.com/compatible-mode/v1/reranks",
        protocol: "dashscope-compatible",
        apiKey: "test-placeholder",
        model: "qwen3.7-text-rerank",
      }),
    RerankProviderError
  );

  let compatBody: Record<string, unknown> = {};
  const compat = new DashScopeRerankClient({
    url: "https://mock.local/compatible-api/v1/reranks",
    protocol: "dashscope-compatible",
    apiKey: "test-placeholder",
    model: "qwen3.7-text-rerank",
    fetchFn: async (_url, init) => {
      compatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          object: "list",
          model: "qwen3.7-text-rerank",
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.23 },
          ],
          usage: { total_tokens: 48 },
        }),
        { status: 200 }
      );
    },
  });

  let nativeBody: Record<string, unknown> = {};
  const native = new DashScopeRerankClient({
    url: "https://mock.local/api/v1/services/rerank/text-rerank/text-rerank",
    protocol: "dashscope-native",
    apiKey: "test-placeholder",
    model: "qwen3.7-text-rerank",
    fetchFn: async (_url, init) => {
      nativeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: {
            results: [
              { index: 0, relevance_score: 0.23 },
              { index: 1, relevance_score: 0.91 },
            ],
          },
          usage: { total_tokens: 48 },
        }),
        { status: 200 }
      );
    },
  });

  const cRes = await compat.rerank({ query: "q", documents: ["d0", "d1"], topN: 2 });
  const nRes = await native.rerank({ query: "q", documents: ["d0", "d1"], topN: 2 });

  assert.equal(compatBody.return_documents, false);
  assert.deepEqual(
    (nativeBody.parameters as Record<string, unknown>).return_documents,
    false
  );
  assert.deepEqual(cRes.results, nRes.results);
  assert.equal(cRes.results[0]?.index, 1);
  assert.equal(cRes.totalTokens, 48);
  assert.equal(nRes.totalTokens, 48);
});

test("clips documents to maxDocChars, drops tail docs on total token guard, and validates indices/scores", async () => {
  let sentDocs: string[] = [];
  const client = new DashScopeRerankClient({
    url: "https://mock.local/compatible-api/v1/reranks",
    protocol: "dashscope-compatible",
    apiKey: "test-placeholder",
    model: "qwen3.7-text-rerank",
    maxDocChars: 400,
    maxTotalTokens: 600,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { documents: string[] };
      sentDocs = body.documents;
      return new Response(
        JSON.stringify({
          results: body.documents.map((_, i) => ({
            index: i,
            relevance_score: 1 / (i + 1),
          })),
          usage: { total_tokens: 100 },
        }),
        { status: 200 }
      );
    },
  });

  const res = await client.rerank({
    query: "a".repeat(200), // ~50 tokens
    documents: Array.from({ length: 10 }, () => "x".repeat(1200)), // clipped to 400 (~100 tokens each)
  });

  assert.ok(sentDocs.length < 10, "expected total token guard to drop tail docs");
  assert.ok(res.droppedDocCount > 0);
  assert.ok(sentDocs.every((d) => d.length <= 400));

  // Invalid index / duplicate index / NaN score rejection
  for (const badResults of [
    [{ index: 99, relevance_score: 0.5 }],
    [
      { index: 0, relevance_score: 0.5 },
      { index: 0, relevance_score: 0.4 },
    ],
    [{ index: 0, relevance_score: "not-a-number" }],
  ]) {
    const badClient = new DashScopeRerankClient({
      url: "https://mock.local/compatible-api/v1/reranks",
      protocol: "dashscope-compatible",
      apiKey: "test-placeholder",
      model: "qwen3.7-text-rerank",
      fetchFn: async () =>
        new Response(JSON.stringify({ results: badResults }), { status: 200 }),
    });
    await assert.rejects(
      () => badClient.rerank({ query: "q", documents: ["d0"] }),
      (err: unknown) =>
        err instanceof RerankProviderError && err.category === "invalid_response"
    );
  }
});

test("hybridSearch respects rerank.enabled:false, reorders when enabled, records usage, and falls back to RRF on error", async () => {
  const ws = makeTempDir("local-mem-rrk-int-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e1 = createEntry(paths, { type: "decision", title: "rrk_item alpha", body: "rrk_item body A", organized: true });
      const e2 = createEntry(paths, { type: "decision", title: "rrk_item beta", body: "rrk_item body B", organized: true });
      db.upsertEntry(e1);
      db.upsertEntry(e2);

      const defaultCfg = AppConfigSchema.parse({});
      assert.equal(defaultCfg.rerank.enabled, false);
      let calls = 0;
      const client = new DashScopeRerankClient({
        url: "https://mock.local/compatible-api/v1/reranks",
        protocol: "dashscope-compatible",
        apiKey: "test-placeholder",
        model: "qwen3.7-text-rerank",
        fetchFn: async () => {
          calls += 1;
          return new Response(
            JSON.stringify({
              model: "qwen3.7-text-rerank",
              results: [
                { index: 1, relevance_score: 0.95 },
                { index: 0, relevance_score: 0.12 },
              ],
              usage: { total_tokens: 55 },
            }),
            { status: 200 }
          );
        },
      });
      const ledger = new UsageLedger(paths.logsDir, defaultCfg);
      const cb = new CircuitBreakerManager(db);
      const hook = createRerankHook({ provider: client, circuitBreaker: cb, usageLedger: ledger });

      // Disabled by default -> 0 HTTP calls
      const offRes = await hybridSearch(db, defaultCfg, { query: "rrk_item", rerankHook: hook });
      assert.equal(calls, 0);
      assert.equal(offRes.meta.reranked, false);

      // Enabled -> reorders and logs usage
      const onCfg = AppConfigSchema.parse({ rerank: { enabled: true } });
      const onRes = await hybridSearch(db, onCfg, { query: "rrk_item", rerankHook: hook });
      assert.equal(calls, 1);
      assert.equal(onRes.meta.reranked, true);
      assert.equal(onRes.items[0]?.score, 0.95);
      const logged = ledger.readMonthEntries(new Date());
      assert.ok(logged.some((l) => l.service === "rerank" && l.status === "ok" && l.prompt_tokens === 55));

      // Failing rerank falls back cleanly to RRF order
      const failClient = new DashScopeRerankClient({
        url: "https://mock.local/compatible-api/v1/reranks",
        protocol: "dashscope-compatible",
        apiKey: "test-placeholder",
        model: "qwen3.7-text-rerank",
        fetchFn: async () => new Response("server down", { status: 503 }),
      });
      const failHook = createRerankHook({ provider: failClient, circuitBreaker: cb, usageLedger: ledger });
      const failRes = await hybridSearch(db, onCfg, { query: "rrk_item", rerankHook: failHook });
      assert.equal(failRes.meta.reranked, false);
      assert.equal(failRes.meta.degraded, true);
      assert.ok(failRes.meta.warnings.some((w) => w.includes("Rerank failed")));
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
