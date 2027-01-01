import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  ChatProvider,
} from "../providers/dashscope-chat.js";
import { ChatProviderError } from "../providers/dashscope-chat.js";
import type {
  EmbeddingBatchResult,
  EmbeddingProvider,
} from "../providers/dashscope-embedding.js";
import { EmbeddingProviderError } from "../providers/dashscope-embedding.js";
import type { ProviderErrorCategory } from "../providers/errors.js";
import type { UsageLedger } from "../providers/usage-ledger.js";
import type { MemoryDatabase } from "./db.js";

export type CircuitService = "llm" | "embedding" | "rerank";
export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export class CircuitOpenError extends Error {
  public readonly code = "CIRCUIT_OPEN";
  public readonly service: CircuitService;
  public readonly cooldownUntil: string | null;
  public usageRecorded = false;

  constructor(service: CircuitService, cooldownUntil: string | null) {
    super(
      `Circuit breaker OPEN for service "${service}"${cooldownUntil ? ` until ${cooldownUntil}` : ""}.`
    );
    this.name = "CircuitOpenError";
    this.service = service;
    this.cooldownUntil = cooldownUntil;
  }
}

export interface CircuitStatusSnapshot {
  service: CircuitService;
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: string | null;
  cooldownUntil: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  maxCooldownMs?: number;
  nowFn?: () => number;
}

const ALL_SERVICES: readonly CircuitService[] = ["llm", "embedding", "rerank"];

