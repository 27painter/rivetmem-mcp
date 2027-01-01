import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { z } from "zod";
import type { AppConfig } from "../config/schema.js";
import {
  ChatProviderError,
  type ChatProvider,
  type EmbeddingProvider,
  type UsageLedger,
} from "../providers/index.js";
import { CircuitOpenError } from "./circuit-breaker.js";
import type { IndexedEntryRow, MemoryDatabase } from "./db.js";
import { searchFts } from "./fts.js";
import {
  createEntry,
  readEntryFile,
  updateEntryFile,
  type CreateEntryInput,
  type StoredEntry,
} from "./markdown-store.js";
import { assertWithinBoundary, type MemoryPaths } from "./paths.js";
import { upsertEntryVectors } from "./vectors.js";

const OrganizerNormalizedSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(400),
  tags: z.array(z.string()).max(12).default([]),
  scope: z.array(z.string()).max(12).default([]),
  key_facts: z.array(z.string()).max(10).default([]),
});

export const OrganizerDecisionSchema = z
  .object({
    action: z.enum(["ADD", "UPDATE", "SUPERSEDE", "NOOP"]),
    target_id: z.string().nullable(),
    reason: z.string().min(1).max(400),
    normalized: OrganizerNormalizedSchema,
  })
  .superRefine((val, ctx) => {
    if (val.action === "ADD" && val.target_id !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target_id"],
        message: "target_id must be null when action is ADD.",
      });
    }
    if (val.action !== "ADD" && (!val.target_id || val.target_id.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["target_id"],
        message: `target_id must be a non-empty string when action is ${val.action}.`,
      });
    }
  });

export type OrganizerDecision = z.infer<typeof OrganizerDecisionSchema>;

let cachedOrganizerPrompt: string | null = null;

export function loadOrganizerSystemPrompt(): string {
  if (cachedOrganizerPrompt !== null) return cachedOrganizerPrompt;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "prompts", "organizer-system.md"),
    path.resolve(here, "..", "..", "..", "prompts", "organizer-system.md"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedOrganizerPrompt = readFileSync(p, "utf8").trim();
      return cachedOrganizerPrompt;
    }
  }
  throw new Error("Could not locate prompts/organizer-system.md");
}

export function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

