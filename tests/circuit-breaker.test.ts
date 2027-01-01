import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  CircuitBreakerManager,
  CircuitOpenError,
  GuardedChatProvider,
  GuardedEmbeddingProvider,
  MemoryDatabase,
  createEntry,
  hybridSearch,
  initMemoryWorkspace,
  processOrganizeQueue,
  recordDynamicMemory,
  runReconcile,
  upsertEntryVectors,
} from "../src/core/index.js";
import {
  ChatProviderError,
  DashScopeChatClient,
  DashScopeEmbeddingClient,
  DashScopeRerankClient,
  UsageLedger,
  createRerankHook,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSlowFetch(delayMs: number): typeof fetch {
  return (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () => resolve(new Response(JSON.stringify({}), { status: 200 })),
        delayMs
      );
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      });
    });
}

test("AT-05 rules: 400 and HTTP 200 bad JSON never trip breaker; 401/403 opens immediately; HALF_OPEN allows single probe; clock rollback resets", async () => {
  const ws = makeTempDir("local-mem-cb-rules-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    let nowMs = Date.parse("2026-12-29T12:00:00Z");
    const cb = new CircuitBreakerManager(db, {
      failureThreshold: 3,
      cooldownMs: 300_000,
      nowFn: () => nowMs,
    });
    const config = AppConfigSchema.parse({});
    const ledger = new UsageLedger(paths.logsDir, config);

    try {
      // 1. 5x consecutive 400 (bad_request) must NOT open breaker
      for (let i = 0; i < 5; i++) {
        cb.recordFailure("embedding", "bad_request", "too long");
      }
      assert.equal(cb.getState("embedding").state, "CLOSED");
      assert.equal(cb.getState("embedding").consecutiveFailures, 0);

      // 2. 5x consecutive organizer HTTP 200 bad JSON must NOT open llm breaker
      const rec = recordDynamicMemory(paths, db, {
        type: "gotcha",
        title: "bad json no trip",
        body: "keep me",
      });
      const guardedBadJson = new GuardedChatProvider({
        circuitBreaker: cb,
        usageLedger: ledger,
        inner: {
          async complete() {
            return {
              model: config.organizer.model,
              content: "not json at all",
              reasoningContent: "",
              usage: {
                promptTokens: 100,
                cachedTokens: 0,
                cacheCreationTokens: 0,
                completionTokens: 20,
                reasoningTokens: 0,
                totalTokens: 120,
              },
              latencyMs: 5,
              streamed: false,
            };
          },
        },
      });
      await processOrganizeQueue({
        paths,
        db,
        config,
        chatProvider: guardedBadJson,
        usageLedger: ledger,
        nowMs,
      });
      assert.equal(cb.getState("llm").state, "CLOSED");
      for (let i = 0; i < 5; i++) {
        cb.recordFailure("llm", "invalid_response", "bad json");
      }
      assert.equal(cb.getState("llm").state, "CLOSED");

      // 3. Single 401 auth error opens rerank immediately; llm & embedding remain isolated CLOSED
      cb.recordFailure("rerank", "auth", "invalid api key");
      assert.equal(cb.getState("rerank").state, "OPEN");
      assert.equal(cb.getState("llm").state, "CLOSED");
      assert.equal(cb.getState("embedding").state, "CLOSED");

      // 4. Advance fake clock by 5 min -> HALF_OPEN allows strictly 1 probe
      nowMs += 300_000;
      cb.allowRequest("rerank");
      assert.equal(cb.getState("rerank").state, "HALF_OPEN");
      assert.throws(() => cb.allowRequest("rerank"), CircuitOpenError);

      // Probe failure re-opens for another 5 min
      cb.recordFailure("rerank", "retryable_http", "503 still down");
      assert.equal(cb.getState("rerank").state, "OPEN");
      assert.throws(() => cb.allowRequest("rerank"), CircuitOpenError);

      // Advance again and succeed -> CLOSED
      nowMs += 300_000;
      cb.allowRequest("rerank");
      cb.recordSuccess("rerank");
      assert.equal(cb.getState("rerank").state, "CLOSED");

      // 5. Clock rollback protection: cooldown far in the future resets CLOSED
      cb.recordFailure("embedding", "auth", "key revoked");
      assert.equal(cb.getState("embedding").state, "OPEN");
      nowMs -= 10_000_000; // simulate system clock jumped backwards
      cb.allowRequest("embedding"); // must NOT throw, resets to CLOSED
      assert.equal(cb.getState("embedding").state, "CLOSED");

      // Keep rec reference used cleanly
      assert.ok(rec.id.length > 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AT-05 restart persistence, organizer pending deferral (attempts=0), and reconciler circuit_open guard", async () => {
  const ws = makeTempDir("local-mem-cb-restart-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const config = AppConfigSchema.parse({
      embedding: { dimensions: 256 },
    });
    const baseNow = Date.parse("2026-12-29T12:00:00Z");

    // Process 1: open llm and embedding breakers
    const db1 = new MemoryDatabase(paths.dbFile);
    const e1 = createEntry(paths, { type: "decision", title: "cb_restart_probe", body: "restart body", organized: true });
    const e2 = createEntry(paths, { type: "decision", title: "cb_restart_probe_2", body: "second body", organized: true });
    db1.upsertEntry(e1);
    db1.upsertEntry(e2);
    await upsertEntryVectors(
      db1,
      [
        {
          id: e1.frontmatter.id,
          contentHash: e1.frontmatter.content_hash,
          title: e1.frontmatter.title,
          summary: e1.frontmatter.summary,
          body: e1.body,
          tags: [],
        },
      ],
      {
        modelId: config.embedding.modelId,
        dimensions: 256,
        async embed() {
          const v = new Float32Array(256);
          v[0] = 1;
          return { vectors: [v], model: config.embedding.modelId, dimensions: 256, promptTokens: 5, totalTokens: 5, latencyMs: 1, batchCount: 1 };
        },
      }
    );
    const cb1 = new CircuitBreakerManager(db1, { nowFn: () => baseNow });
    for (let i = 0; i < 3; i++) {
      cb1.recordFailure("embedding", "retryable_http", "503");
      cb1.recordFailure("llm", "retryable_http", "503");
    }
    assert.equal(cb1.getState("embedding").state, "OPEN");
    assert.equal(cb1.getState("llm").state, "OPEN");
    db1.close();

    // Process 2: reopen fresh DB & CircuitBreakerManager
    const db2 = new MemoryDatabase(paths.dbFile);
    const cb2 = new CircuitBreakerManager(db2, { nowFn: () => baseNow + 10_000 });
    const ledger = new UsageLedger(paths.logsDir, config);
    try {
      let netCalls = 0;
      const guardedEmb = new GuardedEmbeddingProvider({
        circuitBreaker: cb2,
        usageLedger: ledger,
        inner: {
          modelId: config.embedding.modelId,
          dimensions: 256,
          async embed() {
            netCalls += 1;
            throw new Error("should never be called");
          },
        },
      });
      const hyb = await hybridSearch(db2, config, {
        query: "cb_restart_probe",
        embeddingProvider: guardedEmb,
      });
      assert.equal(netCalls, 0);
      assert.equal(hyb.meta.mode, "fts_only");
      assert.equal(hyb.meta.degraded, true);
      assert.ok(hyb.meta.latencyMs < 50);

      // Organizer under OPEN llm circuit keeps job pending with attempts=0 and next_retry_at=cooldown_until
      const rec = recordDynamicMemory(paths, db2, {
        type: "gotcha",
        title: "deferred_job_probe",
        body: "should stay pending",
      });
      const guardedChat = new GuardedChatProvider({
        circuitBreaker: cb2,
        usageLedger: ledger,
        inner: {
          async complete() {
            netCalls += 1;
            throw new ChatProviderError("network", "should never be called");
          },
        },
      });
      const orgRes = await processOrganizeQueue({
        paths,
        db: db2,
        config,
        chatProvider: guardedChat,
        usageLedger: ledger,
        nowMs: baseNow + 10_000,
      });
      assert.equal(netCalls, 0);
      assert.equal(orgRes.deferred, 1);
      const jobRow = db2.raw
        .prepare("SELECT status, attempts, next_retry_at FROM inbox_jobs WHERE job_id = ?")
        .get(rec.jobId) as { status: string; attempts: number; next_retry_at: string | null };
      assert.equal(jobRow.status, "pending");
      assert.equal(jobRow.attempts, 0);
      assert.equal(jobRow.next_retry_at, cb2.getState("llm").cooldownUntil);

      // Reconciler is also blocked by OPEN llm circuit with 0 network calls
      await assert.rejects(
        () =>
          runReconcile({
            paths,
            db: db2,
            config,
            chatProvider: guardedChat,
            usageLedger: ledger,
            dryRun: true,
          }),
        CircuitOpenError
      );
      assert.equal(netCalls, 0);

      const skippedLogs = ledger
        .readMonthEntries(new Date())
        .filter((l) => l.status === "circuit_open");
      assert.ok(skippedLogs.length >= 3);
      assert.ok(skippedLogs.every((l) => l.est_cost_cny === 0));
    } finally {
      db2.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AT-05 dynamic serviceTimeout+1000ms timeouts trip all 3 services (embedding 5s, rerank 5s, organizer 12s) independently", async () => {
  const ws = makeTempDir("local-mem-cb-timeout-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    const config = AppConfigSchema.parse({
      organizer: { timeoutMs: 12000 },
      embedding: { timeoutMs: 5000, dimensions: 256 },
      rerank: { timeoutMs: 5000 },
    });
    const cb = new CircuitBreakerManager(db, {
      failureThreshold: 3,
      cooldownMs: 300_000,
    });
    const ledger = new UsageLedger(paths.logsDir, config);

    try {
      const embClient = new GuardedEmbeddingProvider({
        circuitBreaker: cb,
        usageLedger: ledger,
        inner: new DashScopeEmbeddingClient({
          baseUrl: "https://mock.local/compatible-mode/v1",
          apiKey: "test-placeholder",
          modelId: config.embedding.modelId,
          dimensions: 256,
          timeoutMs: config.embedding.timeoutMs,
          fetchFn: makeSlowFetch(config.embedding.timeoutMs + 1000),
        }),
      });

      const rerankClient = new DashScopeRerankClient({
        url: "https://mock.local/compatible-api/v1/reranks",
        protocol: "dashscope-compatible",
        apiKey: "test-placeholder",
        model: config.rerank.model,
        timeoutMs: config.rerank.timeoutMs,
        fetchFn: makeSlowFetch(config.rerank.timeoutMs + 1000),
      });
      const rerankHook = createRerankHook({
        provider: rerankClient,
        circuitBreaker: cb,
        usageLedger: ledger,
      });

      const chatClient = new GuardedChatProvider({
        circuitBreaker: cb,
        usageLedger: ledger,
        inner: new DashScopeChatClient({
          baseUrl: "https://mock.local/compatible-mode/v1",
          apiKey: "test-placeholder",
          defaultTimeoutMs: config.organizer.timeoutMs,
          fetchFn: makeSlowFetch(config.organizer.timeoutMs + 1000),
        }),
      });

      // Run 3 services concurrently to verify exact real timeouts without stacking delays sequentially.
      const runThreeTimeouts = async (
        name: string,
        serviceTimeout: number,
        fn: () => Promise<unknown>
      ): Promise<void> => {
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          await assert.rejects(fn);
          const elapsed = performance.now() - t0;
          assert.ok(
            elapsed <= serviceTimeout + 500,
            `${name} attempt ${i + 1} took ${elapsed.toFixed(0)}ms > ${serviceTimeout + 500}ms`
          );
        }
      };

      await Promise.all([
        runThreeTimeouts("embedding", config.embedding.timeoutMs, () =>
          embClient.embed(["slow"])
        ),
        runThreeTimeouts("rerank", config.rerank.timeoutMs, () =>
          rerankHook({
            query: "q",
            candidates: [{ id: "1", document: "d", score: 1 }],
            topN: 1,
          })
        ),
        runThreeTimeouts("organizer", config.organizer.timeoutMs, () =>
          chatClient.complete({
            model: config.organizer.model,
            messages: [{ role: "user", content: "slow" }],
            enableThinking: false,
            maxTokens: 100,
            timeoutMs: config.organizer.timeoutMs,
          })
        ),
      ]);

      assert.equal(cb.getState("embedding").state, "OPEN");
      assert.equal(cb.getState("rerank").state, "OPEN");
      assert.equal(cb.getState("llm").state, "OPEN");
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
