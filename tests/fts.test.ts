import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import os from "node:os";
import { test } from "node:test";
import path from "node:path";
import {
  MemoryDatabase,
  createEntry,
  initMemoryWorkspace,
  rebuildIndexFromMarkdown,
  searchFts,
  syncEntriesIncremental,
  updateEntryFile,
} from "../src/core/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("FTS5 retrieves exact code identifiers, CJK bigrams, single CJK char fallback, and respects status filters", () => {
  const ws = makeTempDir("local-mem-fts-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const eCode = createEntry(paths, {
        type: "gotcha",
        title: "Rerank 端点路径踩坑",
        body: "qwen3.7-text-rerank 兼容端点是 /compatible-api/v1/reranks，详见 src/core/fts.ts 与 EMBEDDING_CONFIG_MISMATCH。",
        tags: ["rerank", "dashscope"],
        scope: ["src/core/fts.ts"],
        organized: true,
      });
      const eCjk = createEntry(paths, {
        type: "decision",
        title: "解决中文分词与决策冲突更新策略",
        body: "通过 search_tokens 生成中文二元分词，遇到锁竞争时开启 WAL 与 busy_timeout=5000。",
        tags: ["fts5", "tokenizer"],
        scope: ["src/core/tokenizer.ts"],
        organized: false,
      });
      const eSup = createEntry(paths, {
        type: "decision",
        title: "旧版 sqlite-vec 方案",
        body: "历史决策：曾经打算采用 sqlite-vec，现已弃用。",
        status: "superseded",
        organized: true,
      });
      const eArch = createEntry(paths, {
        type: "progress",
        title: "已归档重复条目",
        body: "包含 sqlite-vec 的归档重复记录。",
        status: "archived",
        organized: true,
      });

      syncEntriesIncremental(paths, db);

      // Exact code identifier lookups
      for (const query of [
        "qwen3.7-text-rerank",
        "src/core/fts.ts",
        "EMBEDDING_CONFIG_MISMATCH",
      ]) {
        const hits = searchFts(db, { query });
        assert.ok(hits.length > 0, `expected hit for ${query}`);
        assert.equal(hits[0]?.entry.id, eCode.frontmatter.id);
      }

      // Chinese 2-gram lookups
      for (const query of ["冲突更新", "中文分词"]) {
        const hits = searchFts(db, { query });
        assert.ok(hits.length > 0, `expected hit for ${query}`);
        assert.equal(hits[0]?.entry.id, eCjk.frontmatter.id);
      }

      // Single CJK char fallback
      const singleHits = searchFts(db, { query: "锁" });
      assert.ok(singleHits.some((h) => h.entry.id === eCjk.frontmatter.id));
      assert.equal(singleHits[0]?.matchMode, "cjk_like");

      // Default excludes superseded & archived
      assert.equal(searchFts(db, { query: "sqlite-vec" }).length, 0);
      const withSup = searchFts(db, {
        query: "sqlite-vec",
        includeSuperseded: true,
      });
      assert.equal(withSup.length, 1);
      assert.equal(withSup[0]?.entry.id, eSup.frontmatter.id);
      assert.ok(eArch.frontmatter.id !== withSup[0]?.entry.id);

      // Incremental sync reflects edit + delete
      updateEntryFile(paths, eCjk, {
        body: eCjk.body + "\n补充唯一词：incrementalTokenXYZ。",
        organized: true,
      });
      syncEntriesIncremental(paths, db);
      assert.equal(searchFts(db, { query: "incrementalTokenXYZ" }).length, 1);
      assert.equal(db.getEntryById(eCjk.frontmatter.id)?.organized, true);

      unlinkSync(eArch.absPath);
      const afterDel = syncEntriesIncremental(paths, db);
      assert.equal(afterDel.removed, 1);
      assert.equal(db.getEntryById(eArch.frontmatter.id), null);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("deleting memory.sqlite and running rebuild recovers 100% of entries, organized flags, and FTS5 hits", () => {
  const ws = makeTempDir("local-mem-rebuild-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const e1 = createEntry(paths, {
      type: "decision",
      title: "启用双轨存储与硬约束隔离",
      body: "pinned 轨永不走自动摘要，entries 轨可 git diff。",
      organized: true,
    });
    const e2 = createEntry(paths, {
      type: "gotcha",
      title: "未整理的 Fast-Ack 临时记录",
      body: "发生错误码 EBUSY 时重试 rename。",
      organized: false,
    });

    const db1 = new MemoryDatabase(paths.dbFile);
    const firstRebuild = rebuildIndexFromMarkdown(paths, db1);
    assert.equal(firstRebuild.indexed, 2);
    db1.close();

    // Delete SQLite database files completely
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = `${paths.dbFile}${suffix}`;
      if (existsSync(f)) unlinkSync(f);
    }
    assert.equal(existsSync(paths.dbFile), false);

    // Recreate from scratch using rebuildIndexFromMarkdown
    const db2 = new MemoryDatabase(paths.dbFile);
    try {
      const res = rebuildIndexFromMarkdown(paths, db2);
      assert.equal(res.indexed, 2);
      assert.equal(res.organizedCount, 1);
      assert.equal(res.unorganizedCount, 1);
      assert.equal(res.invalidFiles.length, 0);

      assert.equal(db2.getEntryById(e1.frontmatter.id)?.organized, true);
      assert.equal(db2.getEntryById(e2.frontmatter.id)?.organized, false);
      assert.equal(searchFts(db2, { query: "硬约束" }).length, 1);
      assert.equal(searchFts(db2, { query: "EBUSY" }).length, 1);
      assert.ok(db2.getMeta("last_rebuild_at") !== null);
    } finally {
      db2.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
