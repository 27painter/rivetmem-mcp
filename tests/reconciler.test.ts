import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  MemoryDatabase,
  createEntry,
  initMemoryWorkspace,
  runReconcile,
} from "../src/core/index.js";
import { UsageLedger, type ChatCompletionRequest } from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("reconciler skips pinned/, dry-run makes zero writes, and non-dry-run applies valid SUPERSEDE", async () => {
  const ws = makeTempDir("local-mem-rec-");
  const config = AppConfigSchema.parse({});
  assert.equal(config.reconciler.enabled, false);

  try {
    const { paths } = initMemoryWorkspace(ws);
    const specBefore = readFileSync(paths.specFile, "utf8");
    const redlinesBefore = readFileSync(paths.redlinesFile, "utf8");

    const db = new MemoryDatabase(paths.dbFile);
    const ledger = new UsageLedger(paths.logsDir, config);
    try {
      const eOld = createEntry(paths, {
        type: "decision",
        title: "Use timeoutMs 5000 for organizer",
        body: "Old timeout decision.",
        organized: true,
      });
      const eNew = createEntry(paths, {
        type: "decision",
        title: "Use timeoutMs 12000 for organizer",
        body: "New timeout decision.",
        organized: true,
      });
      db.upsertEntry(eOld);
      db.upsertEntry(eNew);

      const requests: ChatCompletionRequest[] = [];
      const mockChat = {
        async complete(req: ChatCompletionRequest) {
          requests.push(req);
          return {
            model: config.reconciler.model,
            content: JSON.stringify({
              conflicts: [
                {
                  keep_id: eNew.frontmatter.id,
                  supersede_id: eOld.frontmatter.id,
                  reason: "organizer timeoutMs 从 5000 调整为 12000",
                  confidence: 0.96,
                },
                {
                  keep_id: eNew.frontmatter.id,
                  supersede_id: "pinned/spec.md",
                  reason: "bogus pinned reference",
                  confidence: 0.99,
                },
              ],
            }),
            reasoningContent: "thinking...",
            usage: {
              promptTokens: 600,
              cachedTokens: 0,
              cacheCreationTokens: 0,
              completionTokens: 100,
              reasoningTokens: 40,
              totalTokens: 700,
            },
            latencyMs: 100,
            streamed: true,
          };
        },
      };

      // Dry run: zero writes, skips pinned
      const dry = await runReconcile({
        paths,
        db,
        config,
        chatProvider: mockChat,
        usageLedger: ledger,
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.skippedPinned, true);
      assert.equal(dry.proposals.length, 1);
      assert.equal(dry.rejectedProposals.length, 1);
      assert.equal(dry.appliedCount, 0);
      assert.equal(db.getEntryById(eOld.frontmatter.id)?.status, "active");
      assert.equal(requests[0]?.enableThinking, true);
      assert.equal(requests[0]?.maxTokens, 2048);

      // Apply mode: supersedes old entry without deleting it
      const applied = await runReconcile({
        paths,
        db,
        config,
        chatProvider: mockChat,
        usageLedger: ledger,
        dryRun: false,
      });
      assert.equal(applied.appliedCount, 1);
      assert.ok(existsSync(eOld.absPath));
      assert.equal(db.getEntryById(eOld.frontmatter.id)?.status, "superseded");
      assert.equal(
        db.getEntryById(eOld.frontmatter.id)?.relations.superseded_by,
        eNew.frontmatter.id
      );

      assert.equal(readFileSync(paths.specFile, "utf8"), specBefore);
      assert.equal(readFileSync(paths.redlinesFile, "utf8"), redlinesBefore);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
