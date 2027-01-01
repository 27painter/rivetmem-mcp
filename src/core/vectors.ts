import type { SQLInputValue } from "node:sqlite";
import type { EmbeddingProvider } from "../providers/dashscope-embedding.js";
import { mapRawEntryRow, type IndexedEntryRow, type MemoryDatabase } from "./db.js";
import type { EntryStatus } from "./markdown-store.js";
import type { EntryType } from "./paths.js";

export const META_EMBEDDING_MODEL_KEY = "embedding_model_id";
export const META_EMBEDDING_DIM_KEY = "embedding_dimensions";
export const META_LAST_REINDEX_KEY = "last_reindex_at";

export class EmbeddingConfigMismatchError extends Error {
  public readonly code = "EMBEDDING_CONFIG_MISMATCH";
  public readonly storedModelId: string | null;
  public readonly storedDimensions: number | null;
  public readonly configuredModelId: string;
  public readonly configuredDimensions: number;

  constructor(params: {
    storedModelId: string | null;
    storedDimensions: number | null;
    configuredModelId: string;
    configuredDimensions: number;
    reason?: string;
  }) {
    const storedDesc = `${params.storedModelId ?? "unset"}/${params.storedDimensions ?? "unset"}`;
    const cfgDesc = `${params.configuredModelId}/${params.configuredDimensions}`;
    super(
      `EMBEDDING_CONFIG_MISMATCH: stored vector config (${storedDesc}) does not match current config (${cfgDesc}).${params.reason ? ` ${params.reason}` : ""} Run "memory reindex --force" to rebuild vectors.`
    );
    this.name = "EmbeddingConfigMismatchError";
    this.storedModelId = params.storedModelId;
    this.storedDimensions = params.storedDimensions;
    this.configuredModelId = params.configuredModelId;
    this.configuredDimensions = params.configuredDimensions;
  }
}

export class VectorBlobCorruptError extends Error {
  public readonly code = "VECTOR_BLOB_CORRUPT";

  constructor(message: string) {
    super(message);
    this.name = "VectorBlobCorruptError";
  }
}

export interface EmbeddingLockStatus {
  status: "unlocked" | "matched" | "mismatch";
  storedModelId: string | null;
  storedDimensions: number | null;
  configuredModelId: string;
  configuredDimensions: number;
  vectorCount: number;
  warning?: string;
}

export function checkEmbeddingLock(
  db: MemoryDatabase,
  configuredModelId: string,
  configuredDimensions: number
): EmbeddingLockStatus {
  const storedModelId = db.getMeta(META_EMBEDDING_MODEL_KEY);
  const rawDim = db.getMeta(META_EMBEDDING_DIM_KEY);
  const parsedDim = rawDim !== null ? Number.parseInt(rawDim, 10) : NaN;
  const storedDimensions = Number.isFinite(parsedDim) ? parsedDim : null;

  const countRow = db.raw
    .prepare("SELECT COUNT(*) AS cnt FROM memory_vectors")
    .get() as { cnt: number };
  const vectorCount = countRow.cnt;

  // First-lock timing: offline initialization with zero vectors stays unlocked.
  if (storedModelId === null && storedDimensions === null && vectorCount === 0) {
    return {
      status: "unlocked",
      storedModelId: null,
      storedDimensions: null,
      configuredModelId,
      configuredDimensions,
      vectorCount: 0,
    };
  }

  const metaMatches =
    storedModelId === configuredModelId &&
    storedDimensions === configuredDimensions;

  const mixedRow = db.raw
    .prepare(
      "SELECT COUNT(*) AS cnt FROM memory_vectors WHERE model_id != ? OR dimensions != ?"
    )
    .get(configuredModelId, configuredDimensions) as { cnt: number };

  if (metaMatches && mixedRow.cnt === 0) {
    return {
      status: "matched",
      storedModelId,
      storedDimensions,
      configuredModelId,
      configuredDimensions,
      vectorCount,
    };
  }

  const reason =
    mixedRow.cnt > 0
      ? `Found ${mixedRow.cnt} vector row(s) with different model_id/dimensions.`
      : undefined;
  const err = new EmbeddingConfigMismatchError({
    storedModelId,
    storedDimensions,
    configuredModelId,
    configuredDimensions,
    reason,
  });

  return {
    status: "mismatch",
    storedModelId,
    storedDimensions,
    configuredModelId,
    configuredDimensions,
    vectorCount,
    warning: err.message,
  };
}

