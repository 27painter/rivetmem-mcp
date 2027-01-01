import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { test } from "node:test";
import {
  EmbeddingConfigMismatchError,
  META_EMBEDDING_DIM_KEY,
  META_EMBEDDING_MODEL_KEY,
  MemoryDatabase,
  VectorBlobCorruptError,
  checkEmbeddingLock,
  cosineSimilarity,
  createEntry,
  decodeFloat32Vector,
  encodeFloat32Vector,
  executeReindexForce,
  initMemoryWorkspace,
  planReindex,
  rebuildIndexFromMarkdown,
  searchVectors,
  updateEntryFile,
  upsertEntryVectors,
} from "../src/core/index.js";
import type { EmbeddingBatchResult, EmbeddingProvider } from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

import path from "node:path";

function makeMockProvider(
  modelId: string,
  dimensions: number,
  vecFactory: (text: string, idx: number) => Float32Array,
  opts: { failOnCall?: number } = {}
): EmbeddingProvider & { calls: number } {
  const provider = {
    modelId,
    dimensions,
    calls: 0,
    async embed(texts: string[]): Promise<EmbeddingBatchResult> {
      provider.calls += 1;
      if (opts.failOnCall && provider.calls === opts.failOnCall) {
        throw new Error("Simulated mid-flight embedding failure");
      }
      const vectors = texts.map((t, i) => vecFactory(t, i));
      return {
        vectors,
        model: modelId,
        dimensions,
        promptTokens: texts.length * 10,
        totalTokens: texts.length * 10,
        latencyMs: 1,
        batchCount: Math.max(1, Math.ceil(texts.length / 10)),
      };
    },
  };
  return provider;
}

function unitVec4(a: number, b: number, c: number, d: number): Float32Array {
  return new Float32Array([a, b, c, d]);
}

test("decodeFloat32Vector handles unaligned byteOffset safely and rejects corrupt byteLength", () => {
  const src = new Float32Array([1.5, -2.25, 3.75, 0.5]);
  const encoded = encodeFloat32Vector(src, 4);

  // Place bytes at byteOffset = 1 inside a larger buffer (unaligned for Float32Array!)
  const unalignedParent = new Uint8Array(encoded.byteLength + 3);
  unalignedParent.set(encoded, 1);
  const unalignedView = unalignedParent.subarray(1, 1 + encoded.byteLength);
  assert.equal(unalignedView.byteOffset % 4, 1);

  const decoded = decodeFloat32Vector(unalignedView, 4);
  assert.deepEqual([...decoded], [1.5, -2.25, 3.75, 0.5]);

  assert.throws(
    () => decodeFloat32Vector(new Uint8Array(12), 4),
    VectorBlobCorruptError
  );

  // Zero-vector cosine similarity must return 0, never NaN
  const zero = new Float32Array([0, 0, 0, 0]);
  assert.equal(cosineSimilarity(zero, src), 0);
  assert.equal(Number.isNaN(cosineSimilarity(zero, zero)), false);
});

