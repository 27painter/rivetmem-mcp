import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  UsageLedger,
  estimateCostCny,
  getBeijingPricingTier,
  getBeijingYearMonth,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Beijing UTC+8 peak/off-peak classification handles weekday peak, night, and weekend", () => {
  // 2026-12-29 is Tuesday
  assert.equal(
    getBeijingPricingTier(new Date("2026-12-29T02:00:00Z")), // 10:00 CST
    "peak"
  );
  assert.equal(
    getBeijingPricingTier(new Date("2026-12-29T14:30:00Z")), // 22:30 CST
    "off_peak"
  );
  assert.equal(
    getBeijingPricingTier(new Date("2026-12-28T23:59:00Z")), // Tue 07:59 CST
    "off_peak"
  );
  // 2026-12-27 is Sunday
  assert.equal(
    getBeijingPricingTier(new Date("2026-12-27T04:00:00Z")), // Sun 12:00 CST
    "off_peak"
  );
  // Month rollover in Beijing time (2026-12-31T17:00:00Z = 2027-01-01 01:00 CST)
  assert.equal(getBeijingYearMonth(new Date("2026-12-31T17:00:00Z")), "2027-01");
});

test("UsageLedger rotates monthly, preserves all lines, alerts dailyMaxCny, and records zero secrets/body", () => {
  const dir = makeTempDir("local-mem-usage-");
  try {
    const config = AppConfigSchema.parse({
      budget: {
        dailyMaxCny: 0.005,
        pricingCnyPer1M: {
          "deepseek-v4.1-flash-1214": {
            inPeak: 2.0,
            inOffPeak: 1.0,
            outPeak: 8.0,
            outOffPeak: 4.0,
            cachedPeak: 0.04,
            cachedOffPeak: 0.02,
          },
        },
      },
    });
    const ledger = new UsageLedger(dir, config);
    const tsPeak = new Date("2026-12-29T06:00:00Z"); // 14:00 CST

    const peakCost = estimateCostCny({
      config,
      model: "deepseek-v4.1-flash-1214",
      tier: "peak",
      promptTokens: 2000,
      cachedTokens: 1500,
      completionTokens: 500,
    });
    // (500 * 2 + 1500 * 0.04 + 500 * 8) / 1e6 = 5060 / 1e6 = 0.00506
    assert.equal(peakCost, 0.00506);

    ledger.record({
      ts: tsPeak,
      service: "llm",
      op: "organize",
      model: "deepseek-v4.1-flash-1214",
      thinking: false,
      status: "ok",
      latencyMs: 1234,
      promptTokens: 2000,
      cachedTokens: 1500,
      completionTokens: 500,
      entryId: "e-1",
      jobId: "j-1",
    });
    ledger.record({
      ts: tsPeak,
      service: "llm",
      op: "organize_json_retry",
      model: "deepseek-v4.1-flash-1214",
      status: "degraded",
      errorCategory: "invalid_response",
      latencyMs: 800,
    });
    ledger.record({
      ts: tsPeak,
      service: "embedding",
      op: "search",
      model: "qwen3.7-text-embedding-flash",
      status: "timeout",
      errorCategory: "timeout",
      latencyMs: 5001,
    });
    ledger.record({
      ts: new Date("2026-12-31T17:00:00Z"), // 2027-01 in Beijing
      service: "llm",
      op: "organize",
      model: "deepseek-v4.1-flash-1214",
      status: "error",
      errorCategory: "auth",
      latencyMs: 120,
    });

    const decRaw = readFileSync(path.join(dir, "usage-2026-12.jsonl"), "utf8");
    const decLines = decRaw.trim().split("\n");
    assert.equal(decLines.length, 3);
    assert.equal(decRaw.includes("apiKey"), false);
    assert.equal(decRaw.includes("body"), false);

    const janLines = readFileSync(path.join(dir, "usage-2027-01.jsonl"), "utf8")
      .trim()
      .split("\n");
    assert.equal(janLines.length, 1);

    const daySummary = ledger.getSummary({ date: tsPeak, scope: "day" });
    assert.equal(daySummary.calls, 3);
    assert.equal(daySummary.statusCounts.ok, 1);
    assert.equal(daySummary.statusCounts.degraded, 1);
    assert.equal(daySummary.statusCounts.timeout, 1);
    assert.equal(daySummary.dailyBudgetExceeded, true);
    assert.ok(daySummary.warnings.some((w) => w.includes("dailyMaxCny")));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
