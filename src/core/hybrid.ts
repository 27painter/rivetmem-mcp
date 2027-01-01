import type { AppConfig } from "../config/schema.js";
import {
  EmbeddingProviderError,
  type EmbeddingProvider,
} from "../providers/dashscope-embedding.js";
import type { ProviderErrorCategory } from "../providers/errors.js";
import type { UsageLedger } from "../providers/usage-ledger.js";
import { CircuitOpenError } from "./circuit-breaker.js";
import type { IndexedEntryRow, MemoryDatabase } from "./db.js";
import { searchFts, type FtsHit } from "./fts.js";
import type { EntryStatus } from "./markdown-store.js";
import type { EntryType } from "./paths.js";
import { checkEmbeddingLock, searchVectors, type VectorHit } from "./vectors.js";

export function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export interface RerankCandidate {
  id: string;
  document: string;
  score: number;
}

export interface RerankHookResult {
  orderedIds: Array<{ id: string; score: number }>;
  tokensUsed?: number;
}

export type RerankHook = (params: {
  query: string;
  candidates: RerankCandidate[];
  topN: number;
}) => Promise<RerankHookResult>;

export interface HybridResultCard {
  id: string;
  type: EntryType;
  status: EntryStatus;
  organized: boolean;
  title: string;
  summary: string;
  tags: string[];
  scope: string[];
  filePath: string;
  createdAt: string;
  updatedAt: string;
  score: number;
  ftsRank: number | null;
  vecRank: number | null;
  scopeMatched: boolean;
  supersededBy: string | null;
  body?: string;
}

export interface HybridSearchMeta {
  mode: "hybrid" | "fts_only";
  reranked: boolean;
  degraded: boolean;
  warnings: string[];
  latencyMs: number;
  estimatedTokens: number;
  tokenBudget: number;
  ftsHitCount: number;
  vecHitCount: number;
}

export interface HybridSearchResult {
  items: HybridResultCard[];
  truncatedIds: string[];
  omittedFullIds: string[];
  meta: HybridSearchMeta;
}

export interface HybridSearchOptions {
  query: string;
  types?: EntryType[];
  scope?: string[];
  includeSuperseded?: boolean;
  topK?: number;
  tokenBudget?: number;
  useRerank?: boolean;
  embeddingProvider?: EmbeddingProvider | null;
  rerankHook?: RerankHook | null;
  usageLedger?: UsageLedger | null;
  nowMs?: number;
}

