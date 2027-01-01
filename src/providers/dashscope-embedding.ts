import {
  classifyHttpStatus,
  isAbortOrTimeoutError,
  isRetryableCategory,
  truncateErrorBody,
  type ProviderErrorCategory,
} from "./errors.js";

export type EmbeddingErrorCategory = ProviderErrorCategory;

export class EmbeddingProviderError extends Error {
  public readonly code = "EMBEDDING_PROVIDER_ERROR";
  public readonly category: EmbeddingErrorCategory;
  public readonly httpStatus?: number;
  public readonly retryable: boolean;

  constructor(
    category: EmbeddingErrorCategory,
    message: string,
    options: { httpStatus?: number; retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "EmbeddingProviderError";
    this.category = category;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? isRetryableCategory(category);
  }
}

export interface EmbeddingBatchResult {
  vectors: Float32Array[];
  model: string;
  dimensions: number;
  promptTokens: number;
  totalTokens: number;
  latencyMs: number;
  batchCount: number;
}

export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<EmbeddingBatchResult>;
}

export interface DashScopeEmbeddingClientOptions {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  dimensions: number;
  batchSize?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class DashScopeEmbeddingClient implements EmbeddingProvider {
  public readonly modelId: string;
  public readonly dimensions: number;
  public readonly batchSize: number;
  public readonly timeoutMs: number;
  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: DashScopeEmbeddingClientOptions) {
    const cleanBase = options.baseUrl.replace(/\/+$/, "");
    this.endpointUrl = `${cleanBase}/embeddings`;
    this.apiKey = options.apiKey;
    this.modelId = options.modelId;
    this.dimensions = options.dimensions;
    this.batchSize = Math.max(1, options.batchSize ?? 10);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 5000);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async embed(texts: string[]): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return {
        vectors: [],
        model: this.modelId,
        dimensions: this.dimensions,
        promptTokens: 0,
        totalTokens: 0,
        latencyMs: 0,
        batchCount: 0,
      };
    }

    const totalStarted = performance.now();
    const allVectors: Float32Array[] = [];
    let promptTokens = 0;
    let totalTokens = 0;
    let returnedModel = this.modelId;
    let batchCount = 0;

    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const chunk = texts.slice(offset, offset + this.batchSize);
      const batch = await this.embedSingleBatch(chunk);
      allVectors.push(...batch.vectors);
      promptTokens += batch.promptTokens;
      totalTokens += batch.totalTokens;
      returnedModel = batch.model;
      batchCount += 1;
    }

    return {
      vectors: allVectors,
      model: returnedModel,
      dimensions: this.dimensions,
      promptTokens,
      totalTokens,
      latencyMs: Math.round(performance.now() - totalStarted),
      batchCount,
    };
  }

  private async embedSingleBatch(chunk: string[]): Promise<{
    vectors: Float32Array[];
    model: string;
    promptTokens: number;
    totalTokens: number;
  }> {
    let response: Response;
    try {
      // Each HTTP batch request gets its own independent timeoutMs timer.
      response = await this.fetchFn(this.endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.modelId,
          input: chunk,
          dimensions: this.dimensions,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new EmbeddingProviderError(
          "timeout",
          `Embedding request timed out after ${this.timeoutMs}ms.`,
          { retryable: true, cause: err }
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new EmbeddingProviderError(
        "network",
        `Embedding network request failed: ${message}`,
        { retryable: true, cause: err }
      );
    }

    const rawText = await response.text();
    if (!response.ok) {
      const category = classifyHttpStatus(response.status);
      throw new EmbeddingProviderError(
        category,
        `Embedding HTTP ${response.status}: ${truncateErrorBody(rawText)}`,
        { httpStatus: response.status }
      );
    }

    let parsed: {
      model?: unknown;
      data?: unknown;
      usage?: { prompt_tokens?: unknown; total_tokens?: unknown };
    };
    try {
      parsed = JSON.parse(rawText) as typeof parsed;
    } catch (err) {
      throw new EmbeddingProviderError(
        "invalid_response",
        "Embedding response body is not valid JSON.",
        { retryable: false, cause: err }
      );
    }

    if (!Array.isArray(parsed.data)) {
      throw new EmbeddingProviderError(
        "invalid_response",
        "Embedding response is missing data array.",
        { retryable: false }
      );
    }

    if (parsed.data.length !== chunk.length) {
      throw new EmbeddingProviderError(
        "invalid_response",
        `Embedding response length mismatch: expected ${chunk.length}, got ${parsed.data.length}.`,
        { retryable: false }
      );
    }

    const ordered = new Array<Float32Array | undefined>(chunk.length);
    for (const item of parsed.data) {
      if (typeof item !== "object" || item === null) {
        throw new EmbeddingProviderError(
          "invalid_response",
          "Embedding data entry is not an object.",
          { retryable: false }
        );
      }
      const rec = item as { index?: unknown; embedding?: unknown };
      if (
        typeof rec.index !== "number" ||
        !Number.isInteger(rec.index) ||
        rec.index < 0 ||
        rec.index >= chunk.length
      ) {
        throw new EmbeddingProviderError(
          "invalid_response",
          `Embedding data entry has invalid index: ${String(rec.index)}.`,
          { retryable: false }
        );
      }
      if (ordered[rec.index] !== undefined) {
        throw new EmbeddingProviderError(
          "invalid_response",
          `Embedding response contains duplicate index: ${rec.index}.`,
          { retryable: false }
        );
      }
      if (!Array.isArray(rec.embedding)) {
        throw new EmbeddingProviderError(
          "invalid_response",
          `Embedding data entry ${rec.index} is missing numeric embedding array.`,
          { retryable: false }
        );
      }
      if (rec.embedding.length !== this.dimensions) {
        throw new EmbeddingProviderError(
          "dimension_mismatch",
          `Embedding dimension mismatch at index ${rec.index}: expected ${this.dimensions}, got ${rec.embedding.length}.`,
          { retryable: false }
        );
      }

      const vec = new Float32Array(this.dimensions);
      for (let d = 0; d < this.dimensions; d++) {
        const val = rec.embedding[d];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new EmbeddingProviderError(
            "dimension_mismatch",
            `Embedding at index ${rec.index} contains non-finite value at position ${d}.`,
            { retryable: false }
          );
        }
        vec[d] = val;
      }
      ordered[rec.index] = vec;
    }

    const vectors: Float32Array[] = [];
    for (let i = 0; i < chunk.length; i++) {
      const vec = ordered[i];
      if (!vec) {
        throw new EmbeddingProviderError(
          "invalid_response",
          `Embedding response is missing index ${i}.`,
          { retryable: false }
        );
      }
      vectors.push(vec);
    }

    const promptTokens =
      typeof parsed.usage?.prompt_tokens === "number" &&
      Number.isFinite(parsed.usage.prompt_tokens)
        ? parsed.usage.prompt_tokens
        : 0;
    const totalTokens =
      typeof parsed.usage?.total_tokens === "number" &&
      Number.isFinite(parsed.usage.total_tokens)
        ? parsed.usage.total_tokens
        : promptTokens;
    const model =
      typeof parsed.model === "string" && parsed.model.length > 0
        ? parsed.model
        : this.modelId;

    return { vectors, model, promptTokens, totalTokens };
  }
}
