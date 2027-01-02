import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppConfigSchema } from "../src/config/index.js";
import {
  MemoryDatabase,
  SecretDetectedError,
  createEntry,
  initMemoryWorkspace,
  organizePendingStopCandidates,
  type MemoryPaths,
} from "../src/core/index.js";
import {
  captureStopCandidates,
  runAntigravityStopHook,
} from "../src/hooks/stop-capture.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  ChatProvider,
} from "../src/providers/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHookEnv(
  home: string,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  return {
    RIVETMEM_HOME: home,
    RIVETMEM_CONFIG_PATH: path.resolve("config.default.json"),
    MEMORY_CONFIG_PATH: "",
    DASHSCOPE_API_KEY: "",
    RIVETMEM_API_KEY: "",
    ...extra,
  };
}

function enableStopCapture(paths: MemoryPaths): void {
  writeFileSync(
    paths.configFile,
    `${JSON.stringify({ hooks: { stopCapture: true } }, null, 2)}\n`,
    "utf8"
  );
}

function row(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`;
}

function stopPayload(
  ws: string,
  sessionId: string,
  transcriptPath: string
): Record<string, unknown> {
  return {
    hookEventName: "Stop",
    executionNum: 0,
    terminationReason: "NO_TOOL_CALL",
    error: "",
    fullyIdle: true,
    continuationActive: false,
    conversationId: sessionId,
    rootConversationId: sessionId,
    cwd: ws,
    workspacePaths: [ws],
    transcriptPath,
    artifactDirectoryPath: path.dirname(transcriptPath),
    modelName: "gemini-3.6-flash-medium",
    lastUserInput: "continue",
  };
}

function pendingFiles(paths: MemoryPaths): string[] {
  if (!existsSync(paths.rawInboxDir)) return [];
  return readdirSync(paths.rawInboxDir)
    .filter((name) => /^pending-.*\.jsonl$/.test(name))
    .sort();
}

function readPendingCandidates(paths: MemoryPaths): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const name of pendingFiles(paths)) {
    const raw = readFileSync(path.join(paths.rawInboxDir, name), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function stopStateFiles(paths: MemoryPaths): string[] {
  const dir = path.join(paths.indexDir, "hooks");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith("stop-"));
}

function makeChatReply(content: string): ChatCompletionResult {
  return {
    model: "deepseek-v4.1-flash-1214",
    content,
    reasoningContent: "",
    usage: {
      promptTokens: 120,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      completionTokens: 60,
      reasoningTokens: 0,
      totalTokens: 180,
    },
    latencyMs: 10,
    streamed: false,
  };
}

function runProcessAsync(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
}

test("stop payload sample documents the official Stop fields", () => {
  const sample = JSON.parse(
    readFileSync(path.resolve("templates/antigravity-stop-payload.sample.json"), "utf8")
  ) as Record<string, unknown>;
  assert.equal(sample.hookEventName, "Stop");
  for (const field of [
    "executionNum",
    "terminationReason",
    "fullyIdle",
    "continuationActive",
    "conversationId",
    "workspacePaths",
    "transcriptPath",
    "cwd",
    "lastUserInput",
  ]) {
    assert.ok(field in sample, `missing Stop field ${field}`);
  }
});

test("stop capture is opt-in via hooks.stopCapture and writes nothing by default", () => {
  const ws = makeTempDir("rivetmem-stop-off-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    const transcript = path.join(ws, "transcript.jsonl");
    writeFileSync(
      transcript,
      row({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:00Z",
        content: "已完成默认关闭测试，采用本地规则。",
      }),
      "utf8"
    );
    const env = makeHookEnv(home);
    assert.equal(
      AppConfigSchema.parse({}).hooks.stopCapture,
      false
    );
    const defaultConfig = JSON.parse(
      readFileSync(path.resolve("config.default.json"), "utf8")
    ) as { hooks?: { stopCapture?: boolean } };
    assert.equal(defaultConfig.hooks?.stopCapture, false);

    const payload = JSON.stringify(
      stopPayload(ws, "conv-stop-off", transcript)
    );
    const disabled = captureStopCandidates(payload, { env });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.skipped, "disabled");
    assert.equal(disabled.captured, 0);
    assert.deepEqual(pendingFiles(paths), []);
    assert.deepEqual(stopStateFiles(paths), []);

    enableStopCapture(paths);
    const enabled = captureStopCandidates(payload, { env });
    assert.equal(enabled.enabled, true);
    assert.ok(enabled.captured >= 1);
    assert.ok(enabled.pendingFile);
    assert.equal(existsSync(enabled.pendingFile), true);
    assert.equal(pendingFiles(paths).length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("stop capture extracts progress/decision rules from new transcript slices and advances offset", () => {
  const ws = makeTempDir("rivetmem-stop-slice-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    enableStopCapture(paths);
    const transcript = path.join(ws, "transcript.jsonl");
    writeFileSync(
      transcript,
      [
        row({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2027-01-02T00:00:00Z",
          content:
            "<USER_REQUEST>我们决定采用 WAL 模式处理并发锁。\n其他说明</USER_REQUEST><ADDITIONAL_METADATA>ignore</ADDITIONAL_METADATA>",
        }),
        row({
          step_index: 1,
          source: "SYSTEM_SDK",
          type: "USER_INPUT",
          created_at: "2027-01-02T00:00:01Z",
          content: "<USER_REQUEST>已完成 插件提示不应捕获</USER_REQUEST>",
        }),
        row({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2027-01-02T00:00:02Z",
          content:
            "已完成 P0 修复并通过回归测试。\n决定改用增量同步避免全量扫描。\n这是一段普通说明。\n我已通过验证。",
        }),
        row({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          created_at: "2027-01-02T00:00:03Z",
          content: "已完成 工具输出不应捕获",
        }),
      ].join(""),
      "utf8"
    );
    const env = makeHookEnv(home);
    const payload = JSON.stringify(
      stopPayload(ws, "conv-stop-slice", transcript)
    );
    const firstNow = () => new Date(2027, 0, 2, 0, 0, 1);
    assert.equal(
      runAntigravityStopHook(payload, { env, now: firstNow }),
      "{}"
    );
    const candidates = readPendingCandidates(paths);
    assert.ok(candidates.length >= 3, `captured ${candidates.length}`);
    assert.ok(
      candidates.some(
        (item) =>
          item.type === "decision" &&
          String(item.body).includes("WAL 模式")
      )
    );
    assert.ok(
      candidates.some(
        (item) =>
          item.type === "decision" &&
          String(item.body).includes("增量同步")
      )
    );
    assert.ok(
      candidates.some(
        (item) =>
          item.type === "progress" &&
          String(item.body).includes("P0 修复")
      )
    );
    const serialized = JSON.stringify(candidates);
    assert.equal(serialized.includes("插件提示不应捕获"), false);
    assert.equal(serialized.includes("普通说明"), false);
    assert.equal(serialized.includes("工具输出不应捕获"), false);
    for (const candidate of candidates) {
      assert.equal(candidate.session_id, "conv-stop-slice");
      assert.equal(candidate.workspace, ws);
      assert.equal(candidate.transcript_path, transcript);
      assert.ok(Array.isArray(candidate.tags));
      assert.ok(
        (candidate.tags as unknown[]).includes("stop-capture")
      );
      assert.ok(typeof candidate.candidate_id === "string");
    }
    const stateFiles = stopStateFiles(paths);
    assert.equal(stateFiles.length, 1);
    const state = JSON.parse(
      readFileSync(path.join(paths.indexDir, "hooks", stateFiles[0]!), "utf8")
    ) as { offset: number };
    assert.equal(state.offset, statSync(transcript).size);

    const fileCountAfterFirst = pendingFiles(paths).length;
    const countAfterFirst = candidates.length;
    assert.equal(
      runAntigravityStopHook(payload, {
        env,
        now: () => new Date(2027, 0, 2, 0, 0, 2),
      }),
      "{}"
    );
    assert.equal(pendingFiles(paths).length, fileCountAfterFirst);
    assert.equal(readPendingCandidates(paths).length, countAfterFirst);

    appendFileSync(
      transcript,
      row({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:04Z",
        content: "已实现 Stop 增量捕获并通过测试。",
      }),
      "utf8"
    );
    assert.equal(
      runAntigravityStopHook(payload, {
        env,
        now: () => new Date(2027, 0, 2, 0, 0, 3),
      }),
      "{}"
    );
    const updated = readPendingCandidates(paths);
    assert.equal(updated.length, countAfterFirst + 1);
    assert.ok(
      updated.some((item) => String(item.body).includes("Stop 增量捕获"))
    );
    const updatedState = JSON.parse(
      readFileSync(path.join(paths.indexDir, "hooks", stateFiles[0]!), "utf8")
    ) as { offset: number };
    assert.equal(updatedState.offset, statSync(transcript).size);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("stop capture blocks credential candidates before writing pending files", () => {
  const ws = makeTempDir("rivetmem-stop-secret-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    enableStopCapture(paths);
    const transcript = path.join(ws, "transcript.jsonl");
    const fakeKey = "sk-" + "s".repeat(24);
    writeFileSync(
      transcript,
      row({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:00Z",
        content: `已完成 配置 ${fakeKey} 修复`,
      }),
      "utf8"
    );
    const env = makeHookEnv(home);
    const payload = JSON.stringify(
      stopPayload(ws, "conv-stop-secret", transcript)
    );
    assert.throws(
      () => captureStopCandidates(payload, { env }),
      (err: unknown) => err instanceof SecretDetectedError
    );
    assert.deepEqual(pendingFiles(paths), []);
    assert.equal(
      runAntigravityStopHook(payload, { env }),
      "{}"
    );
    assert.deepEqual(pendingFiles(paths), []);

    const envValue = "env-secret-value-123";
    appendFileSync(
      transcript,
      row({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:01Z",
        content: `已完成 使用 ${envValue} 配置`,
      }),
      "utf8"
    );
    assert.throws(
      () =>
        captureStopCandidates(payload, {
          env: makeHookEnv(home, { RIVETMEM_API_KEY: envValue }),
        }),
      (err: unknown) => err instanceof SecretDetectedError
    );
    assert.deepEqual(pendingFiles(paths), []);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("Stop hook fails open and capture completes under 100ms", () => {
  const ws = makeTempDir("rivetmem-stop-perf-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    enableStopCapture(paths);
    const transcript = path.join(ws, "transcript.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      lines.push(
        row({
          step_index: i,
          source: "MODEL",
          type: "GENERIC",
          created_at: "2027-01-02T00:00:00Z",
          content: `tool output ${i}`,
        })
      );
    }
    lines.push(
      row({
        step_index: 100,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:10Z",
        content: "已完成 Stop 性能测试并通过验证。",
      })
    );
    writeFileSync(transcript, lines.join(""), "utf8");
    const env = makeHookEnv(home);
    const payload = JSON.stringify(
      stopPayload(ws, "conv-stop-perf", transcript)
    );
    const started = performance.now();
    const raw = runAntigravityStopHook(payload, { env });
    const elapsed = performance.now() - started;
    assert.equal(raw, "{}");
    assert.ok(readPendingCandidates(paths).length >= 1);
    assert.ok(elapsed < 100, `Stop capture took ${elapsed.toFixed(2)}ms`);

    assert.equal(runAntigravityStopHook("{not-json", { env }), "{}");
    assert.equal(
      runAntigravityStopHook(payload, {
        env: { ...env, RIVETMEM_HOOK_FORCE_ERROR: "1" },
      }),
      "{}"
    );
    const missing = JSON.stringify(
      stopPayload(ws, "conv-stop-missing", path.join(ws, "no-such.jsonl"))
    );
    assert.equal(runAntigravityStopHook(missing, { env }), "{}");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("organizePendingStopCandidates merges pending candidates with organizer ADD and is idempotent", async () => {
  const ws = makeTempDir("rivetmem-stop-merge-add-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    enableStopCapture(paths);
    const transcript = path.join(ws, "transcript.jsonl");
    writeFileSync(
      transcript,
      row({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:00Z",
        content: "已完成 P0 修复并通过回归测试。",
      }),
      "utf8"
    );
    const env = makeHookEnv(home);
    runAntigravityStopHook(
      JSON.stringify(stopPayload(ws, "conv-stop-merge-add", transcript)),
      { env }
    );
    const candidates = readPendingCandidates(paths);
    assert.equal(candidates.length, 1);
    const candidateId = String(candidates[0]!.candidate_id);

    const config = AppConfigSchema.parse({
      embedding: { enabled: false },
      organizer: { jsonRetryAttempts: 0 },
    });
    let calls = 0;
    const chatProvider: ChatProvider = {
      async complete(_req: ChatCompletionRequest) {
        calls += 1;
        return makeChatReply(
          JSON.stringify({
            action: "ADD",
            target_id: null,
            reason: "Stop 捕获的新进度",
            normalized: {
              title: "P0 捕获进度",
              summary: "由 Stop 捕获并归并的进度条目。",
              tags: ["stop-capture"],
              scope: [],
              key_facts: [],
            },
          })
        );
      },
    };
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const first = await organizePendingStopCandidates({
        paths,
        db,
        config,
        chatProvider,
        limit: 10,
      });
      assert.equal(first.pendingMerge.found, 1);
      assert.equal(first.pendingMerge.queued, 1);
      assert.equal(first.pendingMerge.consumed, 1);
      assert.equal(first.pendingMerge.remaining, 0);
      assert.equal(calls, 1);
      assert.deepEqual(pendingFiles(paths), []);
      const provisional = db.getEntryById(`stop-${candidateId}`);
      assert.ok(provisional);
      assert.equal(provisional?.organized, true);
      assert.equal(provisional?.title, "P0 捕获进度");
      const countAfterFirst = (
        db.raw.prepare("SELECT COUNT(*) AS cnt FROM memory_entries").get() as {
          cnt: number;
        }
      ).cnt;

      const second = await organizePendingStopCandidates({
        paths,
        db,
        config,
        chatProvider,
        limit: 10,
      });
      assert.equal(second.pendingMerge.files, 0);
      assert.equal(second.pendingMerge.queued, 0);
      assert.equal(second.pendingMerge.consumed, 0);
      assert.equal(calls, 1);
      const countAfterSecond = (
        db.raw.prepare("SELECT COUNT(*) AS cnt FROM memory_entries").get() as {
          cnt: number;
        }
      ).cnt;
      assert.equal(countAfterSecond, countAfterFirst);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("organizePendingStopCandidates supports NOOP and removes the consumed candidate", async () => {
  const ws = makeTempDir("rivetmem-stop-merge-noop-");
  const home = makeTempDir("rivetmem-stop-home-");
  try {
    const { paths } = initMemoryWorkspace(ws);
    enableStopCapture(paths);
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const existing = createEntry(paths, {
        id: "wal-decision",
        type: "decision",
        title: "WAL 并发策略",
        summary: "使用 WAL 处理并发锁。",
        body: "WAL 是既定并发策略。",
        organized: true,
        now: "2027-01-02T00:00:00.000Z",
      });
      db.upsertEntry(existing);

      const transcript = path.join(ws, "transcript.jsonl");
      writeFileSync(
        transcript,
        row({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2027-01-02T00:00:01Z",
          content: "<USER_REQUEST>决定采用 WAL 模式处理并发锁。</USER_REQUEST>",
        }),
        "utf8"
      );
      const env = makeHookEnv(home);
      runAntigravityStopHook(
        JSON.stringify(stopPayload(ws, "conv-stop-merge-noop", transcript)),
        { env }
      );
      const candidates = readPendingCandidates(paths);
      assert.equal(candidates.length, 1);
      const candidateId = String(candidates[0]!.candidate_id);

      const config = AppConfigSchema.parse({
        embedding: { enabled: false },
        organizer: { jsonRetryAttempts: 0 },
      });
      let calls = 0;
      const chatProvider: ChatProvider = {
        async complete() {
          calls += 1;
          return makeChatReply(
            JSON.stringify({
              action: "NOOP",
              target_id: "wal-decision",
              reason: "与已有 WAL 决策重复",
              normalized: {
                title: "WAL 并发策略",
                summary: "重复的 WAL 决策。",
                tags: [],
                scope: [],
                key_facts: [],
              },
            })
          );
        },
      };
      const first = await organizePendingStopCandidates({
        paths,
        db,
        config,
        chatProvider,
        limit: 10,
      });
      assert.equal(first.pendingMerge.consumed, 1);
      assert.equal(first.pendingMerge.remaining, 0);
      assert.deepEqual(pendingFiles(paths), []);
      assert.equal(calls, 1);
      const provisional = db.getEntryById(`stop-${candidateId}`);
      assert.equal(provisional?.status, "archived");
      assert.equal(provisional?.organized, true);
      assert.equal(db.getEntryById("wal-decision")?.status, "active");
      const activeCount = (
        db.raw
          .prepare("SELECT COUNT(*) AS cnt FROM memory_entries WHERE status = 'active'")
          .get() as { cnt: number }
      ).cnt;
      assert.equal(activeCount, 1);

      const second = await organizePendingStopCandidates({
        paths,
        db,
        config,
        chatProvider,
        limit: 10,
      });
      assert.equal(second.pendingMerge.files, 0);
      assert.equal(calls, 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI organize merges pending Stop candidates in one command and stays idempotent", async () => {
  const ws = makeTempDir("rivetmem-stop-cli-");
  const home = makeTempDir("rivetmem-stop-home-");
  let serverCalls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      serverCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "mock-organizer",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: "ADD",
                  target_id: null,
                  reason: "CLI 端到端归并",
                  normalized: {
                    title: "CLI 归并进度",
                    summary: "Stop 候选经 CLI organize 归并。",
                    tags: ["stop-capture"],
                    scope: [],
                    key_facts: [],
                  },
                }),
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 30,
            total_tokens: 130,
          },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const { paths } = initMemoryWorkspace(ws);
    writeFileSync(
      paths.configFile,
      `${JSON.stringify(
        {
          hooks: { stopCapture: true },
          embedding: { enabled: false },
          organizer: { jsonRetryAttempts: 0 },
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    const transcript = path.join(ws, "transcript.jsonl");
    writeFileSync(
      transcript,
      row({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2027-01-02T00:00:00Z",
        content: "已完成 CLI 归并前置测试并通过验证。",
      }),
      "utf8"
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      RIVETMEM_HOME: home,
      RIVETMEM_CONFIG_PATH: path.resolve("config.default.json"),
      MEMORY_CONFIG_PATH: "",
      DASHSCOPE_API_KEY: "",
      RIVETMEM_API_KEY: "dummy-test-key",
      RIVETMEM_BASE_URL: `http://127.0.0.1:${port}/v1`,
    };
    runAntigravityStopHook(
      JSON.stringify(stopPayload(ws, "conv-stop-cli", transcript)),
      { env }
    );
    assert.equal(readPendingCandidates(paths).length, 1);

    const cliEntry = path.resolve("dist/src/cli.js");
    const runOrganize = () =>
      runProcessAsync(
        process.execPath,
        [
          "--no-warnings",
          cliEntry,
          "organize",
          "--workspace",
          ws,
          "--limit",
          "10",
        ],
        env
      );
    const first = await runOrganize();
    assert.equal(first.status, 0, first.stderr);
    const firstOutput = JSON.parse(first.stdout) as {
      ok: boolean;
      result: {
        pendingMerge: {
          found: number;
          consumed: number;
          remaining: number;
        };
        done: number;
      };
    };
    assert.equal(firstOutput.ok, true);
    assert.equal(firstOutput.result.pendingMerge.found, 1);
    assert.equal(firstOutput.result.pendingMerge.consumed, 1);
    assert.equal(firstOutput.result.pendingMerge.remaining, 0);
    assert.equal(firstOutput.result.done, 1);
    assert.equal(serverCalls, 1);
    assert.deepEqual(pendingFiles(paths), []);

    const db = new MemoryDatabase(paths.dbFile);
    let entryCountAfterFirst = 0;
    try {
      const entry = db.raw
        .prepare("SELECT title, organized FROM memory_entries WHERE title = ?")
        .get("CLI 归并进度") as { title: string; organized: number } | undefined;
      assert.ok(entry);
      assert.equal(entry?.organized, 1);
      entryCountAfterFirst = (
        db.raw.prepare("SELECT COUNT(*) AS cnt FROM memory_entries").get() as {
          cnt: number;
        }
      ).cnt;
    } finally {
      db.close();
    }

    const second = await runOrganize();
    assert.equal(second.status, 0, second.stderr);
    const secondOutput = JSON.parse(second.stdout) as {
      result: { pendingMerge: { files: number; consumed: number } };
    };
    assert.equal(secondOutput.result.pendingMerge.files, 0);
    assert.equal(secondOutput.result.pendingMerge.consumed, 0);
    assert.equal(serverCalls, 1);
    const db2 = new MemoryDatabase(paths.dbFile);
    try {
      const countAfterSecond = (
        db2.raw.prepare("SELECT COUNT(*) AS cnt FROM memory_entries").get() as {
          cnt: number;
        }
      ).cnt;
      assert.equal(countAfterSecond, entryCountAfterFirst);
    } finally {
      db2.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
