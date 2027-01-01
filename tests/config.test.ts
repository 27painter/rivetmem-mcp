import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  checkRuntimeEnvironment,
  compareSemver,
  deriveRerankUrl,
  loadConfig,
  redactConfigForLog,
} from "../src/config/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("loads defaults and enters offline mode when API key is absent", () => {
  const resolved = loadConfig({ env: {} });
  assert.equal(resolved.offlineMode, true);
  assert.equal(resolved.hasGlobalConfig, false);
  assert.equal(resolved.dashscope.hasApiKey, false);
  assert.equal(resolved.provider.hasApiKey, false);
  assert.equal(resolved.config.organizer.model, "deepseek-v4.1-flash-1214");
  assert.equal(resolved.config.organizer.enableThinking, false);
  assert.equal(resolved.config.dashscope.timeoutMs, 5000);
  assert.equal(resolved.config.organizer.timeoutMs, 12000);
  assert.equal(resolved.config.embedding.timeoutMs, 5000);
  assert.equal(resolved.config.rerank.timeoutMs, 5000);
  assert.equal(resolved.config.reconciler.timeoutMs, 30000);
  assert.equal(resolved.config.embedding.dimensions, 1024);
  assert.equal(resolved.config.rerank.enabled, false);
  assert.equal(
    resolved.dashscope.rerankUrl,
    "https://dashscope.aliyuncs.com/compatible-api/v1/reranks"
  );
  assert.ok(
    resolved.warnings.some((w) => w.includes("rivetmem setup")),
    "expected onboarding setup warning"
  );
});

test("supports global ~/.rivetmem config, credentials.json fallback, env precedence, and 1536d dimensions", () => {
  const root = makeTempDir("rivetmem-global-");
  const globalDir = path.join(root, ".rivetmem");
  const ws = path.join(root, "ws");
  try {
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(path.join(ws, ".memory"), { recursive: true });

    writeFileSync(
      path.join(globalDir, "config.json"),
      JSON.stringify({
        provider: {
          preset: "openai",
          apiKeyEnv: "OPENAI_API_KEY",
          baseUrl: "https://api.openai.com/v1",
          sendEnableThinking: false,
        },
        organizer: { model: "gpt-4o-mini" },
        embedding: { modelId: "text-embedding-3-small", dimensions: 1536 },
      }),
      "utf8"
    );
    writeFileSync(
      path.join(globalDir, "credentials.json"),
      JSON.stringify({ apiKey: "cred-file-key-only" }),
      "utf8"
    );

    // Falls back to credentials.json when env var is absent
    const fromCreds = loadConfig({
      workspacePath: ws,
      env: { RIVETMEM_HOME: globalDir },
    });
    assert.equal(fromCreds.hasGlobalConfig, true);
    assert.equal(fromCreds.offlineMode, false);
    assert.equal(fromCreds.provider.preset, "openai");
    assert.equal(fromCreds.provider.baseUrl, "https://api.openai.com/v1");
    assert.equal(fromCreds.provider.sendEnableThinking, false);
    assert.equal(fromCreds.provider.apiKey, "cred-file-key-only");
    assert.equal(fromCreds.config.embedding.dimensions, 1536);

    // Environment variable overrides credentials.json
    const fromEnv = loadConfig({
      workspacePath: ws,
      env: {
        RIVETMEM_HOME: globalDir,
        OPENAI_API_KEY: "env-override-key",
        RIVETMEM_BASE_URL: "https://proxy.example.com/v1/",
      },
    });
    assert.equal(fromEnv.provider.apiKey, "env-override-key");
    assert.equal(fromEnv.provider.baseUrl, "https://proxy.example.com/v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("deep-merges workspace .memory/config.json without clobbering defaults", () => {
  const ws = makeTempDir("rivetmem-ws-");
  try {
    mkdirSync(path.join(ws, ".memory"), { recursive: true });
    writeFileSync(
      path.join(ws, ".memory", "config.json"),
      JSON.stringify({
        organizer: { model: "qwen3.8-flash" },
        rerank: { protocol: "dashscope-native" },
      }),
      "utf8"
    );

    const fakeKey = "sk-" + "t".repeat(24);
    const resolved = loadConfig({
      workspacePath: ws,
      env: {
        DASHSCOPE_API_KEY: fakeKey,
        DASHSCOPE_BASE_URL:
          "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/",
      },
    });

    assert.equal(resolved.offlineMode, false);
    assert.equal(resolved.config.organizer.model, "qwen3.8-flash");
    assert.equal(resolved.config.organizer.enableThinking, false);
    assert.equal(
      resolved.dashscope.baseUrl,
      "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
    );
    assert.equal(
      resolved.dashscope.rerankUrl,
      "https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
    );
    assert.equal(resolved.loadedFrom.length, 2);

    const redacted = redactConfigForLog(resolved);
    const serialized = JSON.stringify(redacted);
    assert.equal(serialized.includes(fakeKey), false);
    assert.equal(redacted.dashscope.hasApiKey, true);
    assert.equal(redacted.provider.hasApiKey, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("rejects out-of-range embedding.dimensions with descriptive Zod error", () => {
  const dir = makeTempDir("rivetmem-bad-");
  try {
    for (const badDim of [32, 8192]) {
      const cfgPath = path.join(dir, `bad-${badDim}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({ embedding: { dimensions: badDim } }),
        "utf8"
      );
      assert.throws(
        () => loadConfig({ configPath: cfgPath, env: {} }),
        /embedding\.dimensions/
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves rerank URL and rejects /compatible-mode/ for compatible rerank", () => {
  assert.equal(
    deriveRerankUrl(
      "https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      "dashscope-compatible"
    ),
    "https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks"
  );

  const override = loadConfig({
    env: {
      DASHSCOPE_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      DASHSCOPE_RERANK_URL:
        "https://custom.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks/",
    },
  });
  assert.equal(
    override.dashscope.rerankUrl,
    "https://custom.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks"
  );

  assert.throws(
    () =>
      deriveRerankUrl(
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "dashscope-compatible",
        "https://dashscope.aliyuncs.com/compatible-mode/v1/reranks"
      ),
    /compatible-api\/v1\/reranks/
  );
});

test("compareSemver and checkRuntimeEnvironment enforce Node >= 24.19.0 and SQLite >= 3.53.2", () => {
  assert.equal(compareSemver("3.53.1", "3.53.2"), -1);
  assert.equal(compareSemver("3.53.2", "3.53.2"), 0);
  assert.equal(compareSemver("3.53.3", "3.53.2"), 1);
  assert.equal(compareSemver("3.54.0", "3.53.2"), 1);
  assert.equal(compareSemver("v24.19.0", "24.19.0"), 0);

  const check = checkRuntimeEnvironment();
  assert.equal(check.nodeOk, true, `node check failed: ${check.nodeVersion}`);
  assert.equal(
    check.sqliteOk,
    true,
    `sqlite check failed: ${check.sqliteVersion}`
  );
  assert.equal(check.fts5Ok, true);
  assert.equal(check.ok, true);
});
