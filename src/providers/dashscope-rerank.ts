import type { RerankProtocol } from "../config/schema.js";
import type {
  CircuitBreakerManager,
} from "../core/circuit-breaker.js";
import { CircuitOpenError } from "../core/circuit-breaker.js";
import type { RerankHook } from "../core/hybrid.js";
import {
  classifyHttpStatus,
  isAbortOrTimeoutError,
  isRetryableCategory,
  truncateErrorBody,
  type ProviderErrorCategory,
} from "./errors.js";
import type { UsageLedger } from "./usage-ledger.js";

export class RerankProviderError extends Error {
  public readonly code = "RERANK_PROVIDER_ERROR";
  public readonly category: ProviderErrorCategory;
  public readonly httpStatus?: number;
  public readonly retryable: boolean;

  constructor(
    category: ProviderErrorCategory,
    message: string,
    options: { httpStatus?: number; retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "RerankProviderError";
    this.category = category;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? isRetryableCategory(category);
  }
}

export interface RerankUrlValidation {
  ok: boolean;
  url: string;
  protocol: RerankProtocol;
  warning?: string;
}

export function validateRerankUrlProtocol(
  url: string,
  protocol: RerankProtocol
): RerankUrlValidation {
  const clean = url.trim();
  try {
    new URL(clean);
  } catch {
    return {
      ok: false,
      url: clean,
      protocol,
      warning: `Invalid Rerank URL syntax: "${clean}".`,
    };
  }

  if (clean.includes("/compatible-mode/")) {
    return {
      ok: false,
      url: clean,
      protocol,
      warning: `Invalid Rerank URL "${clean}": DashScope rerank uses "/compatible-api/v1/reranks" (NOT "/compatible-mode/v1/reranks").`,
    };
  }

  if (
    protocol === "dashscope-compatible" &&
    clean.includes("/api/v1/services/rerank/")
  ) {
    return {
      ok: false,
      url: clean,
      protocol,
      warning: `Rerank URL "${clean}" looks like dashscope-native, but rerank.protocol is "dashscope-compatible".`,
    };
  }

  if (
    protocol === "dashscope-native" &&
    clean.includes("/compatible-api/v1/reranks")
  ) {
    return {
      ok: false,
      url: clean,
      protocol,
      warning: `Rerank URL "${clean}" looks like dashscope-compatible, but rerank.protocol is "dashscope-native".`,
    };
  }

  return { ok: true, url: clean, protocol };
}

export interface RerankResultItem {
  index: number;
  relevanceScore: number;
}

export interface RerankResponse {
  model: string;
  results: RerankResultItem[];
  totalTokens: number;
  latencyMs: number;
  droppedDocCount: number;
}

export interface RerankRequest {
  query: string;
  documents: string[];
  topN?: number;
  returnDocuments?: boolean;
  instruct?: string;
}

export interface RerankProvider {
  readonly model: string;
  readonly protocol: RerankProtocol;
  rerank(request: RerankRequest): Promise<RerankResponse>;
}

export interface DashScopeRerankClientOptions {
  url: string;
  protocol: RerankProtocol;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxDocChars?: number;
  maxDocs?: number;
  maxSingleItemTokens?: number;
  maxTotalTokens?: number;
  instruct?: string;
  fetchFn?: typeof fetch;
}

function estimateTokensSimple(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

function clipToMaxTokens(text: string, maxChars: number, maxTokens: number): string {
  let clipped = text.length > maxChars ? text.slice(0, maxChars) : text;
  if (estimateTokensSimple(clipped) <= maxTokens) return clipped;
  // Shrink proportionally if dense CJK pushed token count above limit.
  const ratio = maxTokens / Math.max(1, estimateTokensSimple(clipped));
  clipped = clipped.slice(0, Math.max(1, Math.floor(clipped.length * ratio * 0.9)));
  return clipped;
}

export class DashScopeRerankClient implements RerankProvider {
  public readonly url: string;
  public readonly protocol: RerankProtocol;
  public readonly model: string;
  public readonly timeoutMs: number;
  public readonly maxDocChars: number;
  public readonly maxDocs: number;
  public readonly maxSingleItemTokens: number;
  public readonly maxTotalTokens: number;
  public readonly defaultInstruct?: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: DashScopeRerankClientOptions) {
    const check = validateRerankUrlProtocol(options.url, options.protocol);
    if (!check.ok) {
      throw new RerankProviderError(
        "bad_request",
        check.warning ?? "Invalid Rerank URL/protocol configuration.",
        { retryable: false }
      );
    }

    this.url = check.url.replace(/\/+$/, "");
    this.protocol = options.protocol;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 5000);
    this.maxDocChars = Math.max(1, options.maxDocChars ?? 2000);
    this.maxDocs = Math.min(500, Math.max(1, options.maxDocs ?? 500));
    this.maxSingleItemTokens = Math.min(
      29_000,
      Math.max(64, options.maxSingleItemTokens ?? 28_000)
    );
    this.maxTotalTokens = Math.min(
      115_000,
      Math.max(512, options.maxTotalTokens ?? 100_000)
    );
    this.defaultInstruct = options.instruct;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async rerank(request: RerankRequest): Promise<RerankResponse> {
    if (request.documents.length === 0) {
      return {
        model: this.model,
        results: [],
        totalTokens: 0,
        latencyMs: 0,
        droppedDocCount: 0,
      };
    }

    const query = clipToMaxTokens(
      request.query,
      this.maxDocChars,
      this.maxSingleItemTokens
    );
    const queryTokens = estimateTokensSimple(query);

    // Pre-send per-item clipping + total token guard: queryTokens * N + sum(docTokens) <= maxTotalTokens
    const acceptedDocs: string[] = [];
    let sumDocTokens = 0;
    const capDocs = Math.min(request.documents.length, this.maxDocs);

    for (let i = 0; i < capDocs; i++) {
      const clipped = clipToMaxTokens(
        request.documents[i]!,
        this.maxDocChars,
        this.maxSingleItemTokens
      );
      const docTokens = estimateTokensSimple(clipped);
      const nextCount = acceptedDocs.length + 1;
      const projectedTotal = queryTokens * nextCount + (sumDocTokens + docTokens);
      if (acceptedDocs.length > 0 && projectedTotal > this.maxTotalTokens) {
        break;
      }
      acceptedDocs.push(clipped);
      sumDocTokens += docTokens;
    }

    const droppedDocCount = request.documents.length - acceptedDocs.length;
    const topN = Math.min(
      request.topN ?? acceptedDocs.length,
      acceptedDocs.length
    );
    const returnDocuments = request.returnDocuments ?? false;
    const instruct = request.instruct ?? this.defaultInstruct;

    const payload: Record<string, unknown> =
      this.protocol === "dashscope-compatible"
        ? {
            model: this.model,
            query,
            documents: acceptedDocs,
            top_n: topN,
            return_documents: returnDocuments,
            ...(instruct ? { instruct } : {}),
          }
        : {
            model: this.model,
            input: {
              query,
              documents: acceptedDocs,
            },
            parameters: {
              top_n: topN,
              return_documents: returnDocuments,
              ...(instruct ? { instruct } : {}),
            },
          };

    const started = performance.now();
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new RerankProviderError(
          "timeout",
          `Rerank request timed out after ${this.timeoutMs}ms.`,
          { retryable: true, cause: err }
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new RerankProviderError(
        "network",
        `Rerank network request failed: ${message}`,
        { retryable: true, cause: err }
      );
    }

    const rawText = await response.text();
    if (!response.ok) {
      const category = classifyHttpStatus(response.status);
      throw new RerankProviderError(
        category,
        `Rerank HTTP ${response.status}: ${truncateErrorBody(rawText)}`,
        { httpStatus: response.status }
      );
    }

    let parsed: {
      model?: unknown;
      results?: unknown;
      output?: { results?: unknown };
      usage?: { total_tokens?: unknown; prompt_tokens?: unknown };
    };
    try {
      parsed = JSON.parse(rawText) as typeof parsed;
    } catch (err) {
      throw new RerankProviderError(
        "invalid_response",
        "Rerank response body is not valid JSON.",
        { retryable: false, cause: err }
      );
    }

    const rawResults =
      this.protocol === "dashscope-compatible"
        ? parsed.results
        : parsed.output?.results;
    if (!Array.isArray(rawResults)) {
      throw new RerankProviderError(
        "invalid_response",
        `Rerank response (${this.protocol}) is missing results array.`,
        { retryable: false }
      );
    }

    const seenIndices = new Set<number>();
    const results: RerankResultItem[] = [];
    for (const item of rawResults) {
      if (typeof item !== "object" || item === null) {
        throw new RerankProviderError(
          "invalid_response",
          "Rerank result entry is not an object.",
          { retryable: false }
        );
      }
      const rec = item as { index?: unknown; relevance_score?: unknown };
      if (
        typeof rec.index !== "number" ||
        !Number.isInteger(rec.index) ||
        rec.index < 0 ||
        rec.index >= acceptedDocs.length
      ) {
        throw new RerankProviderError(
          "invalid_response",
          `Rerank result has out-of-bounds index: ${String(rec.index)}.`,
          { retryable: false }
        );
      }
      if (seenIndices.has(rec.index)) {
        throw new RerankProviderError(
          "invalid_response",
          `Rerank result contains duplicate index: ${rec.index}.`,
          { retryable: false }
        );
      }
      if (
        typeof rec.relevance_score !== "number" ||
        !Number.isFinite(rec.relevance_score)
      ) {
        throw new RerankProviderError(
          "invalid_response",
          `Rerank result at index ${rec.index} has non-finite relevance_score.`,
          { retryable: false }
        );
      }
      seenIndices.add(rec.index);
      results.push({
        index: rec.index,
        relevanceScore: rec.relevance_score,
      });
    }

    results.sort((a, b) => b.relevanceScore - a.relevanceScore);

    const totalTokens =
      typeof parsed.usage?.total_tokens === "number" &&
      Number.isFinite(parsed.usage.total_tokens)
        ? parsed.usage.total_tokens
        : typeof parsed.usage?.prompt_tokens === "number" &&
            Number.isFinite(parsed.usage.prompt_tokens)
          ? parsed.usage.prompt_tokens
          : 0;

    return {
      model:
        typeof parsed.model === "string" && parsed.model.length > 0
          ? parsed.model
          : this.model,
      results,
      totalTokens,
      latencyMs: Math.round(performance.now() - started),
      droppedDocCount,
    };
  }
}

export function createRerankHook(params: {
  provider: RerankProvider;
  circuitBreaker?: CircuitBreakerManager | null;
  usageLedger?: UsageLedger | null;
}): RerankHook {
  const { provider, circuitBreaker, usageLedger } = params;
  return async ({ query, candidates, topN }) => {
    if (circuitBreaker) {
      try {
        circuitBreaker.allowRequest("rerank");
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          usageLedger?.record({
            service: "rerank",
            op: "rerank_skipped",
            model: provider.model,
            status: "circuit_open",
            latencyMs: 0,
          });
        }
        throw err;
      }
    }

    const started = performance.now();
    try {
      const res = await provider.rerank({
        query,
        documents: candidates.map((c) => c.document),
        topN,
        returnDocuments: false,
      });
      circuitBreaker?.recordSuccess("rerank");
      usageLedger?.record({
        service: "rerank",
        op: "rerank",
        model: res.model,
        status: "ok",
        latencyMs: res.latencyMs,
        promptTokens: res.totalTokens,
      });
      return {
        orderedIds: res.results.map((r) => ({
          id: candidates[r.index]!.id,
          score: r.relevanceScore,
        })),
        tokensUsed: res.totalTokens,
      };
    } catch (err) {
      const category: ProviderErrorCategory =
        err instanceof RerankProviderError ? err.category : "network";
      const msg = err instanceof Error ? err.message : String(err);
      circuitBreaker?.recordFailure("rerank", category, msg);
      usageLedger?.record({
        service: "rerank",
        op: "rerank",
        model: provider.model,
        status: category === "timeout" ? "timeout" : "error",
        errorCategory: category,
        latencyMs: Math.round(performance.now() - started),
      });
      throw err;
    }
  };
}
