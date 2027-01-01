import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  CircuitBreakerManager,
  GuardedEmbeddingProvider,
  MemoryDatabase,
  createEntry,
  hybridSearch,
  initMemoryWorkspace,
  upsertEntryVectors,
} from "../src/core/index.js";
import { McpMemoryService } from "../src/mcp/tools.js";
import {
  EmbeddingProviderError,
  UsageLedger,
  getBeijingYearMonth,
  type EmbeddingBatchResult,
  type EmbeddingProvider,
  type UsageLogEntry,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makeFixedProvider(
  modelId: string,
  dims: number,
  mapFn: (text: string) => Float32Array
): EmbeddingProvider {
  return {
    modelId,
    dimensions: dims,
    async embed(texts: string[]): Promise<EmbeddingBatchResult> {
      return {
        vectors: texts.map(mapFn),
        model: modelId,
        dimensions: dims,
        promptTokens: texts.length * 5,
        totalTokens: texts.length * 5,
        latencyMs: 1,
        batchCount: 1,
      };
    },
  };
}

function makeVec256(seed = 1): Float32Array {
  const v = new Float32Array(256);
  v[0] = seed;
  return v;
}

test("vector-only hit returns hybrid mode without NaN when FTS5 is empty", async () => {
  const ws = makeTempDir("local-mem-hyb1-");
  const config = AppConfigSchema.parse({ embedding: { dimensions: 256 } });
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e = createEntry(paths, {
        type: "decision",
        title: "采用 WAL 模式避免并发锁冲突",
        body: "仅描述 SQLite 并发配置。",
        organized: true,
      });
      db.upsertEntry(e);

      const provider = makeFixedProvider("qwen3.7-text-embedding-flash", 256, () =>
        makeVec256(1)
      );
      await upsertEntryVectors(
        db,
        [
          {
            id: e.frontmatter.id,
            contentHash: e.frontmatter.content_hash,
            title: e.frontmatter.title,
            summary: e.frontmatter.summary,
            body: e.body,
            tags: e.frontmatter.tags,
          },
        ],
        provider
      );

      // Query has zero lexical overlap with the entry
      const res = await hybridSearch(db, config, {
        query: "semantic_only_no_lexical_match",
        embeddingProvider: provider,
      });

      assert.equal(res.meta.mode, "hybrid");
      assert.equal(res.meta.ftsHitCount, 0);
      assert.equal(res.meta.vecHitCount, 1);
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0]?.id, e.frontmatter.id);
      assert.equal(res.items[0]?.organized, true);
      assert.ok(Number.isFinite(res.items[0]!.score) && res.items[0]!.score > 0);
    } finally {
      db.close();
    }
  } finally {
    cleanupDir(ws);
  }
});