function truncateErr(msg: string, max = 500): string {
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...[truncated]` : clean;
}

function hasScopeOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const na = a.map((s) => s.replace(/\\/g, "/").toLowerCase());
  const nb = b.map((s) => s.replace(/\\/g, "/").toLowerCase());
  for (const x of na) {
    for (const y of nb) {
      if (x === y || x.startsWith(y) || y.startsWith(x)) return true;
    }
  }
  return false;
}

export interface InboxJobRow {
  job_id: string;
  raw_event_id: string;
  entry_id: string;
  kind: "organize" | "embed" | "reconcile";
  status: "pending" | "running" | "done" | "failed" | "degraded";
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
}

export function enqueueInboxJob(
  db: MemoryDatabase,
  params: {
    rawEventId: string;
    entryId: string;
    kind: "organize" | "embed" | "reconcile";
    now?: string;
  }
): string {
  const jobId = `job-${ulid()}`;
  const now = params.now ?? new Date().toISOString();
  db.raw
    .prepare(
      `INSERT INTO inbox_jobs (
        job_id, raw_event_id, entry_id, kind, status, attempts, last_error, next_retry_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)`
    )
    .run(jobId, params.rawEventId, params.entryId, params.kind, now, now);
  return jobId;
}

export function recoverStaleRunningJobs(
  db: MemoryDatabase,
  timeoutMs: number,
  nowMs: number = Date.now()
): { recoveredCount: number; recoveredJobIds: string[]; staleThresholdMs: number } {
  const staleThresholdMs = Math.max(timeoutMs * 3, 60_000);
  const runningJobs = db.raw
    .prepare("SELECT job_id, updated_at FROM inbox_jobs WHERE status = 'running'")
    .all() as Array<{ job_id: string; updated_at: string }>;

  const recoveredJobIds: string[] = [];
  const resetStmt = db.raw.prepare(
    `UPDATE inbox_jobs
     SET status = 'pending',
         last_error = ?,
         updated_at = ?
     WHERE job_id = ?`
  );
  const nowIso = new Date(nowMs).toISOString();

  for (const job of runningJobs) {
    const updatedMs = Date.parse(job.updated_at);
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs >= staleThresholdMs) {
      resetStmt.run(
        `Recovered stale running job (threshold ${staleThresholdMs}ms)`,
        nowIso,
        job.job_id
      );
      recoveredJobIds.push(job.job_id);
    }
  }

  return {
    recoveredCount: recoveredJobIds.length,
    recoveredJobIds,
    staleThresholdMs,
  };
}

export interface RecordDynamicMemoryResult {
  id: string;
  jobId: string;
  filePath: string;
  status: "active";
  organized: false;
  queued: true;
  warnings: string[];
}

export function recordDynamicMemory(
  paths: MemoryPaths,
  db: MemoryDatabase,
  input: Omit<CreateEntryInput, "status" | "organized">
): RecordDynamicMemoryResult {
  const entry = createEntry(paths, {
    ...input,
    status: "active",
    organized: false,
  });
  db.upsertEntry(entry);
  const jobId = enqueueInboxJob(db, {
    rawEventId: entry.frontmatter.source.raw_event_id,
    entryId: entry.frontmatter.id,
    kind: "organize",
    now: entry.frontmatter.source.created_at,
  });
  return {
    id: entry.frontmatter.id,
    jobId,
    filePath: entry.filePath,
    status: "active",
    organized: false,
    queued: true,
    warnings: [],
  };
}

export function findSimilarCandidates(
  db: MemoryDatabase,
  provisional: IndexedEntryRow,
  maxCandidates = 5
): IndexedEntryRow[] {
  const queryText = [
    provisional.title,
    provisional.summary,
    provisional.tags.join(" "),
  ].join(" ");
  const ftsHits = searchFts(db, {
    query: queryText,
    topK: 20,
    includeSuperseded: false,
    excludeIds: [provisional.id],
  });

  const selected: IndexedEntryRow[] = [];
  const seen = new Set<string>();

  for (const hit of ftsHits) {
    const cand = hit.entry;
    // Strictly exclude provisional itself to avoid self-matching NOOP.
    if (cand.id === provisional.id) continue;
    if (cand.status !== "active") continue;
    if (seen.has(cand.id)) continue;
    if (
      cand.type === provisional.type ||
      hasScopeOverlap(cand.scope, provisional.scope)
    ) {
      seen.add(cand.id);
      selected.push(cand);
      if (selected.length >= maxCandidates) break;
    }
  }

  return selected;
}

function buildOrganizerUserMessage(
  provisional: IndexedEntryRow,
  candidates: IndexedEntryRow[]
): string {
  const candBlock =
    candidates.length === 0
      ? "无"
      : candidates
          .map(
            (c) =>
              `- id: ${c.id} | type: ${c.type} | title: ${c.title} | scope: ${c.scope.join(",") || "(none)"} | summary: ${c.summary}`
          )
          .join("\n");

  return [
    `现有 active 候选（最多 5 条）：`,
    candBlock,
    ``,
    `新写入记忆：`,
    `- type: ${provisional.type}`,
    `- title: ${provisional.title}`,
    `- tags: ${provisional.tags.join(", ") || "(none)"}`,
    `- scope: ${provisional.scope.join(", ") || "(none)"}`,
    `- content: ${provisional.body}`,
  ].join("\n");
}

function validateDecisionAgainstCandidates(
  rawText: string,
  provisionalId: string,
  candidateIds: Set<string>
): { ok: true; decision: OrganizerDecision } | { ok: false; error: string } {
  const stripped = stripMarkdownCodeFence(rawText);
  let json: unknown;
  try {
    json = JSON.parse(stripped);
  } catch (err) {
    return {
      ok: false,
      error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = OrganizerDecisionSchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, error: `Zod validation failed: ${detail}` };
  }

  const d = parsed.data;
  if (d.action !== "ADD") {
    if (d.target_id === provisionalId) {
      return {
        ok: false,
        error: `Invalid target_id: cannot target provisional entry itself (${provisionalId}).`,
      };
    }
    if (!d.target_id || !candidateIds.has(d.target_id)) {
      return {
        ok: false,
        error: `Invalid target_id "${d.target_id}": not found in provided candidate set.`,
      };
    }
  }

  return { ok: true, decision: d };
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (clean.length === 0) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export interface OrganizeJobOutcome {
  jobId: string;
  entryId: string;
  status: "done" | "degraded" | "deferred_circuit_open";
  action?: OrganizerDecision["action"];
  targetId?: string | null;
  nextRetryAt?: string | null;
  warnings: string[];
  error?: string;
}

export interface ProcessOrganizeQueueResult {
  recoveredStale: number;
  processed: number;
  done: number;
  degraded: number;
  deferred: number;
  outcomes: OrganizeJobOutcome[];
}

export async function processOrganizeQueue(params: {
  paths: MemoryPaths;
  db: MemoryDatabase;
  config: AppConfig;
  chatProvider: ChatProvider;
  embeddingProvider?: EmbeddingProvider | null;
  usageLedger?: UsageLedger | null;
  limit?: number;
  nowMs?: number;
}): Promise<ProcessOrganizeQueueResult> {
  const { paths, db, config, chatProvider } = params;
  const limit = params.limit ?? 10;
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Always recover stale running jobs before consuming pending queue.
  const recovery = recoverStaleRunningJobs(
    db,
    config.organizer.timeoutMs,
    nowMs
  );

  const pendingJobs = db.raw
    .prepare(
      `SELECT * FROM inbox_jobs
       WHERE kind = 'organize'
         AND status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .all(nowIso, limit) as unknown as InboxJobRow[];

  const systemPrompt = loadOrganizerSystemPrompt();
  const outcomes: OrganizeJobOutcome[] = [];
  let doneCount = 0;
  let degradedCount = 0;
  let deferredCount = 0;

  for (const job of pendingJobs) {
    db.raw
      .prepare(
        "UPDATE inbox_jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE job_id = ?"
      )
      .run(nowIso, job.job_id);

    const warnings: string[] = [];
    const provisionalRow = db.getEntryById(job.entry_id);
    if (!provisionalRow) {
      const errMsg = `Entry ${job.entry_id} not found in memory_entries`;
      db.raw
        .prepare(
          "UPDATE inbox_jobs SET status = 'degraded', last_error = ?, updated_at = ? WHERE job_id = ?"
        )
        .run(truncateErr(errMsg), new Date().toISOString(), job.job_id);
      degradedCount += 1;
      outcomes.push({
        jobId: job.job_id,
        entryId: job.entry_id,
        status: "degraded",
        warnings,
        error: errMsg,
      });
      continue;
    }

    const candidates = findSimilarCandidates(db, provisionalRow, 5);
    const candidateIds = new Set(candidates.map((c) => c.id));
    const userMsg = buildOrganizerUserMessage(provisionalRow, candidates);

    let decision: OrganizerDecision | null = null;
    let circuitOpenErr: CircuitOpenError | null = null;
    let lastError = "";
    const maxAttempts = 1 + Math.max(0, config.organizer.jsonRetryAttempts);
    let lastRawOutput = "";

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const isRetry = attempt > 0;
      const messages = isRetry
        ? [
            { role: "system" as const, content: systemPrompt },
            { role: "user" as const, content: userMsg },
            { role: "assistant" as const, content: lastRawOutput },
            {
              role: "user" as const,
              content: `你上一次输出未通过校验：${lastError}\n请仅输出修复后的单个合法 JSON 对象，不要包含任何解释或代码围栏。`,
            },
          ]
        : [
            { role: "system" as const, content: systemPrompt },
            { role: "user" as const, content: userMsg },
          ];

      const callStarted = performance.now();
      try {
        const res = await chatProvider.complete({
          model: config.organizer.model,
          messages,
          enableThinking: false,
          maxTokens: isRetry ? 800 : config.organizer.maxTokens,
          timeoutMs: config.organizer.timeoutMs,
          temperature: config.organizer.temperature,
          jsonMode: true,
        });
        lastRawOutput = res.content;

        const checked = validateDecisionAgainstCandidates(
          res.content,
          provisionalRow.id,
          candidateIds
        );

        params.usageLedger?.record({
          service: "llm",
          op: isRetry ? "organize_json_retry" : "organize",
          model: res.model,
          thinking: false,
          status: checked.ok ? "ok" : "degraded",
          errorCategory: checked.ok ? null : "invalid_response",
          latencyMs: res.latencyMs,
          promptTokens: res.usage.promptTokens,
          cachedTokens: res.usage.cachedTokens,
          cacheCreationTokens: res.usage.cacheCreationTokens,
          completionTokens: res.usage.completionTokens,
          reasoningTokens: res.usage.reasoningTokens,
          entryId: provisionalRow.id,
          jobId: job.job_id,
        });

        if (checked.ok) {
          decision = checked.decision;
          break;
        }
        lastError = checked.error;
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          circuitOpenErr = err;
          // Do NOT double-log usageLedger here; GuardedChatProvider already recorded circuit_open.
          break;
        }
        const latencyMs = Math.round(performance.now() - callStarted);
        const category =
          err instanceof ChatProviderError ? err.category : "network";
        const status = category === "timeout" ? "timeout" : "error";
        lastError = err instanceof Error ? err.message : String(err);

        params.usageLedger?.record({
          service: "llm",
          op: isRetry ? "organize_json_retry" : "organize",
          model: config.organizer.model,
          thinking: false,
          status,
          errorCategory: category,
          latencyMs,
          entryId: provisionalRow.id,
          jobId: job.job_id,
        });
        // Network/HTTP/timeout error stops retries and falls back safely.
        break;
      }
    }

    if (circuitOpenErr) {
      // Preserve job as pending without burning retry attempts; defer until cooldown expires.
      db.raw
        .prepare(
          `UPDATE inbox_jobs
           SET status = 'pending',
               attempts = MAX(0, attempts - 1),
               next_retry_at = ?,
               last_error = ?,
               updated_at = ?
           WHERE job_id = ?`
        )
        .run(
          circuitOpenErr.cooldownUntil,
          truncateErr(circuitOpenErr.message, 500),
          new Date(nowMs).toISOString(),
          job.job_id
        );
      deferredCount += 1;
      outcomes.push({
        jobId: job.job_id,
        entryId: provisionalRow.id,
        status: "deferred_circuit_open",
        nextRetryAt: circuitOpenErr.cooldownUntil,
        warnings: [circuitOpenErr.message],
      });
      break;
    }

    if (!decision) {
      // Safe fallback: preserve provisional as active/unorganized, never mutate old entries.
      const truncated = truncateErr(
        `${lastError}${lastRawOutput ? ` | raw: ${lastRawOutput}` : ""}`,
        500
      );
      db.raw
        .prepare(
          "UPDATE inbox_jobs SET status = 'degraded', last_error = ?, updated_at = ? WHERE job_id = ?"
        )
        .run(truncated, new Date().toISOString(), job.job_id);
      degradedCount += 1;
      outcomes.push({
        jobId: job.job_id,
        entryId: provisionalRow.id,
        status: "degraded",
        warnings: ["Organizer fell back safely to unorganized active entry (ADD)."],
        error: truncated,
      });
      continue;
    }

    // Apply validated 4-state action strictly within paths.entriesDir (never touches pinned/).
    const provAbs = assertWithinBoundary(
      paths.entriesDir,
      path.join(paths.memoryRoot, provisionalRow.filePath)
    );
    const provStored: StoredEntry = readEntryFile(paths, provAbs);
    const actionNow = new Date().toISOString();
    let entryToEmbed: StoredEntry | null = null;

    if (decision.action === "ADD") {
      const updated = updateEntryFile(paths, provStored, {
        status: "active",
        organized: true,
        title: decision.normalized.title,
        summary: decision.normalized.summary,
        tags: uniqueStrings([...provStored.frontmatter.tags, ...decision.normalized.tags]),
        scope: uniqueStrings([...provStored.frontmatter.scope, ...decision.normalized.scope]),
        author: "organizer",
        body: `${provStored.body}\n\n## 整理记录\n- ${actionNow} [organizer:ADD] ${decision.reason}`,
        now: actionNow,
      });
      db.upsertEntry(updated);
      entryToEmbed = updated;
    } else if (decision.action === "UPDATE") {
      const targetRow = db.getEntryById(decision.target_id!)!;
      const targetAbs = assertWithinBoundary(
        paths.entriesDir,
        path.join(paths.memoryRoot, targetRow.filePath)
      );
      const targetStored = readEntryFile(paths, targetAbs);

      const updatedTarget = updateEntryFile(paths, targetStored, {
        status: "active",
        organized: true,
        title: decision.normalized.title,
        summary: decision.normalized.summary,
        tags: uniqueStrings([...targetStored.frontmatter.tags, ...provStored.frontmatter.tags, ...decision.normalized.tags]),
        scope: uniqueStrings([...targetStored.frontmatter.scope, ...provStored.frontmatter.scope, ...decision.normalized.scope]),
        author: "organizer",
        related_ids: uniqueStrings([
          ...targetStored.frontmatter.relations.related_ids,
          provStored.frontmatter.id,
        ]),
        body: `${targetStored.body}\n\n## 补充更新（${actionNow}，来源 ${provStored.frontmatter.id}）\n${provStored.body}\n- [organizer:UPDATE] ${decision.reason}`,
        now: actionNow,
      });

      const archivedProv = updateEntryFile(paths, provStored, {
        status: "archived",
        organized: true,
        author: "organizer",
        related_ids: uniqueStrings([
          ...provStored.frontmatter.relations.related_ids,
          targetStored.frontmatter.id,
        ]),
        body: `${provStored.body}\n\n## 归档说明\n- ${actionNow} [organizer:UPDATE] 已合并至条目 ${targetStored.frontmatter.id}，本临时条目归档以免双 active 重复。`,
        now: actionNow,
      });

      db.upsertEntry(updatedTarget);
      db.upsertEntry(archivedProv);
      entryToEmbed = updatedTarget;
    } else if (decision.action === "SUPERSEDE") {
      const oldRow = db.getEntryById(decision.target_id!)!;
      const oldAbs = assertWithinBoundary(
        paths.entriesDir,
        path.join(paths.memoryRoot, oldRow.filePath)
      );
      const oldStored = readEntryFile(paths, oldAbs);

      const updatedNew = updateEntryFile(paths, provStored, {
        status: "active",
        organized: true,
        title: decision.normalized.title,
        summary: decision.normalized.summary,
        tags: uniqueStrings([...provStored.frontmatter.tags, ...decision.normalized.tags]),
        scope: uniqueStrings([...provStored.frontmatter.scope, ...decision.normalized.scope]),
        author: "organizer",
        supersedes: oldStored.frontmatter.id,
        body: `${provStored.body}\n\n## 修订历史\n- ${actionNow} [organizer:SUPERSEDE] 替代旧决策 ${oldStored.frontmatter.id}：${decision.reason}`,
        now: actionNow,
      });

      const updatedOld = updateEntryFile(paths, oldStored, {
        status: "superseded",
        organized: true,
        author: "organizer",
        superseded_by: updatedNew.frontmatter.id,
        body: `${oldStored.body}\n\n## 修订历史\n- ${actionNow} [organizer:SUPERSEDE] 已被 ${updatedNew.frontmatter.id} 替代：${decision.reason}`,
        now: actionNow,
      });

      db.upsertEntry(updatedNew);
      db.upsertEntry(updatedOld);
      entryToEmbed = updatedNew;
    } else {
      // NOOP: archive provisional entry and link to existing target_id.
      const archivedProv = updateEntryFile(paths, provStored, {
        status: "archived",
        organized: true,
        author: "organizer",
        related_ids: uniqueStrings([
          ...provStored.frontmatter.relations.related_ids,
          decision.target_id!,
        ]),
        body: `${provStored.body}\n\n## 归档说明\n- ${actionNow} [organizer:NOOP] 判定与 ${decision.target_id!} 重复：${decision.reason}。已归档避免双 active 重复。`,
        now: actionNow,
      });
      db.upsertEntry(archivedProv);
    }

    // Best-effort embedding: failures never roll back or lose Markdown/SQLite changes.
    if (entryToEmbed && config.embedding.enabled && params.embeddingProvider) {
      try {
        const embRes = await upsertEntryVectors(
          db,
          [
            {
              id: entryToEmbed.frontmatter.id,
              contentHash: entryToEmbed.frontmatter.content_hash,
              title: entryToEmbed.frontmatter.title,
              summary: entryToEmbed.frontmatter.summary,
              body: entryToEmbed.body,
              tags: entryToEmbed.frontmatter.tags,
            },
          ],
          params.embeddingProvider
        );
        if (embRes.embedded > 0) {
          params.usageLedger?.record({
            service: "embedding",
            op: "organize_embed",
            model: params.embeddingProvider.modelId,
            status: "ok",
            latencyMs: embRes.latencyMs,
            promptTokens: embRes.promptTokens,
            entryId: entryToEmbed.frontmatter.id,
            jobId: job.job_id,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Embedding skipped after organize: ${msg}`);
        params.usageLedger?.record({
          service: "embedding",
          op: "organize_embed",
          model: params.embeddingProvider.modelId,
          status: "error",
          errorCategory: "network",
          latencyMs: 0,
          entryId: entryToEmbed.frontmatter.id,
          jobId: job.job_id,
        });
      }
    }

    db.raw
      .prepare(
        "UPDATE inbox_jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE job_id = ?"
      )
      .run(new Date().toISOString(), job.job_id);
    doneCount += 1;
    outcomes.push({
      jobId: job.job_id,
      entryId: provisionalRow.id,
      status: "done",
      action: decision.action,
      targetId: decision.target_id,
      warnings,
    });
  }

  return {
    recoveredStale: recovery.recoveredCount,
    processed: outcomes.length,
    done: doneCount,
    degraded: degradedCount,
    deferred: deferredCount,
    outcomes,
  };
}
