import { statSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import { listAllEntryFiles, readEntryFile, type EntryStatus } from "./markdown-store.js";
import { toPosixRelative, type EntryType, type MemoryPaths } from "./paths.js";
import { mapRawEntryRow, type MemoryDatabase, type IndexedEntryRow } from "./db.js";
import { buildFtsMatchQuery } from "./tokenizer.js";

export interface SyncResult {
  addedOrUpdated: number;
  removed: number;
  unchanged: number;
  invalidFiles: Array<{ filePath: string; error: string }>;
}

export function syncEntriesIncremental(
  paths: MemoryPaths,
  db: MemoryDatabase
): SyncResult {
  const diskFiles = listAllEntryFiles(paths);
  const existingRows = db.getAllIndexedFiles();
  const byPath = new Map(existingRows.map((r) => [r.filePath, r]));
  const seenIds = new Set<string>();

  let addedOrUpdated = 0;
  let unchanged = 0;
  const invalidFiles: Array<{ filePath: string; error: string }> = [];

  for (const absPath of diskFiles) {
    const relPath = toPosixRelative(paths.memoryRoot, absPath);
    const stat = statSync(absPath);
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const prev = byPath.get(relPath);

    if (prev && prev.fileMtimeMs === mtimeMs) {
      seenIds.add(prev.id);
      unchanged += 1;
      continue;
    }

    try {
      const entry = readEntryFile(paths, absPath);
      db.upsertEntry(entry);
      seenIds.add(entry.frontmatter.id);
      addedOrUpdated += 1;
    } catch (err) {
      invalidFiles.push({
        filePath: relPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let removed = 0;
  for (const row of existingRows) {
    if (!seenIds.has(row.id)) {
      db.deleteEntryById(row.id);
      removed += 1;
    }
  }

  return { addedOrUpdated, removed, unchanged, invalidFiles };
}

export interface RebuildResult {
  indexed: number;
  removed: number;
  organizedCount: number;
  unorganizedCount: number;
  invalidFiles: Array<{ filePath: string; error: string }>;
}

export function rebuildIndexFromMarkdown(
  paths: MemoryPaths,
  db: MemoryDatabase
): RebuildResult {
  const diskFiles = listAllEntryFiles(paths);
  const existingRows = db.getAllIndexedFiles();
  const seenIds = new Set<string>();

  let indexed = 0;
  let organizedCount = 0;
  let unorganizedCount = 0;
  const invalidFiles: Array<{ filePath: string; error: string }> = [];

  // Diff-based upsert preserves valid memory_vectors rows whose content_hash matches.
  for (const absPath of diskFiles) {
    const relPath = toPosixRelative(paths.memoryRoot, absPath);
    try {
      const entry = readEntryFile(paths, absPath);
      db.upsertEntry(entry);
      seenIds.add(entry.frontmatter.id);
      indexed += 1;
      if (entry.frontmatter.organized) {
        organizedCount += 1;
      } else {
        unorganizedCount += 1;
      }
    } catch (err) {
      invalidFiles.push({
        filePath: relPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let removed = 0;
  for (const row of existingRows) {
    if (!seenIds.has(row.id)) {
      db.deleteEntryById(row.id);
      removed += 1;
    }
  }

  db.setMeta("last_rebuild_at", new Date().toISOString());

  return {
    indexed,
    removed,
    organizedCount,
    unorganizedCount,
    invalidFiles,
  };
}

export interface SearchFtsOptions {
  query: string;
  topK?: number;
  types?: EntryType[];
  scope?: string[];
  includeSuperseded?: boolean;
  excludeIds?: string[];
}

export interface FtsHit {
  entry: IndexedEntryRow;
  rank: number;
  score: number;
  matchMode: "fts_and" | "fts_or" | "cjk_like";
  scopeMatched: boolean;
}

function hasScopeOverlap(entryScopes: string[], queryScopes?: string[]): boolean {
  if (!queryScopes || queryScopes.length === 0 || entryScopes.length === 0) {
    return false;
  }
  const normEntry = entryScopes.map((s) => s.replace(/\\/g, "/").toLowerCase());
  const normQuery = queryScopes.map((s) => s.replace(/\\/g, "/").toLowerCase());
  for (const q of normQuery) {
    for (const e of normEntry) {
      if (e === q || e.startsWith(q) || q.startsWith(e)) {
        return true;
      }
    }
  }
  return false;
}

function buildStatusAndTypeWhere(
  includeSuperseded: boolean,
  types?: EntryType[],
  excludeIds?: string[]
): { clause: string; params: SQLInputValue[] } {
  const allowedStatuses: EntryStatus[] = includeSuperseded
    ? ["active", "pinned", "superseded"]
    : ["active", "pinned"];

  const statusPlaceholders = allowedStatuses.map(() => "?").join(", ");
  const params: SQLInputValue[] = [...allowedStatuses];
  let clause = `e.status IN (${statusPlaceholders})`;

  if (types && types.length > 0) {
    const typePlaceholders = types.map(() => "?").join(", ");
    clause += ` AND e.type IN (${typePlaceholders})`;
    params.push(...types);
  }

  if (excludeIds && excludeIds.length > 0) {
    const exclPlaceholders = excludeIds.map(() => "?").join(", ");
    clause += ` AND e.id NOT IN (${exclPlaceholders})`;
    params.push(...excludeIds);
  }

  return { clause, params };
}

function runFtsQuery(
  db: MemoryDatabase,
  matchExpr: string,
  includeSuperseded: boolean,
  types: EntryType[] | undefined,
  excludeIds: string[] | undefined,
  topK: number,
  queryScopes: string[] | undefined,
  matchMode: "fts_and" | "fts_or"
): FtsHit[] {
  const { clause, params } = buildStatusAndTypeWhere(
    includeSuperseded,
    types,
    excludeIds
  );
  const sql = `
    SELECT
      e.id, e.type, e.status, e.organized, e.title, e.summary, e.body,
      e.tags_json, e.scope_json, e.source_json, e.relations_json,
      e.file_path, e.file_mtime_ms, e.content_hash, e.created_at, e.updated_at,
      bm25(memory_fts, 0.0, 3.0, 2.0, 1.0, 2.0, 2.0, 1.5) AS raw_bm25
    FROM memory_fts
    INNER JOIN memory_entries e ON e.id = memory_fts.entry_id
    WHERE memory_fts MATCH ? AND ${clause}
    ORDER BY raw_bm25 ASC, e.updated_at DESC
    LIMIT ?
  `;

  const rows = db.raw
    .prepare(sql)
    .all(matchExpr, ...params, topK) as Array<
    Record<string, unknown> & { raw_bm25: number }
  >;

  return rows.map((row, idx) => {
    const entry = mapRawEntryRow(
      row as unknown as Parameters<typeof mapRawEntryRow>[0]
    );
    const bm25Raw = typeof row.raw_bm25 === "number" ? row.raw_bm25 : 0;
    const positiveScore = bm25Raw <= 0 ? -bm25Raw : bm25Raw;
    return {
      entry,
      rank: idx + 1,
      score: Number(positiveScore.toFixed(6)),
      matchMode,
      scopeMatched: hasScopeOverlap(entry.scope, queryScopes),
    };
  });
}

function runSingleCjkFallback(
  db: MemoryDatabase,
  chars: string[],
  includeSuperseded: boolean,
  types: EntryType[] | undefined,
  excludeIds: string[] | undefined,
  topK: number,
  queryScopes: string[] | undefined
): FtsHit[] {
  const { clause, params } = buildStatusAndTypeWhere(
    includeSuperseded,
    types,
    excludeIds
  );
  const likeClauses: string[] = [];
  const likeParams: SQLInputValue[] = [];
  for (const ch of chars) {
    const pattern = `%${ch}%`;
    likeClauses.push(
      "(e.title LIKE ? OR e.summary LIKE ? OR e.body LIKE ? OR e.tags_json LIKE ?)"
    );
    likeParams.push(pattern, pattern, pattern, pattern);
  }

  const sql = `
    SELECT
      e.id, e.type, e.status, e.organized, e.title, e.summary, e.body,
      e.tags_json, e.scope_json, e.source_json, e.relations_json,
      e.file_path, e.file_mtime_ms, e.content_hash, e.created_at, e.updated_at
    FROM memory_entries e
    WHERE ${clause} AND (${likeClauses.join(" OR ")})
    ORDER BY e.updated_at DESC
    LIMIT ?
  `;

  const rows = db.raw
    .prepare(sql)
    .all(...params, ...likeParams, topK) as Array<Record<string, unknown>>;

  return rows.map((row, idx) => {
    const entry = mapRawEntryRow(
      row as unknown as Parameters<typeof mapRawEntryRow>[0]
    );
    return {
      entry,
      rank: idx + 1,
      score: Number((1 / (idx + 1)).toFixed(6)),
      matchMode: "cjk_like",
      scopeMatched: hasScopeOverlap(entry.scope, queryScopes),
    };
  });
}

export function searchFts(
  db: MemoryDatabase,
  options: SearchFtsOptions
): FtsHit[] {
  const topK = options.topK ?? 20;
  const includeSuperseded = options.includeSuperseded ?? false;
  const built = buildFtsMatchQuery(options.query);
  if (!built.andExpr) return [];

  const andHits = runFtsQuery(
    db,
    built.andExpr,
    includeSuperseded,
    options.types,
    options.excludeIds,
    topK,
    options.scope,
    "fts_and"
  );
  if (andHits.length > 0) return andHits;

  if (built.orExpr && built.orExpr !== built.andExpr) {
    const orHits = runFtsQuery(
      db,
      built.orExpr,
      includeSuperseded,
      options.types,
      options.excludeIds,
      topK,
      options.scope,
      "fts_or"
    );
    if (orHits.length > 0) return orHits;
  }

  if (built.singleCjkChars.length > 0) {
    return runSingleCjkFallback(
      db,
      built.singleCjkChars,
      includeSuperseded,
      options.types,
      options.excludeIds,
      topK,
      options.scope
    );
  }

  return [];
}