export function encodeFloat32Vector(
  vec: Float32Array,
  expectedDimensions: number
): Uint8Array {
  if (vec.length !== expectedDimensions) {
    throw new VectorBlobCorruptError(
      `Cannot encode vector: expected ${expectedDimensions} dims, got ${vec.length}.`
    );
  }
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) {
      throw new VectorBlobCorruptError(
        `Cannot encode vector: non-finite float at index ${i}.`
      );
    }
  }
  // Copy into a fresh aligned byte buffer so SQLite receives exact byteLength.
  const copy = new Uint8Array(vec.byteLength);
  copy.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  return copy;
}

export function decodeFloat32Vector(
  blob: Uint8Array | ArrayBufferView,
  expectedDimensions: number
): Float32Array {
  const bytes =
    blob instanceof Uint8Array
      ? blob
      : new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  const expectedByteLength = expectedDimensions * 4;
  if (bytes.byteLength !== expectedByteLength) {
    throw new VectorBlobCorruptError(
      `Corrupt vector BLOB: expected ${expectedByteLength} bytes for ${expectedDimensions} dims, got ${bytes.byteLength}.`
    );
  }
  // Guard against unaligned byteOffset (throws RangeError in Float32Array ctor).
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(
      bytes.buffer,
      bytes.byteOffset,
      expectedDimensions
    );
  }
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  return new Float32Array(aligned.buffer, 0, expectedDimensions);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA <= 0 || normB <= 0 || !Number.isFinite(dot)) {
    return 0;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0 || !Number.isFinite(denom)) {
    return 0;
  }
  const sim = dot / denom;
  return Number.isFinite(sim) ? sim : 0;
}

export function buildEmbeddingInputText(entry: {
  title: string;
  summary: string;
  body: string;
  tags: string[];
}): string {
  const tagsLine = entry.tags.length > 0 ? `Tags: ${entry.tags.join(", ")}\n` : "";
  return `${entry.title}\n${entry.summary}\n${tagsLine}${entry.body}`.trim();
}

export interface UpsertVectorsResult {
  embedded: number;
  skipped: number;
  promptTokens: number;
  totalTokens: number;
  latencyMs: number;
  lockedNow: boolean;
}

