import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  MemoryDatabase,
  createEntry,
  enqueueInboxJob,
  findSimilarCandidates,
  initMemoryWorkspace,
  processOrganizeQueue,
  recordDynamicMemory,
  recoverStaleRunningJobs,
} from "../src/core/index.js";
import {
  UsageLedger,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type ChatProvider,
  type EmbeddingProvider,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeChatReply(content: string): ChatCompletionResult {
  return {
    model: "deepseek-v4.1-flash-1214",
    content,
    reasoningContent: "",
    usage: {
      promptTokens: 1500,
      cachedTokens: 1100,
      cacheCreationTokens: 0,
      completionTokens: 120,
      reasoningTokens: 0,
      totalTokens: 1620,
    },
    latencyMs: 50,
    streamed: false,
  };
}

test("recoverStaleRunningJobs resets only jobs exceeding max(timeoutMs*3, 60000ms)", () => {
  const ws = makeTempDir("local-mem-stale-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const nowMs = Date.parse("2026-12-29T12:00:00Z");
      const oldJob = enqueueInboxJob(db, { rawEventId: "r1", entryId: "e1", kind: "organize" });
      const freshJob = enqueueInboxJob(db, { rawEventId: "r2", entryId: "e2", kind: "organize" });

      // timeoutMs = 12000 -> threshold = max(36000, 60000) = 60000ms
      db.raw
        .prepare("UPDATE inbox_jobs SET status = 'running', updated_at = ? WHERE job_id = ?")
        .run(new Date(nowMs - 65_000).toISOString(), oldJob);
      db.raw
        .prepare("UPDATE inbox_jobs SET status = 'running', updated_at = ? WHERE job_id = ?")
        .run(new Date(nowMs - 10_000).toISOString(), freshJob);

      const rec = recoverStaleRunningJobs(db, 12000, nowMs);
      assert.equal(rec.staleThresholdMs, 60000);
      assert.deepEqual(rec.recoveredJobIds, [oldJob]);

      const oldStatus = db.raw
        .prepare("SELECT status FROM inbox_jobs WHERE job_id = ?")
        .get(oldJob) as { status: string };
      const freshStatus = db.raw
        .prepare("SELECT status FROM inbox_jobs WHERE job_id = ?")
        .get(freshJob) as { status: string };
      assert.equal(oldStatus.status, "pending");
      assert.equal(freshStatus.status, "running");
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("organizer covers self-exclusion, ADD/UPDATE/SUPERSEDE/NOOP, pinned immutability, and embedding error resilience", async () => {
  const ws = makeTempDir("local-mem-org-");
  const config = AppConfigSchema.parse({
    embedding: { enabled: true, dimensions: 256 },
  });
  try {
    const { paths } = initMemoryWorkspace(ws);
    const specBefore = readFileSync(paths.specFile, "utf8");
    const redlinesBefore = readFileSync(paths.redlinesFile, "utf8");

    const db = new MemoryDatabase(paths.dbFile);
    const ledger = new UsageLedger(paths.logsDir, config);
    try {
      // Seed an existing active decision
      const oldDec = createEntry(paths, {
        type: "decision",
        title: "vector_store_choice sqlite-vec",
        body: "Initially proposed sqlite-vec native extension.",
        scope: ["src/core/vectors.ts"],
        organized: true,
      });
      db.upsertEntry(oldDec);

      // 1. ADD with broken embedding provider -> organize still succeeds!
      const recAdd = recordDynamicMemory(paths, db, {
        type: "convention",
        title: "unique_convention_env",
        body: "Read DASHSCOPE_API_KEY from env only.",
        scope: ["src/config/loader.ts"],
      });
      assert.equal(findSimilarCandidates(db, db.getEntryById(recAdd.id)!).some((c) => c.id === recAdd.id), false);

      const failingEmbed: EmbeddingProvider = {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 256,
        async embed() {
          throw new Error("simulated offline embedding");
        },
      };

      const addRes = await processOrganizeQueue({
        paths,
        db,
        config,
        embeddingProvider: failingEmbed,
        usageLedger: ledger,
        chatProvider: {
          async complete() {
            return makeChatReply(
              '```json\n{"action":"ADD","target_id":null,"reason":"新主题","normalized":{"title":"从环境变量读取密钥","summary":"仅通过 DASHSCOPE_API_KEY 读取。","tags":["security"],"scope":["src/config/loader.ts"],"key_facts":["DASHSCOPE_API_KEY"]}}\n```'
            );
          },
        },
      });
      assert.equal(addRes.done, 1);
      assert.equal(addRes.outcomes[0]?.action, "ADD");
      assert.ok(addRes.outcomes[0]!.warnings.some((w) => w.includes("Embedding skipped")));
      assert.equal(db.getEntryById(recAdd.id)?.organized, true);

      // 2. NOOP archives provisional entry and links target_id
      const recNoop = recordDynamicMemory(paths, db, {
        type: "decision",
        title: "vector_store_choice sqlite-vec duplicate",
        body: "Duplicate statement of sqlite-vec.",
        scope: ["src/core/vectors.ts"],
      });
      const noopRes = await processOrganizeQueue({
        paths,
        db,
        config,
        usageLedger: ledger,
        chatProvider: {
          async complete(req: ChatCompletionRequest) {
            // Confirm provisional itself is NOT present in candidates sent to LLM
            const userMsg = req.messages[1]!.content;
            assert.equal(userMsg.includes(`- id: ${recNoop.id}`), false);
            return makeChatReply(
              JSON.stringify({
                action: "NOOP",
                target_id: oldDec.frontmatter.id,
                reason: "完全重复",
                normalized: {
                  title: "vector_store_choice sqlite-vec",
                  summary: "重复",
                  tags: [],
                  scope: ["src/core/vectors.ts"],
                  key_facts: [],
                },
              })
            );
          },
        },
      });
      assert.equal(noopRes.outcomes[0]?.action, "NOOP");
      const noopRow = db.getEntryById(recNoop.id)!;
      assert.equal(noopRow.status, "archived");
      assert.equal(noopRow.organized, true);
      assert.ok(noopRow.relations.related_ids.includes(oldDec.frontmatter.id));

      // 3. UPDATE merges into target and archives provisional entry
      const recUpd = recordDynamicMemory(paths, db, {
        type: "decision",
        title: "vector_store_choice note",
        body: "Added Windows build note for sqlite-vec.",
        scope: ["src/core/vectors.ts"],
      });
      await processOrganizeQueue({
        paths,
        db,
        config,
        chatProvider: {
          async complete() {
            return makeChatReply(
              JSON.stringify({
                action: "UPDATE",
                target_id: oldDec.frontmatter.id,
                reason: "补充说明",
                normalized: {
                  title: "vector_store_choice sqlite-vec (with note)",
                  summary: "补充 Windows 编译注记。",
                  tags: ["windows"],
                  scope: ["src/core/vectors.ts"],
                  key_facts: ["Windows note"],
                },
              })
            );
          },
        },
      });
      assert.equal(db.getEntryById(recUpd.id)?.status, "archived");
      assert.equal(db.getEntryById(recUpd.id)?.organized, true);
      assert.ok(db.getEntryById(oldDec.frontmatter.id)?.body.includes("Windows build note"));

      // 4. SUPERSEDE keeps old file on disk and sets superseded chain
      const recSup = recordDynamicMemory(paths, db, {
        type: "decision",
        title: "vector_store_choice Float32Array BLOB",
        body: "Replace sqlite-vec with pure JS Float32Array BLOB cosine scan.",
        scope: ["src/core/vectors.ts"],
      });
      await processOrganizeQueue({
        paths,
        db,
        config,
        chatProvider: {
          async complete() {
            return makeChatReply(
              JSON.stringify({
                action: "SUPERSEDE",
                target_id: oldDec.frontmatter.id,
                reason: "方案替换",
                normalized: {
                  title: "改为 Float32Array BLOB 余弦扫描",
                  summary: "弃用 sqlite-vec，使用纯 JS Float32Array 扫描。",
                  tags: ["vector"],
                  scope: ["src/core/vectors.ts"],
                  key_facts: ["1024 dims"],
                },
              })
            );
          },
        },
      });
      assert.ok(existsSync(oldDec.absPath));
      const oldAfter = db.getEntryById(oldDec.frontmatter.id)!;
      const newAfter = db.getEntryById(recSup.id)!;
      assert.equal(oldAfter.status, "superseded");
      assert.equal(oldAfter.relations.superseded_by, recSup.id);
      assert.equal(newAfter.status, "active");
      assert.equal(newAfter.organized, true);
      assert.equal(newAfter.relations.supersedes, oldDec.frontmatter.id);

      // Pinned files MUST remain byte-identical
      assert.equal(readFileSync(paths.specFile, "utf8"), specBefore);
      assert.equal(readFileSync(paths.redlinesFile, "utf8"), redlinesBefore);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("JSON 2x failure triggers exactly 1 repair retry and degrades safely without data loss", async () => {
  const ws = makeTempDir("local-mem-jsonfail-");
  const config = AppConfigSchema.parse({
    organizer: { jsonRetryAttempts: 1, timeoutMs: 12000 },
  });
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    const ledger = new UsageLedger(paths.logsDir, config);
    try {
      const rec = recordDynamicMemory(paths, db, {
        type: "gotcha",
        title: "bad_json_fallback_probe",
        body: "Keep this body intact even when LLM emits broken JSON.",
      });

      const seenRequests: ChatCompletionRequest[] = [];
      const badChat: ChatProvider = {
        async complete(req) {
          seenRequests.push(req);
          return makeChatReply("not valid json ".repeat(60));
        },
      };

      const res = await processOrganizeQueue({
        paths,
        db,
        config,
        chatProvider: badChat,
        usageLedger: ledger,
      });

      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0]?.enableThinking, false);
      assert.equal(seenRequests[1]?.enableThinking, false);
      assert.equal(seenRequests[0]?.timeoutMs, 12000);
      assert.equal(seenRequests[1]?.timeoutMs, 12000);

      assert.equal(res.degraded, 1);
      assert.equal(res.done, 0);

      const entry = db.getEntryById(rec.id)!;
      assert.equal(entry.status, "active");
      assert.equal(entry.organized, false);
      assert.ok(entry.body.includes("Keep this body intact"));

      const job = db.raw
        .prepare("SELECT status, last_error FROM inbox_jobs WHERE job_id = ?")
        .get(rec.jobId) as { status: string; last_error: string };
      assert.equal(job.status, "degraded");
      assert.ok(job.last_error.length <= 515); // 500 + "...[truncated]"
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
