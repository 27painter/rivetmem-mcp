import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  compareSemver,
  MIN_SQLITE_VERSION,
} from "../config/runtime-check.js";
import type { EntryType } from "./paths.js";
import type { EntryAuthor, EntryStatus, StoredEntry } from "./markdown-store.js";
import { TOKENIZER_VERSION, tokenizeForSearch } from "./tokenizer.js";

export const DB_SCHEMA_VERSION = "1";

export class SqliteVersionError extends Error {
  public readonly code = "SQLITE_VERSION_TOO_OLD";
  public readonly actualVersion: string;
  public readonly requiredVersion: string;

  constructor(actualVersion: string, requiredVersion: string) {
    super(
      `SQLite version ${actualVersion} is below required >= ${requiredVersion} (older FTS5 builds have known vulnerabilities).`
    );
    this.name = "SqliteVersionError";
    this.actualVersion = actualVersion;
    this.requiredVersion = requiredVersion;
  }
}

export interface IndexedEntryRow {
  id: string;
  type: EntryType;
  status: EntryStatus;
  organized: boolean;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  scope: string[];
  source: {
    session_id: string;
    created_at: string;
    updated_at: string;
    author: EntryAuthor;
    raw_event_id: string;
    evidence_files: string[];
  };
  relations: {
    supersedes: string | null;
    superseded_by: string | null;
    related_ids: string[];
  };
  filePath: string;
  fileMtimeMs: number;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface IndexedFileInfo {
  id: string;
  filePath: string;
  fileMtimeMs: number;
  contentHash: string;
}

export interface MemoryCounts {
  total: number;
  active: number;
  superseded: number;
  pinned: number;
  archived: number;
  organized: number;
  unorganized: number;
  pendingJobs: number;
}

const SCHEMA_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_entries (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL CHECK (type IN ('decision','gotcha','progress','convention')),
  status          TEXT NOT NULL CHECK (status IN ('active','superseded','pinned','archived')),
  organized       INTEGER NOT NULL DEFAULT 0 CHECK (organized IN (0, 1)),
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL,
  body            TEXT NOT NULL,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  scope_json      TEXT NOT NULL DEFAULT '[]',
  source_json     TEXT NOT NULL,
  relations_json  TEXT NOT NULL,
  file_path       TEXT NOT NULL UNIQUE,
  file_mtime_ms   INTEGER NOT NULL,
  content_hash    TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_status_type ON memory_entries(status, type);
CREATE INDEX IF NOT EXISTS idx_entries_organized   ON memory_entries(organized);
CREATE INDEX IF NOT EXISTS idx_entries_updated_at  ON memory_entries(updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  entry_id      UNINDEXED,
  title,
  summary,
  body,
  tags_text,
  scope_text,
  search_tokens,
  tokenize = "unicode61 tokenchars '_-./:'"
);

CREATE TABLE IF NOT EXISTS memory_vectors (
  entry_id     TEXT PRIMARY KEY REFERENCES memory_entries(id) ON DELETE CASCADE,
  model_id     TEXT NOT NULL,
  dimensions   INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vec_f32      BLOB NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_jobs (
  job_id        TEXT PRIMARY KEY,
  raw_event_id  TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('organize','embed','reconcile')),
  status        TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','degraded')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  next_retry_at TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_next ON inbox_jobs(status, next_retry_at);

CREATE TABLE IF NOT EXISTS circuit_breaker_state (
  service              TEXT PRIMARY KEY CHECK (service IN ('llm','embedding','rerank')),
  state                TEXT NOT NULL CHECK (state IN ('CLOSED','OPEN','HALF_OPEN')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  opened_at            TEXT,
  cooldown_until       TEXT,
  last_error           TEXT,
  updated_at           TEXT NOT NULL
);
`;

interface RawEntryRow {
  id: string;
  type: EntryType;
  status: EntryStatus;
  organized: number;
  title: string;
  summary: string;
  body: string;
  tags_json: string;
  scope_json: string;
  source_json: string;
  relations_json: string;
  file_path: string;
  file_mtime_ms: number;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export function mapRawEntryRow(row: RawEntryRow): IndexedEntryRow {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    organized: row.organized === 1,
    title: row.title,
    summary: row.summary,
    body: row.body,
    tags: JSON.parse(row.tags_json) as string[],
    scope: JSON.parse(row.scope_json) as string[],
    source: JSON.parse(row.source_json) as IndexedEntryRow["source"],
    relations: JSON.parse(row.relations_json) as IndexedEntryRow["relations"],
    filePath: row.file_path,
    fileMtimeMs: row.file_mtime_ms,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class MemoryDatabase {
  public readonly raw: DatabaseSync;
  public readonly dbPath: string;
  public readonly sqliteVersion: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    const db = new DatabaseSync(dbPath);
    try {
      const verRow = db.prepare("SELECT sqlite_version() AS version").get() as
        | { version?: string }
        | undefined;
      const version = typeof verRow?.version === "string" ? verRow.version : "0.0.0";
      if (compareSemver(version, MIN_SQLITE_VERSION) < 0) {
        throw new SqliteVersionError(version, MIN_SQLITE_VERSION);
      }

      db.exec(SCHEMA_DDL);
      this.raw = db;
      this.sqliteVersion = version;

      this.seedMetaIfAbsent("schema_version", DB_SCHEMA_VERSION);
      this.seedMetaIfAbsent("tokenizer_version", TOKENIZER_VERSION);
      this.seedMetaIfAbsent("created_at", new Date().toISOString());
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private seedMetaIfAbsent(key: string, value: string): void {
    this.raw
      .prepare("INSERT OR IGNORE INTO index_meta (key, value) VALUES (?, ?)")
      .run(key, value);
  }

  public getMeta(key: string): string | null {
    const row = this.raw
      .prepare("SELECT value FROM index_meta WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  public setMeta(key: string, value: string): void {
    this.raw
      .prepare(
        "INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(key, value);
  }

  public getAllMeta(): Record<string, string> {
    const rows = this.raw
      .prepare("SELECT key, value FROM index_meta ORDER BY key")
      .all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  }

  public upsertEntry(entry: StoredEntry): void {
    const fm = entry.frontmatter;
    const organizedInt = fm.organized ? 1 : 0;
    const tagsText = fm.tags.join(" ");
    const scopeText = fm.scope.join(" ");
    const searchTokens = tokenizeForSearch(
      [fm.title, fm.summary, entry.body, tagsText, scopeText].join("\n")
    );

    this.raw.exec("BEGIN IMMEDIATE");
    try {
      this.raw
        .prepare(
          `INSERT INTO memory_entries (
            id, type, status, organized, title, summary, body,
            tags_json, scope_json, source_json, relations_json,
            file_path, file_mtime_ms, content_hash, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            type           = excluded.type,
            status         = excluded.status,
            organized      = excluded.organized,
            title          = excluded.title,
            summary        = excluded.summary,
            body           = excluded.body,
            tags_json      = excluded.tags_json,
            scope_json     = excluded.scope_json,
            source_json    = excluded.source_json,
            relations_json = excluded.relations_json,
            file_path      = excluded.file_path,
            file_mtime_ms  = excluded.file_mtime_ms,
            content_hash   = excluded.content_hash,
            created_at     = excluded.created_at,
            updated_at     = excluded.updated_at`
        )
        .run(
          fm.id,
          fm.type,
          fm.status,
          organizedInt,
          fm.title,
          fm.summary,
          entry.body,
          JSON.stringify(fm.tags),
          JSON.stringify(fm.scope),
          JSON.stringify(fm.source),
          JSON.stringify(fm.relations),
          entry.filePath,
          entry.mtimeMs,
          fm.content_hash,
          fm.source.created_at,
          fm.source.updated_at
        );

      this.raw.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(fm.id);
      this.raw
        .prepare(
          `INSERT INTO memory_fts (
            entry_id, title, summary, body, tags_text, scope_text, search_tokens
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(fm.id, fm.title, fm.summary, entry.body, tagsText, scopeText, searchTokens);

      this.raw.exec("COMMIT");
    } catch (err) {
      this.raw.exec("ROLLBACK");
      throw err;
    }
  }

  public deleteEntryById(id: string): void {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      this.raw.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(id);
      this.raw.prepare("DELETE FROM memory_entries WHERE id = ?").run(id);
      this.raw.exec("COMMIT");
    } catch (err) {
      this.raw.exec("ROLLBACK");
      throw err;
    }
  }

  public getEntryById(id: string): IndexedEntryRow | null {
    const row = this.raw
      .prepare("SELECT * FROM memory_entries WHERE id = ?")
      .get(id) as unknown as RawEntryRow | undefined;
    return row ? mapRawEntryRow(row) : null;
  }

  public getAllIndexedFiles(): IndexedFileInfo[] {
    const rows = this.raw
      .prepare(
        "SELECT id, file_path, file_mtime_ms, content_hash FROM memory_entries"
      )
      .all() as Array<{
      id: string;
      file_path: string;
      file_mtime_ms: number;
      content_hash: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      filePath: r.file_path,
      fileMtimeMs: r.file_mtime_ms,
      contentHash: r.content_hash,
    }));
  }

  public getCounts(): MemoryCounts {
    const row = this.raw
      .prepare(
        `SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active,
          COALESCE(SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END), 0) AS superseded,
          COALESCE(SUM(CASE WHEN status = 'pinned' THEN 1 ELSE 0 END), 0) AS pinned,
          COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0) AS archived,
          COALESCE(SUM(CASE WHEN organized = 1 THEN 1 ELSE 0 END), 0) AS organized,
          COALESCE(SUM(CASE WHEN organized = 0 THEN 1 ELSE 0 END), 0) AS unorganized
        FROM memory_entries`
      )
      .get() as {
      total: number;
      active: number;
      superseded: number;
      pinned: number;
      archived: number;
      organized: number;
      unorganized: number;
    };

    const jobRow = this.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM inbox_jobs WHERE status IN ('pending','running','degraded')"
      )
      .get() as { cnt: number };

    return {
      total: row.total,
      active: row.active,
      superseded: row.superseded,
      pinned: row.pinned,
      archived: row.archived,
      organized: row.organized,
      unorganized: row.unorganized,
      pendingJobs: jobRow.cnt,
    };
  }

  public close(): void {
    this.raw.close();
  }
}