export async function upsertEntryVectors(
  db: MemoryDatabase,
  entries: Array<{
    id: string;
    contentHash: string;
    title: string;
    summary: string;
    body: string;
    tags: string[];
  }>,
  provider: EmbeddingProvider
): Promise<UpsertVectorsResult> {
  const lock = checkEmbeddingLock(db, provider.modelId, provider.dimensions);
  if (lock.status === "mismatch") {
    throw new EmbeddingConfigMismatchError({
      storedModelId: lock.storedModelId,
      storedDimensions: lock.storedDimensions,
      configuredModelId: provider.modelId,
      configuredDimensions: provider.dimensions,
    });
  }

  if (entries.length === 0) {
    return {
      embedded: 0,
      skipped: 0,
      promptTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      lockedNow: false,
    };
  }

  const checkStmt = db.raw.prepare(
    "SELECT content_hash, model_id, dimensions FROM memory_vectors WHERE entry_id = ?"
  );

  const toEmbed: typeof entries = [];
  let skipped = 0;

  for (const entry of entries) {
    const existing = checkStmt.get(entry.id) as
      | { content_hash: string; model_id: string; dimensions: number }
      | undefined;
    if (
      existing &&
      existing.content_hash === entry.contentHash &&
      existing.model_id === provider.modelId &&
      existing.dimensions === provider.dimensions
    ) {
      skipped += 1;
      continue;
    }
    toEmbed.push(entry);
  }

  if (toEmbed.length === 0) {
    return {
      embedded: 0,
      skipped,
      promptTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      lockedNow: false,
    };
  }

  const texts = toEmbed.map(buildEmbeddingInputText);
  const batch = await provider.embed(texts);
  const now = new Date().toISOString();

  let lockedNow = false;
  db.raw.exec("BEGIN IMMEDIATE");
  try {
    if (lock.status === "unlocked") {
      db.setMeta(META_EMBEDDING_MODEL_KEY, provider.modelId);
      db.setMeta(META_EMBEDDING_DIM_KEY, String(provider.dimensions));
      lockedNow = true;
    }

    const upsertStmt = db.raw.prepare(
      `INSERT INTO memory_vectors (
        entry_id, model_id, dimensions, content_hash, vec_f32, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET
        model_id     = excluded.model_id,
        dimensions   = excluded.dimensions,
        content_hash = excluded.content_hash,
        vec_f32      = excluded.vec_f32,
        updated_at   = excluded.updated_at`
    );

    for (let i = 0; i < toEmbed.length; i++) {
      const entry = toEmbed[i]!;
      const blob = encodeFloat32Vector(batch.vectors[i]!, provider.dimensions);
      upsertStmt.run(
        entry.id,
        provider.modelId,
        provider.dimensions,
        entry.contentHash,
        blob,
        now
      );
    }

    db.raw.exec("COMMIT");
  } catch (err) {
    db.raw.exec("ROLLBACK");
    throw err;
  }

  return {
    embedded: toEmbed.length,
    skipped,
    promptTokens: batch.promptTokens,
    totalTokens: batch.totalTokens,
    latencyMs: batch.latencyMs,
    lockedNow,
  };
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

export interface SearchVectorsOptions {
  modelId: string;
  dimensions: number;
  topK?: number;
  types?: EntryType[];
  scope?: string[];
  includeSuperseded?: boolean;
}

export interface VectorHit {
  entry: IndexedEntryRow;
  rank: number;
  score: number;
  scopeMatched: boolean;
}

export function searchVectors(
  db: MemoryDatabase,
  queryVector: Float32Array,
  options: SearchVectorsOptions
): VectorHit[] {
  const lock = checkEmbeddingLock(db, options.modelId, options.dimensions);
  if (lock.status === "mismatch") {
    throw new EmbeddingConfigMismatchError({
      storedModelId: lock.storedModelId,
      storedDimensions: lock.storedDimensions,
      configuredModelId: options.modelId,
      configuredDimensions: options.dimensions,
    });
  }
  if (lock.status === "unlocked") {
    return [];
  }
  if (queryVector.length !== options.dimensions) {
    throw new VectorBlobCorruptError(
      `Query vector dimension mismatch: expected ${options.dimensions}, got ${queryVector.length}.`
    );
  }

  const allowedStatuses: EntryStatus[] = options.includeSuperseded
    ? ["active", "pinned", "superseded"]
    : ["active", "pinned"];
  const params: SQLInputValue[] = [options.modelId, options.dimensions, ...allowedStatuses];
  let where = `v.model_id = ? AND v.dimensions = ? AND e.status IN (${allowedStatuses
    .map(() => "?")
    .join(", ")})`;

  if (options.types && options.types.length > 0) {
    where += ` AND e.type IN (${options.types.map(() => "?").join(", ")})`;
    params.push(...options.types);
  }

  const sql = `
    SELECT
      e.id, e.type, e.status, e.organized, e.title, e.summary, e.body,
      e.tags_json, e.scope_json, e.source_json, e.relations_json,
      e.file_path, e.file_mtime_ms, e.content_hash, e.created_at, e.updated_at,
      v.vec_f32
    FROM memory_entries e
    INNER JOIN memory_vectors v
      ON v.entry_id = e.id AND v.content_hash = e.content_hash
    WHERE ${where}
  `;

  const rows = db.raw.prepare(sql).all(...params) as Array<
    Record<string, unknown> & { vec_f32: Uint8Array }
  >;

  const scored: Array<{ entry: IndexedEntryRow; score: number }> = [];
  for (const row of rows) {
    const vec = decodeFloat32Vector(row.vec_f32, options.dimensions);
    const score = cosineSimilarity(queryVector, vec);
    const entry = mapRawEntryRow(
      row as unknown as Parameters<typeof mapRawEntryRow>[0]
    );
    scored.push({ entry, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  const topK = options.topK ?? 20;
  return scored.slice(0, topK).map((item, idx) => ({
    entry: item.entry,
    rank: idx + 1,
    score: Number(item.score.toFixed(6)),
    scopeMatched: hasScopeOverlap(item.entry.scope, options.scope),
  }));
}

function estimateTextTokensRough(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export interface ReindexPlan {
  previousModelId: string | null;
  previousDimensions: number | null;
  targetModelId: string;
  targetDimensions: number;
  existingVectorCount: number;
  entryCount: number;
  estimatedTokens: number;
  dryRun: true;
}

export function planReindex(
  db: MemoryDatabase,
  targetModelId: string,
  targetDimensions: number
): ReindexPlan {
  const storedModelId = db.getMeta(META_EMBEDDING_MODEL_KEY);
  const rawDim = db.getMeta(META_EMBEDDING_DIM_KEY);
  const parsedDim = rawDim !== null ? Number.parseInt(rawDim, 10) : NaN;
  const previousDimensions = Number.isFinite(parsedDim) ? parsedDim : null;

  const vecCountRow = db.raw
    .prepare("SELECT COUNT(*) AS cnt FROM memory_vectors")
    .get() as { cnt: number };

  const entries = db.raw
    .prepare(
      "SELECT title, summary, body, tags_json FROM memory_entries WHERE status IN ('active', 'pinned')"
    )
    .all() as Array<{
    title: string;
    summary: string;
    body: string;
    tags_json: string;
  }>;

  let estimatedTokens = 0;
  for (const e of entries) {
    const tags = JSON.parse(e.tags_json) as string[];
    const text = buildEmbeddingInputText({
      title: e.title,
      summary: e.summary,
      body: e.body,
      tags,
    });
    estimatedTokens += estimateTextTokensRough(text);
  }

  return {
    previousModelId: storedModelId,
    previousDimensions,
    targetModelId,
    targetDimensions,
    existingVectorCount: vecCountRow.cnt,
    entryCount: entries.length,
    estimatedTokens,
    dryRun: true,
  };
}

export interface ReindexResult {
  previousModelId: string | null;
  previousDimensions: number | null;
  targetModelId: string;
  targetDimensions: number;
  reindexedCount: number;
  promptTokens: number;
  totalTokens: number;
  latencyMs: number;
  batchCount: number;
}

export async function executeReindexForce(
  db: MemoryDatabase,
  provider: EmbeddingProvider
): Promise<ReindexResult> {
  const storedModelId = db.getMeta(META_EMBEDDING_MODEL_KEY);
  const rawDim = db.getMeta(META_EMBEDDING_DIM_KEY);
  const parsedDim = rawDim !== null ? Number.parseInt(rawDim, 10) : NaN;
  const previousDimensions = Number.isFinite(parsedDim) ? parsedDim : null;

  const rows = db.raw
    .prepare(
      "SELECT id, content_hash, title, summary, body, tags_json FROM memory_entries WHERE status IN ('active', 'pinned') ORDER BY id"
    )
    .all() as Array<{
    id: string;
    content_hash: string;
    title: string;
    summary: string;
    body: string;
    tags_json: string;
  }>;

  const texts = rows.map((row) =>
    buildEmbeddingInputText({
      title: row.title,
      summary: row.summary,
      body: row.body,
      tags: JSON.parse(row.tags_json) as string[],
    })
  );

  // Phase 1: Fetch ALL new vectors before touching SQLite.
  // Any network/timeout/dimension failure leaves existing vectors and index_meta intact.
  const batch = await provider.embed(texts);
  const now = new Date().toISOString();

  // Phase 2: Atomic swap inside a single transaction.
  db.raw.exec("BEGIN IMMEDIATE");
  try {
    db.raw.prepare("DELETE FROM memory_vectors").run();

    const insertStmt = db.raw.prepare(
      `INSERT INTO memory_vectors (
        entry_id, model_id, dimensions, content_hash, vec_f32, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const blob = encodeFloat32Vector(batch.vectors[i]!, provider.dimensions);
      insertStmt.run(
        row.id,
        provider.modelId,
        provider.dimensions,
        row.content_hash,
        blob,
        now
      );
    }

    db.setMeta(META_EMBEDDING_MODEL_KEY, provider.modelId);
    db.setMeta(META_EMBEDDING_DIM_KEY, String(provider.dimensions));
    db.setMeta(META_LAST_REINDEX_KEY, now);
    db.raw.exec("COMMIT");
  } catch (err) {
    db.raw.exec("ROLLBACK");
    throw err;
  }

  return {
    previousModelId: storedModelId,
    previousDimensions,
    targetModelId: provider.modelId,
    targetDimensions: provider.dimensions,
    reindexedCount: rows.length,
    promptTokens: batch.promptTokens,
    totalTokens: batch.totalTokens,
    latencyMs: batch.latencyMs,
    batchCount: batch.batchCount,
  };
}
