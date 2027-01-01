import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { AppConfig } from "../config/schema.js";
import {
  ChatProviderError,
  type ChatProvider,
  type UsageLedger,
} from "../providers/index.js";
import { CircuitOpenError } from "./circuit-breaker.js";
import { mapRawEntryRow, type MemoryDatabase } from "./db.js";
import { readEntryFile, updateEntryFile } from "./markdown-store.js";
import { stripMarkdownCodeFence } from "./organizer.js";
import { assertWithinBoundary, type MemoryPaths } from "./paths.js";

const ReconcileConflictSchema = z.object({
  keep_id: z.string().min(1),
  supersede_id: z.string().min(1),
  reason: z.string().min(1).max(400),
  confidence: z.number().min(0).max(1),
});

export const ReconcileResponseSchema = z.object({
  conflicts: z.array(ReconcileConflictSchema).default([]),
});

export type ReconcileConflictProposal = z.infer<typeof ReconcileConflictSchema>;

let cachedReconcilerPrompt: string | null = null;

export function loadReconcilerSystemPrompt(): string {
  if (cachedReconcilerPrompt !== null) return cachedReconcilerPrompt;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "prompts", "reconciler-system.md"),
    path.resolve(here, "..", "..", "..", "prompts", "reconciler-system.md"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedReconcilerPrompt = readFileSync(p, "utf8").trim();
      return cachedReconcilerPrompt;
    }
  }
  throw new Error("Could not locate prompts/reconciler-system.md");
}

export interface ReconcileResult {
  dryRun: boolean;
  scannedCount: number;
  skippedPinned: true;
  proposals: ReconcileConflictProposal[];
  rejectedProposals: Array<{ raw: ReconcileConflictProposal; reason: string }>;
  appliedCount: number;
  warnings: string[];
}