function truncateWarning(msg: string, max = 500): string {
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...[truncated]` : clean;
}

function computeProgressTimeDecay(
  entry: IndexedEntryRow,
  nowMs: number,
  halfLifeDays: number,
  floor: number
): number {
  // Engineering decisions, gotchas, and conventions never decay with age.
  if (entry.type !== "progress") return 1.0;

  const updatedMs = Date.parse(entry.updatedAt);
  if (!Number.isFinite(updatedMs)) return 1.0;

  const ageDays = Math.max(0, (nowMs - updatedMs) / (1000 * 60 * 60 * 24));
  const raw = Math.pow(0.5, ageDays / halfLifeDays);
  const clamped = Math.max(floor, Math.min(1.0, raw));
  return Number.isFinite(clamped) ? clamped : 1.0;
}

function formatCardTokenEstimate(card: HybridResultCard): number {
  const header = [
    card.id,
    card.type,
    card.status,
    card.title,
    card.summary,
    card.tags.join(" "),
    card.scope.join(" "),
    card.filePath,
  ].join(" ");
  return estimateTokens(header) + 12; // small structural JSON overhead
}

export async function hybridSearch(
  db: MemoryDatabase,
  config: AppConfig,
  options: HybridSearchOptions
): Promise<HybridSearchResult> {
  const started = performance.now();
  const warnings: string[] = [];
  let degraded = false;
  let mode: "hybrid" | "fts_only" = "fts_only";
  let reranked = false;

  const topK = options.topK ?? 10;
  const includeSuperseded = options.includeSuperseded ?? false;
  const tokenBudget = Math.min(
    Math.max(1, options.tokenBudget ?? config.storage.defaultTokenBudget),
    config.storage.maxTokenBudget
  );
  const nowMs = options.nowMs ?? Date.now();

  // 1. Always-on FTS5 / BM25 lexical recall
  const ftsHits: FtsHit[] = searchFts(db, {
    query: options.query,
    topK: config.retrieval.ftsTopK,
    types: options.types,
    scope: options.scope,
    includeSuperseded,
  });

  // 2. Optional vector recall (when enabled, unlocked/matched, and provider supplied)
  let vecHits: VectorHit[] = [];
  if (config.embedding.enabled && options.embeddingProvider) {
    const provider = options.embeddingProvider;
    const lock = checkEmbeddingLock(db, provider.modelId, provider.dimensions);

    if (lock.status === "mismatch") {
      degraded = true;
      mode = "fts_only";
      warnings.push(
        lock.warning ??
          `EMBEDDING_CONFIG_MISMATCH: skipping vector recall; run "memory reindex --force".`
      );
    } else if (lock.status === "unlocked") {
      mode = "fts_only";
    } else {
      const embedStarted = performance.now();
      let embedRecorded = false;
      try {
        const embResult = await provider.embed([options.query]);
        const queryVec = embResult.vectors[0];
        if (!queryVec) {
          throw new EmbeddingProviderError(
            "invalid_response",
            "Embedding provider returned empty vector for query.",
            { retryable: false }
          );
        }
        options.usageLedger?.record({
          service: "embedding",
          op: "embed_query",
          model: embResult.model || provider.modelId,
          status: "ok",
          errorCategory: null,
          latencyMs: embResult.latencyMs,
          promptTokens: embResult.promptTokens,
        });
        embedRecorded = true;
        vecHits = searchVectors(db, queryVec, {
          modelId: provider.modelId,
          dimensions: provider.dimensions,
          topK: config.retrieval.vecTopK,
          types: options.types,
          scope: options.scope,
          includeSuperseded,
        });
        mode = "hybrid";
      } catch (err) {
        degraded = true;
        mode = "fts_only";
        if (!embedRecorded) {
          if (err instanceof CircuitOpenError) {
            if (!err.usageRecorded) {
              options.usageLedger?.record({
                service: "embedding",
                op: "embed_query",
                model: provider.modelId,
                status: "circuit_open",
                errorCategory: null,
                latencyMs: 0,
              });
            }
          } else {
            const category: ProviderErrorCategory =
              err instanceof EmbeddingProviderError ? err.category : "network";
            options.usageLedger?.record({
              service: "embedding",
              op: "embed_query",
              model: provider.modelId,
              status: category === "timeout" ? "timeout" : "error",
              errorCategory: category,
              latencyMs: Math.round(performance.now() - embedStarted),
            });
          }
        }
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`Vector recall degraded to fts_only: ${truncateWarning(message, 500)}`);
      }
    }
  }

  // 3. Weighted RRF Fusion (NaN-safe for FTS-only or Vector-only hits)
  interface CandidateAccum {
    entry: IndexedEntryRow;
    ftsRank: number | null;
    vecRank: number | null;
    scopeMatched: boolean;
    score: number;
  }

  const byId = new Map<string, CandidateAccum>();
  const rrfK = config.retrieval.rrfK;
  const ftsW = config.retrieval.ftsWeight;
  const vecW = config.retrieval.vecWeight;

  for (const hit of ftsHits) {
    const rrfPart = ftsW / (rrfK + hit.rank);
    byId.set(hit.entry.id, {
      entry: hit.entry,
      ftsRank: hit.rank,
      vecRank: null,
      scopeMatched: hit.scopeMatched,
      score: Number.isFinite(rrfPart) ? rrfPart : 0,
    });
  }

  for (const hit of vecHits) {
    const rrfPart = vecW / (rrfK + hit.rank);
    const existing = byId.get(hit.entry.id);
    if (existing) {
      existing.vecRank = hit.rank;
      existing.scopeMatched = existing.scopeMatched || hit.scopeMatched;
      existing.score += Number.isFinite(rrfPart) ? rrfPart : 0;
    } else {
      byId.set(hit.entry.id, {
        entry: hit.entry,
        ftsRank: null,
        vecRank: hit.rank,
        scopeMatched: hit.scopeMatched,
        score: Number.isFinite(rrfPart) ? rrfPart : 0,
      });
    }
  }

  let ranked = [...byId.values()].map((acc) => {
    const statusMult =
      acc.entry.status === "superseded"
        ? config.retrieval.supersededMultiplier
        : 1.0;
    const scopeMult = acc.scopeMatched ? config.retrieval.scopeBoost : 1.0;
    const timeMult = computeProgressTimeDecay(
      acc.entry,
      nowMs,
      config.retrieval.progressHalfLifeDays,
      config.retrieval.progressDecayFloor
    );
    const rawScore = acc.score * statusMult * scopeMult * timeMult;
    return {
      ...acc,
      score: Number.isFinite(rawScore) ? Number(rawScore.toFixed(6)) : 0,
    };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  // 4. Optional Rerank hook (M4 plugs DashScopeRerankClient here)
  const shouldRerank = options.useRerank ?? config.rerank.enabled;
  if (shouldRerank && options.rerankHook && ranked.length > 1) {
    const pool = ranked.slice(0, config.rerank.topKIn);
    const poolById = new Map(pool.map((c) => [c.entry.id, c]));
    try {
      const hookResult = await options.rerankHook({
        query: options.query,
        candidates: pool.map((c) => ({
          id: c.entry.id,
          document: `${c.entry.title}\n${c.entry.summary}\n${c.entry.body}`.slice(
            0,
            config.rerank.maxDocChars
          ),
          score: c.score,
        })),
        topN: Math.min(config.rerank.topNOut, topK),
      });

      const reordered: typeof ranked = [];
      const placed = new Set<string>();
      for (const item of hookResult.orderedIds) {
        const match = poolById.get(item.id);
        if (!match || placed.has(item.id)) continue;
        placed.add(item.id);
        reordered.push({
          ...match,
          score: Number.isFinite(item.score)
            ? Number(item.score.toFixed(6))
            : match.score,
        });
      }
      for (const orig of ranked) {
        if (!placed.has(orig.entry.id)) {
          reordered.push(orig);
        }
      }
      ranked = reordered;
      reranked = true;
    } catch (err) {
      degraded = true;
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Rerank failed; fell back to RRF order: ${message}`);
    }
  }

  // 5. Progressive Disclosure & Token Budget Packing
  const topCandidates = ranked.slice(0, topK);
  const items: HybridResultCard[] = [];
  const truncatedIds: string[] = [];
  let usedTokens = 0;

  for (const cand of topCandidates) {
    const card: HybridResultCard = {
      id: cand.entry.id,
      type: cand.entry.type,
      status: cand.entry.status,
      organized: cand.entry.organized,
      title: cand.entry.title,
      summary: cand.entry.summary,
      tags: cand.entry.tags,
      scope: cand.entry.scope,
      filePath: cand.entry.filePath,
      createdAt: cand.entry.createdAt,
      updatedAt: cand.entry.updatedAt,
      score: cand.score,
      ftsRank: cand.ftsRank,
      vecRank: cand.vecRank,
      scopeMatched: cand.scopeMatched,
      supersededBy: cand.entry.relations.superseded_by,
    };

    const cardTokens = formatCardTokenEstimate(card);
    if (items.length > 0 && usedTokens + cardTokens > tokenBudget) {
      truncatedIds.push(card.id);
      continue;
    }
    items.push(card);
    usedTokens += cardTokens;
  }

  // Second pass: expand full body on top items while budget allows.
  const maxExpanded = config.storage.maxExpandedFullEntries;
  let expandedCount = 0;
  const omittedFullIds: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const card = items[i]!;
    const sourceEntry = topCandidates.find((c) => c.entry.id === card.id)?.entry;
    const bodyText = sourceEntry?.body ?? "";
    const bodyTokens = estimateTokens(bodyText);

    if (
      expandedCount < maxExpanded &&
      bodyText.length > 0 &&
      usedTokens + bodyTokens <= tokenBudget
    ) {
      card.body = bodyText;
      usedTokens += bodyTokens;
      expandedCount += 1;
    } else {
      omittedFullIds.push(card.id);
    }
  }

  return {
    items,
    truncatedIds,
    omittedFullIds,
    meta: {
      mode,
      reranked,
      degraded,
      warnings,
      latencyMs: Math.round(performance.now() - started),
      estimatedTokens: usedTokens,
      tokenBudget,
      ftsHitCount: ftsHits.length,
      vecHitCount: vecHits.length,
    },
  };
}
