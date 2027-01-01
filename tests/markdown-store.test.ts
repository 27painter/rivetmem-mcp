import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  PinnedWriteProtectedError,
  SecretDetectedError,
  atomicWriteFile,
  createEntry,
  initMemoryWorkspace,
  parseEntryMarkdown,
  readEntryFile,
  updateEntryFile,
  writePinnedFile,
} from "../src/core/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("entry frontmatter round-trips organized false/true and handles CRLF", () => {
  const ws = makeTempDir("local-mem-md-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const created = createEntry(paths, {
      type: "decision",
      title: "使用 node:sqlite 内置 FTS5",
      body: "本地实测 SQLite 3.53.3 原生支持 FTS5。\r\n保留第二行边界条件。",
      tags: ["sqlite", "fts5"],
      scope: ["src/core/db.ts"],
      organized: false,
      sessionId: "sess-01",
    });

    assert.equal(created.frontmatter.status, "active");
    assert.equal(created.frontmatter.organized, false);
    assert.ok(existsSync(paths.rawInboxFile));

    const rawCrlf = readFileSync(created.absPath, "utf8").replace(/\n/g, "\r\n");
    const parsedCrlf = parseEntryMarkdown(rawCrlf);
    assert.equal(parsedCrlf.frontmatter.organized, false);
    assert.equal(parsedCrlf.frontmatter.status, "active");

    const updated = updateEntryFile(paths, created, {
      organized: true,
      author: "organizer",
      summary: "已由整理器归一化。",
    });
    assert.equal(updated.frontmatter.organized, true);

    const reloaded = readEntryFile(paths, updated.absPath);
    assert.equal(reloaded.frontmatter.organized, true);
    assert.equal(reloaded.frontmatter.source.author, "organizer");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("createEntry blocks secret leakage before touching disk", () => {
  const ws = makeTempDir("local-mem-sec-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const fakeKey = "sk-" + "m".repeat(24);
    assert.throws(
      () =>
        createEntry(paths, {
          type: "gotcha",
          title: "leak attempt",
          body: `oops ${fakeKey}`,
        }),
      SecretDetectedError
    );
    assert.equal(existsSync(paths.rawInboxFile), false);
    assert.equal(readdirSync(paths.entryTypeDirs.gotcha).length, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("pinned write protection blocks auto callers on spec.md and redlines.md", () => {
  const ws = makeTempDir("local-mem-pin-");
  try {
    const { paths } = initMemoryWorkspace(ws);

    for (const caller of ["organizer", "reconciler", "agent_auto", "checkpoint"] as const) {
      assert.throws(
        () => writePinnedFile(paths, "spec.md", "# overwritten", caller),
        PinnedWriteProtectedError
      );
      assert.throws(
        () => writePinnedFile(paths, "redlines.md", "# overwritten", caller),
        PinnedWriteProtectedError
      );
    }

    assert.throws(
      () => writePinnedFile(paths, "active-checkpoint.md", "# bad", "organizer"),
      PinnedWriteProtectedError
    );

    const ckpt = writePinnedFile(
      paths,
      "active-checkpoint.md",
      "# Updated Checkpoint\n",
      "checkpoint"
    );
    assert.equal(readFileSync(ckpt, "utf8"), "# Updated Checkpoint\n");

    writePinnedFile(paths, "spec.md", "# Approved Spec\n", "explicit_user_approved");
    assert.equal(readFileSync(paths.specFile, "utf8"), "# Approved Spec\n");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("atomicWriteFile retries transient Windows EPERM/EBUSY rename failures and leaves no .tmp files", () => {
  const dir = makeTempDir("local-mem-atomic-");
  try {
    const target = path.join(dir, "sample.md");
    let attempts = 0;
    const sleepCalls: number[] = [];

    atomicWriteFile(target, "hello atomic\n", {
      maxRetries: 3,
      retryDelayMs: 25,
      sleepFn: (ms) => sleepCalls.push(ms),
      renameFn: (oldPath, newPath) => {
        attempts += 1;
        if (attempts === 1) {
          const err = Object.assign(new Error("busy"), { code: "EBUSY" });
          throw err;
        }
        if (attempts === 2) {
          const err = Object.assign(new Error("perm"), { code: "EPERM" });
          throw err;
        }
        renameSync(oldPath, newPath);
      },
    });

    assert.equal(attempts, 3);
    assert.deepEqual(sleepCalls, [25, 25]);
    assert.equal(readFileSync(target, "utf8"), "hello atomic\n");
    const files = readdirSync(dir);
    assert.deepEqual(files, ["sample.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