test("time decay applies ONLY to progress entries; decisions never decay", async () => {
  const ws = makeTempDir("local-mem-decay-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    const config = AppConfigSchema.parse({});
    try {
      const oldTs = "2020-01-01T00:00:00.000Z";
      const nowMs = Date.parse("2026-12-29T00:00:00.000Z");

      const oldDecision = createEntry(paths, {
        type: "decision",
        title: "alpha_decay_probe",
        body: "alpha_decay_probe old decision",
        now: oldTs,
        organized: true,
      });
      const oldProgress = createEntry(paths, {
        type: "progress",
        title: "alpha_decay_probe",
        body: "alpha_decay_probe old progress",
        now: oldTs,
        organized: false,
      });
      db.upsertEntry(oldDecision);
      db.upsertEntry(oldProgress);

      const res = await hybridSearch(db, config, {
        query: "alpha_decay_probe",
        nowMs,
      });

      assert.equal(res.items.length, 2);
      assert.equal(res.items[0]?.id, oldDecision.frontmatter.id);
      assert.equal(res.items[1]?.id, oldProgress.frontmatter.id);
      // Old progress should hit the 0.75 decay floor relative to equal-rank decision
      const ratio = res.items[1]!.score / res.items[0]!.score;
      assert.ok(ratio < 0.85, `expected progress decay ratio < 0.85, got ${ratio}`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("degrades cleanly to fts_only on dimension mismatch and embedding timeout", async () => {
  const ws = makeTempDir("local-mem-deg-");
  const config256 = AppConfigSchema.parse({ embedding: { dimensions: 256 } });
  const config512 = AppConfigSchema.parse({ embedding: { dimensions: 512 } });
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e = createEntry(paths, {
        type: "gotcha",
        title: "degrade_keyword",
        body: "degrade_keyword body",
        organized: false,
      });
      db.upsertEntry(e);

      const p256 = makeFixedProvider("qwen3.7-text-embedding-flash", 256, () =>
        makeVec256(1)
      );
      await upsertEntryVectors(
        db,
        [
          {
            id: e.frontmatter.id,
            contentHash: e.frontmatter.content_hash,
            title: e.frontmatter.title,
            summary: e.frontmatter.summary,
            body: e.body,
            tags: [],
          },
        ],
        p256
      );

      // Mismatch scenario (256 locked vs 512 configured)
      const p512 = makeFixedProvider("qwen3.7-text-embedding-flash", 512, () => new Float32Array(512));
      const mismatchRes = await hybridSearch(db, config512, {
        query: "degrade_keyword",
        embeddingProvider: p512,
      });
      assert.equal(mismatchRes.meta.mode, "fts_only");
      assert.equal(mismatchRes.meta.degraded, true);
      assert.ok(
        mismatchRes.meta.warnings.some((w) => w.includes("EMBEDDING_CONFIG_MISMATCH"))
      );
      assert.equal(mismatchRes.items.length, 1);

      // Timeout scenario
      const timeoutProvider: EmbeddingProvider = {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 256,
        async embed(): Promise<EmbeddingBatchResult> {
          throw new EmbeddingProviderError("timeout", "timed out after 5000ms");
        },
      };
      const timeoutRes = await hybridSearch(db, config256, {
        query: "degrade_keyword",
        embeddingProvider: timeoutProvider,
      });
      assert.equal(timeoutRes.meta.mode, "fts_only");
      assert.equal(timeoutRes.meta.degraded, true);
      assert.equal(timeoutRes.items.length, 1);
      assert.ok(Number.isFinite(timeoutRes.items[0]!.score));
    } finally {
      db.close();
    }
  } finally {
    cleanupDir(ws);
  }
});

test("progressive disclosure never duplicates expanded IDs in omittedFullIds and respects tokenBudget", async () => {
  const ws = makeTempDir("local-mem-budget-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    const config = AppConfigSchema.parse({
      storage: { maxExpandedFullEntries: 2 },
    });
    try {
      for (let i = 0; i < 6; i++) {
        const e = createEntry(paths, {
          type: "convention",
          title: `budget_item_${i}`,
          body: `budget_item_${i} ` + "detail sentence ".repeat(25),
          organized: i % 2 === 0,
        });
        db.upsertEntry(e);
      }

      const res = await hybridSearch(db, config, {
        query: "budget_item",
        tokenBudget: 350,
      });

      const expandedIds = res.items.filter((c) => c.body !== undefined).map((c) => c.id);
      const itemIds = new Set(res.items.map((c) => c.id));
      for (const id of expandedIds) {
        assert.equal(res.omittedFullIds.includes(id), false);
      }
      for (const id of res.truncatedIds) {
        assert.equal(itemIds.has(id), false);
      }
      assert.ok(res.truncatedIds.length > 0, "expected tight token budget to truncate cards");
      assert.equal(expandedIds.length + res.omittedFullIds.length, res.items.length);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("optional rerankHook reorders top candidates and degrades gracefully on error", async () => {
  const ws = makeTempDir("local-mem-rrk-hook-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    const config = AppConfigSchema.parse({ rerank: { enabled: true } });
    try {
      const e1 = createEntry(paths, { type: "decision", title: "rrk_probe first", body: "rrk_probe", organized: true });
      const e2 = createEntry(paths, { type: "decision", title: "rrk_probe second", body: "rrk_probe", organized: true });
      db.upsertEntry(e1);
      db.upsertEntry(e2);

      const reordered = await hybridSearch(db, config, {
        query: "rrk_probe",
        rerankHook: async ({ candidates }) => ({
          orderedIds: [...candidates]
            .reverse()
            .map((c, idx) => ({ id: c.id, score: 0.9 - idx * 0.1 })),
        }),
      });
      assert.equal(reordered.meta.reranked, true);
      assert.equal(reordered.meta.degraded, false);
      assert.equal(reordered.items[0]?.score, 0.9);

      const failed = await hybridSearch(db, config, {
        query: "rrk_probe",
        rerankHook: async () => {
          throw new Error("rerank timeout");
        },
      });
      assert.equal(failed.meta.reranked, false);
      assert.equal(failed.meta.degraded, true);
      assert.ok(failed.meta.warnings.some((w) => w.includes("Rerank failed")));
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("hybridSearch records query-side embedding usage across ok, timeout, error, and circuit_open without query leakage", async () => {
  const ws = makeTempDir("local-mem-hyb-usage-");
  const config = AppConfigSchema.parse({
    embedding: { dimensions: 256 },
    budget: {
      pricingCnyPer1M: {
        "qwen3.7-text-embedding-flash": {
          inPeak: 0.125,
          inOffPeak: 0.125,
          outPeak: 0,
          outOffPeak: 0,
        },
      },
    },
  });
  const sentinelQuery = "TOP_SECRET_QUERY_BODY_SENTINEL_98765";
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e = createEntry(paths, {
        type: "decision",
        title: "usage_probe_entry",
        body: "Tracks query-side embedding accounting.",
        organized: true,
      });
      db.upsertEntry(e);

      const seedProvider = makeFixedProvider(
        "qwen3.7-text-embedding-flash",
        256,
        () => makeVec256(1)
      );
      await upsertEntryVectors(
        db,
        [
          {
            id: e.frontmatter.id,
            contentHash: e.frontmatter.content_hash,
            title: e.frontmatter.title,
            summary: e.frontmatter.summary,
            body: e.body,
            tags: [],
          },
        ],
        seedProvider
      );

      const ledger = new UsageLedger(paths.logsDir, config);
      const usageFile = path.join(
        paths.logsDir,
        `usage-${getBeijingYearMonth(new Date())}.jsonl`
      );

      // Path 1: ok
      const okProvider: EmbeddingProvider = {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 256,
        async embed(texts: string[]): Promise<EmbeddingBatchResult> {
          return {
            vectors: texts.map(() => makeVec256(1)),
            model: "qwen3.7-text-embedding-flash",
            dimensions: 256,
            promptTokens: 400,
            totalTokens: 400,
            latencyMs: 12,
            batchCount: 1,
          };
        },
      };
      const okRes = await hybridSearch(db, config, {
        query: sentinelQuery,
        embeddingProvider: okProvider,
        usageLedger: ledger,
      });
      assert.equal(okRes.meta.mode, "hybrid");

      const readEntries = (): UsageLogEntry[] =>
        readFileSync(usageFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as UsageLogEntry);

      let rows = readEntries();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.service, "embedding");
      assert.equal(rows[0]!.op, "embed_query");
      assert.equal(rows[0]!.model, "qwen3.7-text-embedding-flash");
      assert.equal(rows[0]!.status, "ok");
      assert.equal(rows[0]!.error_category, null);
      assert.equal(rows[0]!.latency_ms, 12);
      assert.equal(rows[0]!.prompt_tokens, 400);
      assert.equal(rows[0]!.est_cost_cny, 0.00005);
      assert.ok(rows[0]!.pricing_tier === "peak" || rows[0]!.pricing_tier === "off_peak");

      // Path 2: timeout
      const timeoutProvider: EmbeddingProvider = {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 256,
        async embed(): Promise<EmbeddingBatchResult> {
          throw new EmbeddingProviderError("timeout", "timed out after 5000ms");
        },
      };
      const timeoutRes = await hybridSearch(db, config, {
        query: sentinelQuery,
        embeddingProvider: timeoutProvider,
        usageLedger: ledger,
      });
      assert.equal(timeoutRes.meta.mode, "fts_only");
      assert.equal(timeoutRes.meta.degraded, true);

      rows = readEntries();
      assert.equal(rows.length, 2);
      assert.equal(rows[1]!.op, "embed_query");
      assert.equal(rows[1]!.status, "timeout");
      assert.equal(rows[1]!.error_category, "timeout");
      assert.equal(rows[1]!.prompt_tokens, 0);
      assert.equal(rows[1]!.est_cost_cny, 0);

      // Path 3: error (and warning truncation <= 500 chars payload)
      const errorProvider: EmbeddingProvider = {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 256,
        async embed(): Promise<EmbeddingBatchResult> {
          throw new EmbeddingProviderError(
            "retryable_http",
            `HTTP 503: ${"x".repeat(800)}`
          );
        },
      };
      const errorRes = await hybridSearch(db, config, {
        query: sentinelQuery,
        embeddingProvider: errorProvider,
        usageLedger: ledger,
      });
      assert.equal(errorRes.meta.mode, "fts_only");
      assert.equal(errorRes.meta.degraded, true);
      assert.ok(errorRes.meta.warnings[0]!.length <= 560);
      assert.ok(errorRes.meta.warnings[0]!.endsWith("...[truncated]"));

      rows = readEntries();
      assert.equal(rows.length, 3);
      assert.equal(rows[2]!.op, "embed_query");
      assert.equal(rows[2]!.status, "error");
      assert.equal(rows[2]!.error_category, "retryable_http");
      assert.equal(rows[2]!.est_cost_cny, 0);

      // Path 4: circuit_open (both without and with ledger on GuardedEmbeddingProvider -> zero double-count)
      const cb = new CircuitBreakerManager(db, { failureThreshold: 3, cooldownMs: 300_000 });
      for (let i = 0; i < 3; i++) {
        cb.recordFailure("embedding", "retryable_http", "503");
      }
      assert.equal(cb.getState("embedding").state, "OPEN");

      const guardedNoLedger = new GuardedEmbeddingProvider({
        inner: okProvider,
        circuitBreaker: cb,
      });
      await hybridSearch(db, config, {
        query: sentinelQuery,
        embeddingProvider: guardedNoLedger,
        usageLedger: ledger,
      });
      rows = readEntries();
      assert.equal(rows.length, 4);
      assert.equal(rows[3]!.op, "embed_query");
      assert.equal(rows[3]!.status, "circuit_open");
      assert.equal(rows[3]!.error_category, null);
      assert.equal(rows[3]!.latency_ms, 0);
      assert.equal(rows[3]!.est_cost_cny, 0);

      const guardedWithLedger = new GuardedEmbeddingProvider({
        inner: okProvider,
        circuitBreaker: cb,
        usageLedger: ledger,
      });
      await hybridSearch(db, config, {
        query: sentinelQuery,
        embeddingProvider: guardedWithLedger,
        usageLedger: ledger,
      });
      rows = readEntries();
      assert.equal(rows.length, 5);
      assert.equal(rows[4]!.status, "circuit_open");
      assert.equal(rows[4]!.est_cost_cny, 0);

      // Privacy assertions on raw JSONL file
      const rawLog = readFileSync(usageFile, "utf8");
      assert.equal(rawLog.includes(sentinelQuery), false);
      assert.equal(rawLog.includes("apiKey"), false);
      assert.equal(rawLog.includes("DASHSCOPE_API_KEY"), false);

      // Small-budget exceeded warning assertion
      const tightConfig = AppConfigSchema.parse({
        embedding: { dimensions: 256 },
        budget: { dailyMaxCny: 0.00001 },
      });
      const tightSummary = new UsageLedger(paths.logsDir, tightConfig).getSummary({
        scope: "day",
      });
      assert.equal(tightSummary.dailyBudgetExceeded, true);
      assert.ok(tightSummary.warnings.some((w) => w.includes("dailyMaxCny")));
    } finally {
      db.close();
    }

    // memory_status aggregation check
    const mcp = new McpMemoryService({
      env: { ...process.env, DASHSCOPE_API_KEY: "" },
    });
    const statusRes = await mcp.callTool("memory_status", { workspace: ws });
    const dayUsage = statusRes.dayUsage as {
      calls: number;
      promptTokens: number;
      estCostCny: number;
      statusCounts: Record<string, number>;
    };
    const monthUsage = statusRes.monthUsage as {
      calls: number;
      promptTokens: number;
      estCostCny: number;
    };
    assert.equal(dayUsage.calls, 5);
    assert.equal(dayUsage.promptTokens, 400);
    assert.equal(dayUsage.estCostCny, 0.00005);
    assert.equal(dayUsage.statusCounts.ok, 1);
    assert.equal(dayUsage.statusCounts.timeout, 1);
    assert.equal(dayUsage.statusCounts.error, 1);
    assert.equal(dayUsage.statusCounts.circuit_open, 2);
    assert.equal(monthUsage.calls, 5);
    assert.equal(monthUsage.promptTokens, 400);
    assert.equal(monthUsage.estCostCny, 0.00005);
  } finally {
    cleanupDir(ws);
  }
});

test("McpMemoryService memory_search records embed_query once in ok and circuit_open paths and updates memory_status", async () => {
  const ws = makeTempDir("local-mem-mcp-usage-");
  const canaryQuery = "MCP_QUERY_PRIVACY_CANARY_43210";
  const mockKeyLabel = "local-mock-only";

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/compatible-mode/v1/embeddings") {
        const vec = new Array<number>(256).fill(0);
        vec[0] = 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "qwen3.7-text-embedding-flash",
            data: [{ index: 0, embedding: vec }],
            usage: { prompt_tokens: 120, total_tokens: 120 },
          })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const { paths } = initMemoryWorkspace(ws);
    writeFileSync(
      path.join(paths.memoryRoot, "config.json"),
      JSON.stringify({ embedding: { dimensions: 256 } }),
      "utf8"
    );
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e = createEntry(paths, {
        type: "decision",
        title: "mcp_usage_entry",
        body: "Verifies MCP search usage tracking.",
        organized: true,
      });
      db.upsertEntry(e);
      await upsertEntryVectors(
        db,
        [
          {
            id: e.frontmatter.id,
            contentHash: e.frontmatter.content_hash,
            title: e.frontmatter.title,
            summary: e.frontmatter.summary,
            body: e.body,
            tags: [],
          },
        ],
        makeFixedProvider("qwen3.7-text-embedding-flash", 256, () => makeVec256(1))
      );
    } finally {
      db.close();
    }

    const mcp = new McpMemoryService({
      env: {
        ...process.env,
        DASHSCOPE_API_KEY: mockKeyLabel,
        DASHSCOPE_BASE_URL: `http://127.0.0.1:${port}/compatible-mode/v1`,
      },
    });

    const searchRes = (await mcp.callTool("memory_search", {
      workspace: ws,
      query: canaryQuery,
    })) as { meta: { mode: string; degraded: boolean } };
    assert.equal(searchRes.meta.mode, "hybrid");
    assert.equal(searchRes.meta.degraded, false);

    const statusRes = (await mcp.callTool("memory_status", { workspace: ws })) as {
      dayUsage: { calls: number; promptTokens: number; estCostCny: number };
      monthUsage: { calls: number; promptTokens: number; estCostCny: number };
    };
    assert.equal(statusRes.dayUsage.calls, 1);
    assert.equal(statusRes.dayUsage.promptTokens, 120);
    assert.equal(statusRes.dayUsage.estCostCny, 0.000015);
    assert.equal(statusRes.monthUsage.promptTokens, 120);
    assert.equal(statusRes.monthUsage.estCostCny, 0.000015);

    const usageFile = path.join(
      paths.logsDir,
      `usage-${getBeijingYearMonth(new Date())}.jsonl`
    );
    const readRows = (): UsageLogEntry[] =>
      readFileSync(usageFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as UsageLogEntry);

    let rows = readRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.op, "embed_query");
    assert.equal(rows[0]!.status, "ok");
    assert.equal(rows[0]!.prompt_tokens, 120);
    assert.equal(rows[0]!.est_cost_cny, 0.000015);

    const rawAfterOk = readFileSync(usageFile, "utf8");
    assert.equal(rawAfterOk.includes(mockKeyLabel), false);
    assert.equal(rawAfterOk.includes(canaryQuery), false);

    // Trip embedding circuit breaker to OPEN and verify single circuit_open record
    const dbTrip = new MemoryDatabase(paths.dbFile);
    try {
      const cb = new CircuitBreakerManager(dbTrip, {
        failureThreshold: 3,
        cooldownMs: 300_000,
      });
      for (let i = 0; i < 3; i++) {
        cb.recordFailure("embedding", "retryable_http", "503");
      }
    } finally {
      dbTrip.close();
    }

    const searchOpenRes = (await mcp.callTool("memory_search", {
      workspace: ws,
      query: canaryQuery,
    })) as { meta: { mode: string; degraded: boolean } };
    assert.equal(searchOpenRes.meta.mode, "fts_only");
    assert.equal(searchOpenRes.meta.degraded, true);

    rows = readRows();
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.op, "embed_query");
    assert.equal(rows[1]!.status, "circuit_open");
    assert.equal(rows[1]!.est_cost_cny, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(ws);
  }
});
