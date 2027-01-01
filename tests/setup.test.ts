import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { loadConfig } from "../src/config/index.js";
import { DashScopeChatClient } from "../src/providers/index.js";
import { runSetupWizard } from "../src/setup.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockIo(answers: string[]): {
  input: PassThrough;
  output: Writable;
  getText: () => string;
} {
  const input = new PassThrough();
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  // Queue answers asynchronously as readline consumes lines.
  setImmediate(() => {
    for (const a of answers) {
      input.write(`${a}\n`);
    }
    input.end();
  });
  return { input, output, getText: () => chunks.join("") };
}

test("setup wizard offline flag writes offline config without prompts or keys", async () => {
  const dir = makeTempDir("rivetmem-setup-off-");
  const configPath = path.join(dir, "config.json");
  const out = makeMockIo([]);
  try {
    const res = await runSetupWizard({
      offline: true,
      lang: "en",
      configPath,
      output: out.output,
    });
    assert.equal(res.preset, "offline");
    assert.equal(res.savedApiKeyToCredentials, false);
    assert.equal(existsSync(configPath), true);

    const loaded = loadConfig({ configPath, env: {} });
    assert.equal(loaded.offlineMode, true);
    assert.equal(loaded.config.provider.offline, true);
    assert.equal(loaded.config.organizer.enabled, false);
    assert.equal(loaded.config.embedding.enabled, false);
    assert.ok(out.getText().includes("rivetmem-mcp"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup wizard supports OpenAI preset (1536d, sendEnableThinking:false) without writing key to config.json", async () => {
  const dir = makeTempDir("rivetmem-setup-oai-");
  const configPath = path.join(dir, "config.json");
  const io = makeMockIo([
    "2", // preset: OpenAI
    "",  // default baseUrl
    "",  // default apiKeyEnv
    "",  // default organizer model
    "",  // default embedding model
    "",  // default 1536 dims
    "N", // rerank disabled
    "1", // env var only
    "N", // skip probe
  ]);
  try {
    const res = await runSetupWizard({
      lang: "en",
      configPath,
      input: io.input,
      output: io.output,
      env: {},
    });
    assert.equal(res.preset, "openai");
    assert.equal(res.savedApiKeyToCredentials, false);
    assert.equal(res.config.embedding.dimensions, 1536);
    assert.equal(res.config.provider.sendEnableThinking, false);
    assert.equal(existsSync(path.join(dir, "credentials.json")), false);

    const raw = readFileSync(configPath, "utf8");
    assert.equal(raw.includes("apiKey\""), false);
    const loaded = loadConfig({
      configPath,
      env: { OPENAI_API_KEY: "test-env-key" },
    });
    assert.equal(loaded.offlineMode, false);
    assert.equal(loaded.provider.baseUrl, "https://api.openai.com/v1");
    assert.equal(loaded.provider.sendEnableThinking, false);
    assert.equal(loaded.config.embedding.dimensions, 1536);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup wizard supports custom preset with optional credentials.json and connectivity probe", async () => {
  const dir = makeTempDir("rivetmem-setup-custom-");
  const configPath = path.join(dir, "config.json");
  const credsPath = path.join(dir, "credentials.json");
  const io = makeMockIo([
    "4",                              // preset: custom
    "https://custom.example.com/v1",  // baseUrl
    "MY_CUSTOM_KEY",                  // apiKeyEnv
    "my-chat-model",                  // organizer
    "my-embed-model",                 // embedding
    "768",                            // dimensions
    "N",                              // rerank off
    "N",                              // sendEnableThinking off
    "2",                              // save to credentials.json
    "mock-local-cred-value",          // API key value
    "y",                              // run GET /models probe
  ]);
  try {
    let probedUrl = "";
    const res = await runSetupWizard({
      lang: "zh",
      configPath,
      input: io.input,
      output: io.output,
      env: {},
      fetchFn: async (url) => {
        probedUrl = String(url);
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });
    assert.equal(res.preset, "custom");
    assert.equal(res.savedApiKeyToCredentials, true);
    assert.equal(res.credentialsPath, credsPath);
    assert.equal(res.probeOk, true);
    assert.equal(probedUrl, "https://custom.example.com/v1/models");
    assert.equal(readFileSync(configPath, "utf8").includes("mock-local-cred-value"), false);
    assert.equal(existsSync(credsPath), true);

    // Loading with RIVETMEM_HOME picks up credentials.json, while env overrides it.
    const fromCreds = loadConfig({ env: { RIVETMEM_HOME: dir } });
    assert.equal(fromCreds.provider.apiKey, "mock-local-cred-value");
    assert.equal(fromCreds.config.embedding.dimensions, 768);

    const fromEnv = loadConfig({
      env: { RIVETMEM_HOME: dir, MY_CUSTOM_KEY: "env-wins-key" },
    });
    assert.equal(fromEnv.provider.apiKey, "env-wins-key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DashScopeChatClient omits enable_thinking when sendEnableThinking is false", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const client = new DashScopeChatClient({
    baseUrl: "https://api.openai.com/v1",
    apiKey: "test-placeholder",
    sendEnableThinking: false,
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: "{}" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  await client.complete({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hi" }],
    enableThinking: false,
    maxTokens: 100,
    timeoutMs: 5000,
  });

  assert.ok(capturedBody !== null);
  assert.equal("enable_thinking" in capturedBody, false);
});