export async function runReconcile(params: {
  paths: MemoryPaths;
  db: MemoryDatabase;
  config: AppConfig;
  chatProvider: ChatProvider;
  usageLedger?: UsageLedger | null;
  dryRun?: boolean;
}): Promise<ReconcileResult> {
  const { paths, db, config, chatProvider } = params;
  const dryRun = params.dryRun ?? true;
  const warnings: string[] = [];

  // Hardcoded filter: ONLY scan active entries in entries/, NEVER pinned/.
  const rawRows = db.raw
    .prepare(
      "SELECT * FROM memory_entries WHERE status = 'active' AND file_path LIKE 'entries/%' ORDER BY updated_at DESC"
    )
    .all() as Array<Record<string, unknown>>;

  const entries = rawRows.map((r) =>
    mapRawEntryRow(r as unknown as Parameters<typeof mapRawEntryRow>[0])
  );

  if (entries.length < 2) {
    return {
      dryRun,
      scannedCount: entries.length,
      skippedPinned: true,
      proposals: [],
      rejectedProposals: [],
      appliedCount: 0,
      warnings: ["Fewer than 2 active entries; skipping global reconcile call."],
    };
  }

  const byId = new Map(entries.map((e) => [e.id, e]));
  const systemPrompt = loadReconcilerSystemPrompt();
  const userContent = entries
    .map(
      (e) =>
        `- id: ${e.id} | type: ${e.type} | updated_at: ${e.updatedAt} | title: ${e.title} | scope: ${e.scope.join(",") || "(none)"} | summary: ${e.summary}`
    )
    .join("\n");

  const started = performance.now();
  let rawText = "";
  try {
    const res = await chatProvider.complete({
      model: config.reconciler.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
      enableThinking: config.reconciler.enableThinking,
      maxTokens: config.reconciler.maxTokens,
      timeoutMs: config.reconciler.timeoutMs,
      temperature: 0,
      jsonMode: !config.reconciler.enableThinking,
    });
    rawText = res.content;

    params.usageLedger?.record({
      service: "llm",
      op: dryRun ? "reconcile_dry_run" : "reconcile",
      model: res.model,
      thinking: config.reconciler.enableThinking,
      status: "ok",
      latencyMs: res.latencyMs,
      promptTokens: res.usage.promptTokens,
      cachedTokens: res.usage.cachedTokens,
      cacheCreationTokens: res.usage.cacheCreationTokens,
      completionTokens: res.usage.completionTokens,
      reasoningTokens: res.usage.reasoningTokens,
    });
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      // Already logged as circuit_open by GuardedChatProvider.
      throw err;
    }
    const category = err instanceof ChatProviderError ? err.category : "network";
    params.usageLedger?.record({
      service: "llm",
      op: dryRun ? "reconcile_dry_run" : "reconcile",
      model: config.reconciler.model,
      thinking: config.reconciler.enableThinking,
      status: category === "timeout" ? "timeout" : "error",
      errorCategory: category,
      latencyMs: Math.round(performance.now() - started),
    });
    throw err;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripMarkdownCodeFence(rawText));
  } catch (err) {
    throw new Error(
      `Reconciler returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const validated = ReconcileResponseSchema.parse(parsedJson);

  const proposals: ReconcileConflictProposal[] = [];
  const rejectedProposals: Array<{ raw: ReconcileConflictProposal; reason: string }> = [];

  for (const c of validated.conflicts) {
    if (c.keep_id === c.supersede_id) {
      rejectedProposals.push({ raw: c, reason: "keep_id equals supersede_id" });
      continue;
    }
    if (
      c.keep_id.toLowerCase().includes("pinned") ||
      c.supersede_id.toLowerCase().includes("pinned")
    ) {
      rejectedProposals.push({
        raw: c,
        reason: "Refused proposal referencing pinned/",
      });
      continue;
    }
    const keepEntry = byId.get(c.keep_id);
    const oldEntry = byId.get(c.supersede_id);
    if (!keepEntry || !oldEntry) {
      rejectedProposals.push({
        raw: c,
        reason: "One or both IDs are not active entries in entries/",
      });
      continue;
    }
    // Enforce boundary check against paths.entriesDir.
    assertWithinBoundary(
      paths.entriesDir,
      path.join(paths.memoryRoot, keepEntry.filePath)
    );
    assertWithinBoundary(
      paths.entriesDir,
      path.join(paths.memoryRoot, oldEntry.filePath)
    );
    proposals.push(c);
  }

  let appliedCount = 0;
  if (!dryRun && proposals.length > 0) {
    const now = new Date().toISOString();
    const supersededSet = new Set<string>();

    for (const p of proposals) {
      if (supersededSet.has(p.supersede_id) || supersededSet.has(p.keep_id)) {
        warnings.push(`Skipped overlapping conflict pair ${p.supersede_id} -> ${p.keep_id}`);
        continue;
      }
      const oldRow = byId.get(p.supersede_id)!;
      const keepRow = byId.get(p.keep_id)!;
      const oldAbs = assertWithinBoundary(
        paths.entriesDir,
        path.join(paths.memoryRoot, oldRow.filePath)
      );
      const keepAbs = assertWithinBoundary(
        paths.entriesDir,
        path.join(paths.memoryRoot, keepRow.filePath)
      );

      const oldStored = readEntryFile(paths, oldAbs);
      const keepStored = readEntryFile(paths, keepAbs);

      const updatedOld = updateEntryFile(paths, oldStored, {
        status: "superseded",
        organized: true,
        author: "reconciler",
        superseded_by: keepStored.frontmatter.id,
        body: `${oldStored.body}\n\n## 修订历史\n- ${now} [reconciler] 已被 ${keepStored.frontmatter.id} 替代：${p.reason}`,
        now,
      });
      const updatedKeep = updateEntryFile(paths, keepStored, {
        author: "reconciler",
        supersedes: oldStored.frontmatter.id,
        body: `${keepStored.body}\n\n## 修订历史\n- ${now} [reconciler] 冲突仲裁保留本条目并替代 ${oldStored.frontmatter.id}：${p.reason}`,
        now,
      });

      db.upsertEntry(updatedOld);
      db.upsertEntry(updatedKeep);
      supersededSet.add(p.supersede_id);
      appliedCount += 1;
    }
  }

  return {
    dryRun,
    scannedCount: entries.length,
    skippedPinned: true,
    proposals,
    rejectedProposals,
    appliedCount,
    warnings,
  };
}