test("first-lock timing, content_hash skip, rebuild preserves matching vectors, and mismatch blocks writes", async () => {
  const ws = makeTempDir("local-mem-vec-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      // Offline initialization must stay unlocked
      const initialLock = checkEmbeddingLock(db, "qwen3.7-text-embedding-flash", 4);
      assert.equal(initialLock.status, "unlocked");
      assert.equal(initialLock.vectorCount, 0);

      const e1 = createEntry(paths, {
        type: "decision",
        title: "Keep vector across rebuild",
        body: "unchanged content",
        organized: true,
      });
      const e2 = createEntry(paths, {
        type: "gotcha",
        title: "Modified entry invalidates vector match",
        body: "original content",
        organized: false,
      });
      db.upsertEntry(e1);
      db.upsertEntry(e2);

      const p4 = makeMockProvider("qwen3.7-text-embedding-flash", 4, (_t, idx) =>
        idx === 0 ? unitVec4(1, 0, 0, 0) : unitVec4(0, 1, 0, 0)
      );

      // First write locks index_meta
      const first = await upsertEntryVectors(
        db,
        [
          {
            id: e1.frontmatter.id,
            contentHash: e1.frontmatter.content_hash,
            title: e1.frontmatter.title,
            summary: e1.frontmatter.summary,
            body: e1.body,
            tags: e1.frontmatter.tags,
          },
          {
            id: e2.frontmatter.id,
            contentHash: e2.frontmatter.content_hash,
            title: e2.frontmatter.title,
            summary: e2.frontmatter.summary,
            body: e2.body,
            tags: e2.frontmatter.tags,
          },
        ],
        p4
      );
      assert.equal(first.lockedNow, true);
      assert.equal(first.embedded, 2);
      assert.equal(p4.calls, 1);
      assert.equal(db.getMeta(META_EMBEDDING_MODEL_KEY), "qwen3.7-text-embedding-flash");
      assert.equal(db.getMeta(META_EMBEDDING_DIM_KEY), "4");

      // Re-running with unchanged content_hash skips all entries (0 provider calls)
      const second = await upsertEntryVectors(
        db,
        [
          {
            id: e1.frontmatter.id,
            contentHash: e1.frontmatter.content_hash,
            title: e1.frontmatter.title,
            summary: e1.frontmatter.summary,
            body: e1.body,
            tags: e1.frontmatter.tags,
          },
        ],
        p4
      );
      assert.equal(second.embedded, 0);
      assert.equal(second.skipped, 1);
      assert.equal(p4.calls, 1);

      // Edit e2 on disk, keep e1 untouched, then run rebuildIndexFromMarkdown
      updateEntryFile(paths, e2, {
        body: "changed content so old vector hash is stale",
      });
      rebuildIndexFromMarkdown(paths, db);

      // Both vector rows survive CASCADE because rebuild uses diff-based upsert
      const vecCountAfterRebuild = db.raw
        .prepare("SELECT COUNT(*) AS cnt FROM memory_vectors")
        .get() as { cnt: number };
      assert.equal(vecCountAfterRebuild.cnt, 2);

      // Searching matches e1 (matching content_hash) and excludes stale e2
      const hits = searchVectors(db, unitVec4(0.8, 0.6, 0, 0), {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: 4,
        topK: 5,
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.entry.id, e1.frontmatter.id);

      // Dimension mismatch blocks writes and preserves old table
      const p8 = makeMockProvider("qwen3.7-text-embedding-flash", 8, () => new Float32Array(8));
      const mismatchLock = checkEmbeddingLock(db, "qwen3.7-text-embedding-flash", 8);
      assert.equal(mismatchLock.status, "mismatch");
      await assert.rejects(
        () =>
          upsertEntryVectors(
            db,
            [
              {
                id: e1.frontmatter.id,
                contentHash: "sha256:new",
                title: "t",
                summary: "s",
                body: "b",
                tags: [],
              },
            ],
            p8
          ),
        EmbeddingConfigMismatchError
      );
      assert.equal(p8.calls, 0);
      assert.equal(db.getMeta(META_EMBEDDING_DIM_KEY), "4");
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reindex --dry-run is zero-write/zero-network, --force rolls back on failure, and swaps atomically on success", async () => {
  const ws = makeTempDir("local-mem-reindex-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const e1 = createEntry(paths, { type: "decision", title: "Alpha", body: "alpha body", organized: true });
      const e2 = createEntry(paths, { type: "gotcha", title: "Beta", body: "beta body", organized: false });
      db.upsertEntry(e1);
      db.upsertEntry(e2);

      // Seed 4-dim vectors
      const p4 = makeMockProvider("model-v1", 4, () => unitVec4(1, 0, 0, 0));
      await upsertEntryVectors(
        db,
        [e1, e2].map((e) => ({
          id: e.frontmatter.id,
          contentHash: e.frontmatter.content_hash,
          title: e.frontmatter.title,
          summary: e.frontmatter.summary,
          body: e.body,
          tags: e.frontmatter.tags,
        })),
        p4
      );

      // Dry-run plan (zero network, zero mutation)
      const plan = planReindex(db, "model-v2", 8);
      assert.equal(plan.dryRun, true);
      assert.equal(plan.previousModelId, "model-v1");
      assert.equal(plan.previousDimensions, 4);
      assert.equal(plan.targetModelId, "model-v2");
      assert.equal(plan.targetDimensions, 8);
      assert.equal(plan.existingVectorCount, 2);
      assert.equal(plan.entryCount, 2);
      assert.ok(plan.estimatedTokens > 0);

      // Mid-flight failure leaves old 4-dim table & meta untouched
      const failingProvider = makeMockProvider("model-v2", 8, () => new Float32Array(8), {
        failOnCall: 1,
      });
      await assert.rejects(() => executeReindexForce(db, failingProvider));
      assert.equal(db.getMeta(META_EMBEDDING_MODEL_KEY), "model-v1");
      assert.equal(db.getMeta(META_EMBEDDING_DIM_KEY), "4");
      const oldDims = db.raw
        .prepare("SELECT DISTINCT dimensions FROM memory_vectors")
        .all() as Array<{ dimensions: number }>;
      assert.deepEqual(oldDims.map((r) => r.dimensions), [4]);

      // Success swaps atomically to model-v2 / 8-dim
      const p8 = makeMockProvider(
        "model-v2",
        8,
        () => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0])
      );
      const res = await executeReindexForce(db, p8);
      assert.equal(res.reindexedCount, 2);
      assert.equal(db.getMeta(META_EMBEDDING_MODEL_KEY), "model-v2");
      assert.equal(db.getMeta(META_EMBEDDING_DIM_KEY), "8");
      const newDims = db.raw
        .prepare("SELECT DISTINCT dimensions FROM memory_vectors")
        .all() as Array<{ dimensions: number }>;
      assert.deepEqual(newDims.map((r) => r.dimensions), [8]);
      assert.equal(checkEmbeddingLock(db, "model-v2", 8).status, "matched");
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("benchmark: 1,000 x 1,024-dim cosine scan completes swiftly with accurate top-1 hit", () => {
  const ws = makeTempDir("local-mem-bench-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const dims = 1024;
      const total = 1000;
      const now = new Date().toISOString();
      db.setMeta(META_EMBEDDING_MODEL_KEY, "qwen3.7-text-embedding-flash");
      db.setMeta(META_EMBEDDING_DIM_KEY, String(dims));

      const targetId = "bench-0500";
      const targetVec = new Float32Array(dims);
      targetVec[0] = 1.0;

      db.raw.exec("BEGIN IMMEDIATE");
      const insEntry = db.raw.prepare(
        `INSERT INTO memory_entries (
          id, type, status, organized, title, summary, body,
          tags_json, scope_json, source_json, relations_json,
          file_path, file_mtime_ms, content_hash, created_at, updated_at
        ) VALUES (?, 'decision', 'active', 1, ?, 's', 'b', '[]', '[]', '{}', '{}', ?, 1, ?, ?, ?)`
      );
      const insVec = db.raw.prepare(
        `INSERT INTO memory_vectors (
          entry_id, model_id, dimensions, content_hash, vec_f32, updated_at
        ) VALUES (?, 'qwen3.7-text-embedding-flash', ?, ?, ?, ?)`
      );

      for (let i = 0; i < total; i++) {
        const id = `bench-${String(i).padStart(4, "0")}`;
        const hash = `sha256:${String(i).padStart(64, "0")}`;
        const vec = new Float32Array(dims);
        if (i === 500) {
          vec[0] = 1.0;
        } else {
          vec[i % dims] = 0.7;
          vec[(i * 7 + 13) % dims] = 0.7;
        }
        insEntry.run(
          id,
          `entry-${i}`,
          `entries/decisions/${id}.md`,
          hash,
          now,
          now
        );
        insVec.run(id, dims, hash, encodeFloat32Vector(vec, dims), now);
      }
      db.raw.exec("COMMIT");

      const started = performance.now();
      const hits = searchVectors(db, targetVec, {
        modelId: "qwen3.7-text-embedding-flash",
        dimensions: dims,
        topK: 10,
      });
      const scanMs = performance.now() - started;

      assert.equal(hits.length, 10);
      assert.equal(hits[0]?.entry.id, targetId);
      assert.equal(hits[0]?.score, 1);
      assert.ok(scanMs < 500, `Expected 1k x 1024 cosine scan < 500ms, got ${scanMs.toFixed(2)}ms`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