function truncateMsg(msg: string, max = 300): string {
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...[truncated]` : clean;
}

export class CircuitBreakerManager {
  private readonly db: MemoryDatabase;
  public readonly failureThreshold: number;
  public readonly cooldownMs: number;
  public readonly maxCooldownMs: number;
  private readonly nowFn: () => number;
  private readonly inFlightHalfOpen = new Set<CircuitService>();

  constructor(db: MemoryDatabase, options: CircuitBreakerOptions = {}) {
    this.db = db;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1, options.cooldownMs ?? 300_000);
    this.maxCooldownMs = Math.max(
      this.cooldownMs,
      options.maxCooldownMs ?? this.cooldownMs * 2
    );
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public getState(service: CircuitService): CircuitStatusSnapshot {
    const row = this.db.raw
      .prepare(
        `SELECT service, state, consecutive_failures, opened_at, cooldown_until, last_error, updated_at
         FROM circuit_breaker_state WHERE service = ?`
      )
      .get(service) as
      | {
          service: CircuitService;
          state: CircuitState;
          consecutive_failures: number;
          opened_at: string | null;
          cooldown_until: string | null;
          last_error: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return {
        service,
        state: "CLOSED",
        consecutiveFailures: 0,
        openedAt: null,
        cooldownUntil: null,
        lastError: null,
        updatedAt: new Date(this.nowFn()).toISOString(),
      };
    }

    return {
      service: row.service,
      state: row.state,
      consecutiveFailures: row.consecutive_failures,
      openedAt: row.opened_at,
      cooldownUntil: row.cooldown_until,
      lastError: row.last_error,
      updatedAt: row.updated_at,
    };
  }

  public getAllStates(): Record<CircuitService, CircuitStatusSnapshot> {
    return {
      llm: this.getState("llm"),
      embedding: this.getState("embedding"),
      rerank: this.getState("rerank"),
    };
  }

  private persist(snapshot: CircuitStatusSnapshot): void {
    this.db.raw
      .prepare(
        `INSERT INTO circuit_breaker_state (
          service, state, consecutive_failures, opened_at, cooldown_until, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service) DO UPDATE SET
          state                = excluded.state,
          consecutive_failures = excluded.consecutive_failures,
          opened_at            = excluded.opened_at,
          cooldown_until       = excluded.cooldown_until,
          last_error           = excluded.last_error,
          updated_at           = excluded.updated_at`
      )
      .run(
        snapshot.service,
        snapshot.state,
        snapshot.consecutiveFailures,
        snapshot.openedAt,
        snapshot.cooldownUntil,
        snapshot.lastError,
        snapshot.updatedAt
      );
  }

  public allowRequest(service: CircuitService): void {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const cur = this.getState(service);

    if (cur.state === "CLOSED") {
      return;
    }

    if (cur.state === "OPEN") {
      const cooldownMs = cur.cooldownUntil ? Date.parse(cur.cooldownUntil) : NaN;
      // Clock rollback protection: if remaining cooldown exceeds maxCooldownMs, reset CLOSED.
      if (Number.isFinite(cooldownMs) && cooldownMs - nowMs > this.maxCooldownMs) {
        this.inFlightHalfOpen.delete(service);
        this.persist({
          service,
          state: "CLOSED",
          consecutiveFailures: 0,
          openedAt: null,
          cooldownUntil: null,
          lastError: null,
          updatedAt: nowIso,
        });
        return;
      }

      if (!Number.isFinite(cooldownMs) || nowMs >= cooldownMs) {
        this.persist({
          ...cur,
          state: "HALF_OPEN",
          updatedAt: nowIso,
        });
        this.inFlightHalfOpen.add(service);
        return;
      }

      throw new CircuitOpenError(service, cur.cooldownUntil);
    }

    // HALF_OPEN: strictly allow only 1 single in-flight probe to avoid stampede.
    if (this.inFlightHalfOpen.has(service)) {
      throw new CircuitOpenError(service, cur.cooldownUntil);
    }
    this.inFlightHalfOpen.add(service);
  }

  public recordSuccess(service: CircuitService): void {
    this.inFlightHalfOpen.delete(service);
    this.persist({
      service,
      state: "CLOSED",
      consecutiveFailures: 0,
      openedAt: null,
      cooldownUntil: null,
      lastError: null,
      updatedAt: new Date(this.nowFn()).toISOString(),
    });
  }

  public recordFailure(
    service: CircuitService,
    category: ProviderErrorCategory,
    message: string
  ): void {
    this.inFlightHalfOpen.delete(service);
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const cleanMsg = truncateMsg(message);

    // 400 (bad_request), HTTP 200 bad JSON (invalid_response), and dimension_mismatch NEVER trip the breaker.
    if (
      category === "bad_request" ||
      category === "invalid_response" ||
      category === "dimension_mismatch"
    ) {
      return;
    }

    const cur = this.getState(service);

    // 401/403 auth errors immediately open the breaker.
    if (category === "auth") {
      this.persist({
        service,
        state: "OPEN",
        consecutiveFailures: Math.max(cur.consecutiveFailures + 1, this.failureThreshold),
        openedAt: nowIso,
        cooldownUntil: new Date(nowMs + this.cooldownMs).toISOString(),
        lastError: `[auth] ${cleanMsg}`,
        updatedAt: nowIso,
      });
      return;
    }

    // Failed HALF_OPEN probe re-opens immediately with fresh cooldown.
    if (cur.state === "HALF_OPEN") {
      this.persist({
        service,
        state: "OPEN",
        consecutiveFailures: cur.consecutiveFailures + 1,
        openedAt: nowIso,
        cooldownUntil: new Date(nowMs + this.cooldownMs).toISOString(),
        lastError: `[${category}] ${cleanMsg}`,
        updatedAt: nowIso,
      });
      return;
    }

    // retryable_http / timeout / network count toward failureThreshold.
    const nextFailures = cur.consecutiveFailures + 1;
    if (nextFailures >= this.failureThreshold) {
      this.persist({
        service,
        state: "OPEN",
        consecutiveFailures: nextFailures,
        openedAt: nowIso,
        cooldownUntil: new Date(nowMs + this.cooldownMs).toISOString(),
        lastError: `[${category}] ${cleanMsg}`,
        updatedAt: nowIso,
      });
    } else {
      this.persist({
        service,
        state: "CLOSED",
        consecutiveFailures: nextFailures,
        openedAt: null,
        cooldownUntil: null,
        lastError: `[${category}] ${cleanMsg}`,
        updatedAt: nowIso,
      });
    }
  }

  public resetAll(): void {
    this.inFlightHalfOpen.clear();
    const nowIso = new Date(this.nowFn()).toISOString();
    for (const service of ALL_SERVICES) {
      this.persist({
        service,
        state: "CLOSED",
        consecutiveFailures: 0,
        openedAt: null,
        cooldownUntil: null,
        lastError: null,
        updatedAt: nowIso,
      });
    }
  }
}

export class GuardedChatProvider implements ChatProvider {
  private readonly inner: ChatProvider;
  private readonly circuitBreaker: CircuitBreakerManager;
  private readonly usageLedger?: UsageLedger | null;

  constructor(params: {
    inner: ChatProvider;
    circuitBreaker: CircuitBreakerManager;
    usageLedger?: UsageLedger | null;
  }) {
    this.inner = params.inner;
    this.circuitBreaker = params.circuitBreaker;
    this.usageLedger = params.usageLedger;
  }

  public async complete(
    request: ChatCompletionRequest
  ): Promise<ChatCompletionResult> {
    try {
      this.circuitBreaker.allowRequest("llm");
    } catch (err) {
      if (err instanceof CircuitOpenError && this.usageLedger) {
        this.usageLedger.record({
          service: "llm",
          op: "chat_skipped",
          model: request.model,
          thinking: request.enableThinking,
          status: "circuit_open",
          latencyMs: 0,
        });
        err.usageRecorded = true;
      }
      throw err;
    }

    try {
      const result = await this.inner.complete(request);
      this.circuitBreaker.recordSuccess("llm");
      return result;
    } catch (err) {
      if (err instanceof ChatProviderError) {
        this.circuitBreaker.recordFailure("llm", err.category, err.message);
      } else {
        this.circuitBreaker.recordFailure(
          "llm",
          "network",
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    }
  }
}

export class GuardedEmbeddingProvider implements EmbeddingProvider {
  private readonly inner: EmbeddingProvider;
  private readonly circuitBreaker: CircuitBreakerManager;
  private readonly usageLedger?: UsageLedger | null;

  constructor(params: {
    inner: EmbeddingProvider;
    circuitBreaker: CircuitBreakerManager;
    usageLedger?: UsageLedger | null;
  }) {
    this.inner = params.inner;
    this.circuitBreaker = params.circuitBreaker;
    this.usageLedger = params.usageLedger;
  }

  public get modelId(): string {
    return this.inner.modelId;
  }

  public get dimensions(): number {
    return this.inner.dimensions;
  }

  public async embed(texts: string[]): Promise<EmbeddingBatchResult> {
    try {
      this.circuitBreaker.allowRequest("embedding");
    } catch (err) {
      if (err instanceof CircuitOpenError && this.usageLedger) {
        this.usageLedger.record({
          service: "embedding",
          op: "embed_skipped",
          model: this.inner.modelId,
          status: "circuit_open",
          latencyMs: 0,
        });
        err.usageRecorded = true;
      }
      throw err;
    }

    try {
      const result = await this.inner.embed(texts);
      this.circuitBreaker.recordSuccess("embedding");
      return result;
    } catch (err) {
      if (err instanceof EmbeddingProviderError) {
        this.circuitBreaker.recordFailure(
          "embedding",
          err.category,
          err.message
        );
      } else {
        this.circuitBreaker.recordFailure(
          "embedding",
          "network",
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    }
  }
}
