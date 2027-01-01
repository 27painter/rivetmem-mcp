import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MIN_SQLITE_VERSION, compareSemver } from "../src/config/index.js";
import {
  MemoryDatabase,
  buildFtsMatchQuery,
  createEntry,
  initMemoryWorkspace,
  tokenizeForSearch,
} from "../src/core/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("tokenizer preserves code identifiers, splits sub-tokens, and emits CJK bigrams", () => {
  const tokens = tokenizeForSearch(
    "修复 src/core/fts.ts 中 memorySearch 与 qwen3.7-text-rerank 冲突更新问题"
  );
  assert.ok(tokens.includes("src/core/fts.ts"));
  assert.ok(tokens.includes("fts"));
  assert.ok(tokens.includes("memorysearch"));
  assert.ok(tokens.includes("memory"));
  assert.ok(tokens.includes("search"));
  assert.ok(tokens.includes("qwen3.7-text-rerank"));
  assert.ok(tokens.includes("冲突"));
  assert.ok(tokens.includes("突更"));
  assert.ok(tokens.includes("更新"));

  const q = buildFtsMatchQuery('AND OR NOT NEAR "foo:bar" (baz*)');
  assert.ok(q.andExpr !== null);
  assert.ok(q.andExpr.includes('"and"'));
  assert.ok(q.andExpr.includes('"foo:bar"'));
});

test("MemoryDatabase enforces SQLite >= 3.53.2, creates 6 tables, and round-trips organized 0/1", () => {
  const ws = makeTempDir("local-mem-db-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      assert.ok(compareSemver(db.sqliteVersion, MIN_SQLITE_VERSION) >= 0);

      const tables = db.raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const names = new Set(tables.map((t) => t.name));
      for (const expected of [
        "index_meta",
        "memory_entries",
        "memory_fts",
        "memory_vectors",
        "inbox_jobs",
        "circuit_breaker_state",
      ]) {
        assert.ok(names.has(expected), `missing table ${expected}`);
      }

      const e0 = createEntry(paths, {
        type: "decision",
        title: "待整理条目",
        body: "organized 应为 0",
        organized: false,
      });
      const e1 = createEntry(paths, {
        type: "gotcha",
        title: "已整理条目",
        body: "organized 应为 1",
        organized: true,
      });
      db.upsertEntry(e0);
      db.upsertEntry(e1);

      const raw0 = db.raw
        .prepare("SELECT organized FROM memory_entries WHERE id = ?")
        .get(e0.frontmatter.id) as { organized: number };
      const raw1 = db.raw
        .prepare("SELECT organized FROM memory_entries WHERE id = ?")
        .get(e1.frontmatter.id) as { organized: number };
      assert.equal(raw0.organized, 0);
      assert.equal(raw1.organized, 1);

      assert.equal(db.getEntryById(e0.frontmatter.id)?.organized, false);
      assert.equal(db.getEntryById(e1.frontmatter.id)?.organized, true);

      const counts = db.getCounts();
      assert.equal(counts.total, 2);
      assert.equal(counts.organized, 1);
      assert.equal(counts.unorganized, 1);

      // Verify CHECK constraint rejects invalid organized values
      assert.throws(() => {
        db.raw
          .prepare("UPDATE memory_entries SET organized = 2 WHERE id = ?")
          .run(e0.frontmatter.id);
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
