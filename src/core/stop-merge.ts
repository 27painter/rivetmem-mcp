import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/schema.js";
import type {
  ChatProvider,
  EmbeddingProvider,
  UsageLedger,
} from "../providers/index.js";
import type { MemoryDatabase } from "./db.js";
import {
  enqueueInboxJob,
  processOrganizeQueue,
  recordDynamicMemory,
  type OrganizeJobOutcome,
  type ProcessOrganizeQueueResult,
} from "./organizer.js";
import type { MemoryPaths } from "./paths.js";

export interface PendingStopCandidate {
  candidate_id: string;
  created_at?: string;
  session_id?: string;
  type: "progress" | "decision";
  title: string;
  summary?: string;
  body: string;
  tags?: string[];
  scope?: string[];
}

interface PendingLine {
  raw: string;
  candidate: PendingStopCandidate | null;
}

interface PendingFileData {
  filePath: string;
  lines: PendingLine[];
}

export interface PendingMergeStats {
  files: number;
  found: number;
  queued: number;
  alreadyDone: number;
  consumed: number;
  remaining: number;
  warnings: string[];
}

export interface OrganizePendingResult extends ProcessOrganizeQueueResult {
  pendingMerge: PendingMergeStats;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parsePendingCandidate(raw: string): PendingStopCandidate | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isPlainObject(value)) return null;
    if (
      typeof value.candidate_id !== "string" ||
      value.candidate_id.trim().length === 0 ||
      (value.type !== "progress" && value.type !== "decision") ||
      typeof value.title !== "string" ||
      value.title.trim().length === 0 ||
      typeof value.body !== "string" ||
      value.body.trim().length === 0
    ) {
      return null;
    }
    return {
      candidate_id: value.candidate_id.trim(),
      created_at:
        typeof value.created_at === "string" ? value.created_at : undefined,
      session_id:
        typeof value.session_id === "string" ? value.session_id : undefined,
      type: value.type,
      title: value.title.trim(),
      summary: typeof value.summary === "string" ? value.summary : undefined,
      body: value.body,
      tags: stringArray(value.tags),
      scope: stringArray(value.scope),
    };
  } catch {
    return null;
  }
}

function readPendingFiles(paths: MemoryPaths): PendingFileData[] {
  if (!existsSync(paths.rawInboxDir)) return [];
  const files = readdirSync(paths.rawInboxDir)
    .filter((name) => /^pending-.*\.jsonl$/.test(name))
    .sort();
  const result: PendingFileData[] = [];
  for (const name of files) {
    const filePath = path.join(paths.rawInboxDir, name);
    const raw = readFileSync(filePath, "utf8");
    const lines: PendingLine[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      lines.push({ raw: line, candidate: parsePendingCandidate(line) });
    }
    result.push({ filePath, lines });
  }
  return result;
}

function provisionalEntryId(candidateId: string): string {
  const safe = candidateId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  return `stop-${safe}`;
}

function normalizeCandidateNow(createdAt: string | undefined): string {
  if (createdAt && Number.isFinite(Date.parse(createdAt))) {
    return new Date(createdAt).toISOString();
  }
  return new Date().toISOString();
}

