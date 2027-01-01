import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/schema.js";
import type { ProviderErrorCategory } from "./errors.js";

export type UsageService = "llm" | "embedding" | "rerank";
export type UsageStatus =
  | "ok"
  | "error"
  | "timeout"
  | "degraded"
  | "circuit_open";
export type PricingTier = "peak" | "off_peak";

export interface UsageLogEntry {
  ts: string;
  service: UsageService;
  op: string;
  model: string;
  thinking: boolean;
  status: UsageStatus;
  error_category: ProviderErrorCategory | null;
  latency_ms: number;
  prompt_tokens: number;
  cached_tokens: number;
  cache_creation_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  est_cost_cny: number;
  pricing_tier: PricingTier;
  entry_id: string | null;
  job_id: string | null;
}

export interface RecordUsageInput {
  ts?: Date;
  service: UsageService;
  op: string;
  model: string;
  thinking?: boolean;
  status: UsageStatus;
  errorCategory?: ProviderErrorCategory | null;
  latencyMs: number;
  promptTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  entryId?: string | null;
  jobId?: string | null;
}

export interface UsageSummary {
  scope: "day" | "month";
  key: string;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  estCostCny: number;
  statusCounts: Record<UsageStatus, number>;
  dailyMaxCny: number;
  dailyBudgetExceeded: boolean;
  warnings: string[];
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function toBeijingParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  weekday: number; // 0 = Sun, 6 = Sat
} {
  const shifted = new Date(date.getTime() + BEIJING_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    weekday: shifted.getUTCDay(),
  };
}

export function getBeijingYearMonth(date: Date): string {
  const p = toBeijingParts(date);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}`;
}

export function getBeijingDateKey(date: Date): string {
  const p = toBeijingParts(date);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(
    p.day
  ).padStart(2, "0")}`;
}

export function getBeijingPricingTier(date: Date): PricingTier {
  const p = toBeijingParts(date);
  // Weekends are off-peak all day; weekdays 08:00-22:00 Beijing time are peak.
  if (p.weekday === 0 || p.weekday === 6) return "off_peak";
  return p.hour >= 8 && p.hour < 22 ? "peak" : "off_peak";
}

export function estimateCostCny(params: {
  config: AppConfig;
  model: string;
  tier: PricingTier;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}): number {
  const pricing = params.config.budget.pricingCnyPer1M[params.model];
  if (!pricing) return 0;

  const inPrice = params.tier === "peak" ? pricing.inPeak : pricing.inOffPeak;
  const outPrice = params.tier === "peak" ? pricing.outPeak : pricing.outOffPeak;
  const cachedPrice =
    params.tier === "peak"
      ? pricing.cachedPeak ?? inPrice
      : pricing.cachedOffPeak ?? inPrice;

  const uncachedIn = Math.max(0, params.promptTokens - params.cachedTokens);
  const effectiveCached = Math.min(params.cachedTokens, params.promptTokens);

  const cost =
    (uncachedIn * inPrice +
      effectiveCached * cachedPrice +
      params.completionTokens * outPrice) /
    1_000_000;
  return Number(cost.toFixed(8));
}

export class UsageLedger {
  public readonly logsDir: string;
  private readonly config: AppConfig;

  constructor(logsDir: string, config: AppConfig) {
    this.logsDir = logsDir;
    this.config = config;
  }

  public getLogFilePath(date: Date): string {
    return path.join(this.logsDir, `usage-${getBeijingYearMonth(date)}.jsonl`);
  }

  public record(input: RecordUsageInput): UsageLogEntry {
    const now = input.ts ?? new Date();
    const tier = getBeijingPricingTier(now);
    const promptTokens = input.promptTokens ?? 0;
    const cachedTokens = input.cachedTokens ?? 0;
    const cacheCreationTokens = input.cacheCreationTokens ?? 0;
    const completionTokens = input.completionTokens ?? 0;
    const reasoningTokens = input.reasoningTokens ?? 0;

    // Strictly whitelisted numeric/metadata fields; never writes API keys or entry body.
    const entry: UsageLogEntry = {
      ts: now.toISOString(),
      service: input.service,
      op: input.op,
      model: input.model,
      thinking: input.thinking ?? false,
      status: input.status,
      error_category: input.errorCategory ?? null,
      latency_ms: Math.max(0, Math.round(input.latencyMs)),
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      cache_creation_tokens: cacheCreationTokens,
      completion_tokens: completionTokens,
      reasoning_tokens: reasoningTokens,
      est_cost_cny: estimateCostCny({
        config: this.config,
        model: input.model,
        tier,
        promptTokens,
        cachedTokens,
        completionTokens,
      }),
      pricing_tier: tier,
      entry_id: input.entryId ?? null,
      job_id: input.jobId ?? null,
    };

    if (!existsSync(this.logsDir)) {
      mkdirSync(this.logsDir, { recursive: true });
    }
    const filePath = this.getLogFilePath(now);
    // Synchronous short single-line append avoids interleaved or dropped lines under concurrency.
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  }

  public readMonthEntries(date: Date): UsageLogEntry[] {
    const filePath = this.getLogFilePath(date);
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, "utf8");
    const out: UsageLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        out.push(JSON.parse(trimmed) as UsageLogEntry);
      } catch {
        // skip malformed line safely
      }
    }
    return out;
  }

  public getSummary(
    options: { date?: Date; scope?: "day" | "month" } = {}
  ): UsageSummary {
    const refDate = options.date ?? new Date();
    const scope = options.scope ?? "month";
    const dayKey = getBeijingDateKey(refDate);
    const monthKey = getBeijingYearMonth(refDate);
    const allMonth = this.readMonthEntries(refDate);

    const dayEntries = allMonth.filter(
      (e) => getBeijingDateKey(new Date(e.ts)) === dayKey
    );
    const dayCost = dayEntries.reduce((sum, e) => sum + e.est_cost_cny, 0);
    const dailyMaxCny = this.config.budget.dailyMaxCny;
    const dailyBudgetExceeded = dayCost >= dailyMaxCny;

    const target = scope === "day" ? dayEntries : allMonth;
    const statusCounts: Record<UsageStatus, number> = {
      ok: 0,
      error: 0,
      timeout: 0,
      degraded: 0,
      circuit_open: 0,
    };

    let promptTokens = 0;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let completionTokens = 0;
    let reasoningTokens = 0;
    let estCostCny = 0;

    for (const e of target) {
      promptTokens += e.prompt_tokens;
      cachedTokens += e.cached_tokens;
      cacheCreationTokens += e.cache_creation_tokens;
      completionTokens += e.completion_tokens;
      reasoningTokens += e.reasoning_tokens;
      estCostCny += e.est_cost_cny;
      if (e.status in statusCounts) {
        statusCounts[e.status] += 1;
      }
    }

    const warnings: string[] = [];
    if (dailyBudgetExceeded) {
      warnings.push(
        `Daily estimated cost (${dayCost.toFixed(4)} CNY) exceeded budget.dailyMaxCny (${dailyMaxCny} CNY) on ${dayKey}.`
      );
    }

    return {
      scope,
      key: scope === "day" ? dayKey : monthKey,
      calls: target.length,
      promptTokens,
      cachedTokens,
      cacheCreationTokens,
      completionTokens,
      reasoningTokens,
      estCostCny: Number(estCostCny.toFixed(6)),
      statusCounts,
      dailyMaxCny,
      dailyBudgetExceeded,
      warnings,
    };
  }
}