function removeConsumedLines(
  files: PendingFileData[],
  consumedIds: Set<string>
): number {
  let remaining = 0;
  for (const file of files) {
    let changed = false;
    const kept: string[] = [];
    for (const line of file.lines) {
      if (line.candidate && consumedIds.has(line.candidate.candidate_id)) {
        changed = true;
        continue;
      }
      kept.push(line.raw);
      if (line.candidate) remaining += 1;
    }
    if (!changed) continue;
    if (kept.length === 0) {
      rmSync(file.filePath, { force: true });
      continue;
    }
    const dir = path.dirname(file.filePath);
    const tmpPath = path.join(
      dir,
      `.${path.basename(file.filePath)}.${process.pid}.${Date.now()}.tmp`
    );
    writeFileSync(tmpPath, `${kept.join("\n")}\n`, "utf8");
    try {
      renameSync(tmpPath, file.filePath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
  return remaining;
}

export async function organizePendingStopCandidates(params: {
  paths: MemoryPaths;
  db: MemoryDatabase;
  config: AppConfig;
  chatProvider: ChatProvider;
  embeddingProvider?: EmbeddingProvider | null;
  usageLedger?: UsageLedger | null;
  limit?: number;
}): Promise<OrganizePendingResult> {
  const { paths, db, config, chatProvider } = params;
  const limit = Math.max(1, params.limit ?? 10);
  const files = readPendingFiles(paths);
  const selected: PendingStopCandidate[] = [];
  const seenCandidates = new Set<string>();
  let found = 0;
  for (const file of files) {
    for (const line of file.lines) {
      if (!line.candidate) continue;
      found += 1;
      if (seenCandidates.has(line.candidate.candidate_id)) continue;
      if (selected.length >= limit) continue;
      seenCandidates.add(line.candidate.candidate_id);
      selected.push(line.candidate);
    }
  }

  const consumedIds = new Set<string>();
  const mapping = new Map<string, string[]>();
  const warnings: string[] = [];
  let queued = 0;
  let alreadyDone = 0;

  for (const candidate of selected) {
    const provisionalId = provisionalEntryId(candidate.candidate_id);
    const existing = db.getEntryById(provisionalId);
    if (existing) {
      if (existing.organized || existing.status !== "active") {
        consumedIds.add(candidate.candidate_id);
        alreadyDone += 1;
        continue;
      }
      const pendingJob = db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM inbox_jobs
           WHERE entry_id = ? AND kind = 'organize' AND status IN ('pending', 'running')`
        )
        .get(provisionalId) as { cnt: number };
      if (!pendingJob || pendingJob.cnt === 0) {
        try {
          enqueueInboxJob(db, {
            rawEventId: existing.source.raw_event_id,
            entryId: provisionalId,
            kind: "organize",
          });
          queued += 1;
        } catch (err) {
          warnings.push(
            `candidate ${candidate.candidate_id}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          continue;
        }
      }
      const ids = mapping.get(provisionalId) ?? [];
      ids.push(candidate.candidate_id);
      mapping.set(provisionalId, ids);
      continue;
    }

    try {
      recordDynamicMemory(paths, db, {
        id: provisionalId,
        type: candidate.type,
        title: candidate.title,
        summary: candidate.summary ?? "",
        body: candidate.body,
        tags: candidate.tags ?? [],
        scope: candidate.scope ?? [],
        sessionId: candidate.session_id ?? "stop-capture",
        now: normalizeCandidateNow(candidate.created_at),
      });
      queued += 1;
      mapping.set(provisionalId, [candidate.candidate_id]);
    } catch (err) {
      warnings.push(
        `candidate ${candidate.candidate_id}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  const pendingCountRow = db.raw
    .prepare(
      "SELECT COUNT(*) AS cnt FROM inbox_jobs WHERE kind = 'organize' AND status = 'pending'"
    )
    .get() as { cnt: number };
  const queueLimit =
    mapping.size > 0
      ? Math.max(limit, (pendingCountRow?.cnt ?? 0) + 5)
      : limit;

  const organizeResult = await processOrganizeQueue({
    paths,
    db,
    config,
    chatProvider,
    embeddingProvider: params.embeddingProvider,
    usageLedger: params.usageLedger,
    limit: queueLimit,
  });

  const outcomes = new Map<string, OrganizeJobOutcome>();
  for (const outcome of organizeResult.outcomes) {
    outcomes.set(outcome.entryId, outcome);
  }
  for (const [entryId, candidateIds] of mapping) {
    const outcome = outcomes.get(entryId);
    if (
      outcome &&
      (outcome.status === "done" || outcome.status === "degraded")
    ) {
      for (const id of candidateIds) consumedIds.add(id);
    }
  }
  const remaining = removeConsumedLines(files, consumedIds);

  return {
    ...organizeResult,
    pendingMerge: {
      files: files.length,
      found,
      queued,
      alreadyDone,
      consumed: consumedIds.size,
      remaining,
      warnings,
    },
  };
}
