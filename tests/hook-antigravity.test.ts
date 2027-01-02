import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CircuitBreakerManager,
  MemoryDatabase,
  createEntry,
  initMemoryWorkspace,
  type MemoryPaths,
} from "../src/core/index.js";
import {
  extractKeywordQuery,
  runAntigravityPreInvocationHook,
  runAntigravitySessionStartHook,
} from "../src/hooks/antigravity.js";
import {
  buildPinnedInjectBlock,
  MAX_INJECT_BYTES,
} from "../src/hooks/inject.js";
import { installAntigravityPlugin } from "../src/install.js";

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

function makeWorkspace(): { ws: string; paths: MemoryPaths } {
  const ws = makeTempDir("rivetmem-hook-ws-");
  const { paths } = initMemoryWorkspace(ws);
  writeFileSync(
    paths.specFile,
    `# Pinned Spec\n\n${"spec-detail ".repeat(500)}\n`,
    "utf8"
  );
  writeFileSync(
    paths.redlinesFile,
    [
      "# Pinned Redlines",
      "",
      "## Hard Rules",
      "- Do not modify pinned files without explicit approval.",
      "",
      "## TAIL_REMINDERS",
      "1. REMINDER_ONE",
      "2. REMINDER_TWO",
      "3. REMINDER_THREE",
      "4. REMINDER_FOUR",
      "",
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    paths.checkpointFile,
    "---\nphase: hook-test\n---\n\n# Checkpoint\nCHECKPOINT_UNIQUE_MARKER phase=hook-test\n",
    "utf8"
  );
  return { ws, paths };
}

function addRecallEntries(paths: MemoryPaths): void {
  createEntry(paths, {
    id: "pay-retry",
    type: "decision",
    title: "Payment retry policy",
    summary: "Payment retry uses exponential backoff and idempotency keys.",
    body: "Payment retry uses exponential backoff and idempotency keys. Retry limit is five.",
    tags: ["payment", "retry"],
    organized: true,
    now: "2027-01-02T00:00:00.000Z",
  });
  createEntry(paths, {
    id: "pay-audit",
    type: "decision",
    title: "Payment ledger audit",
    summary: "Payment ledger audit records every retry attempt.",
    body: "Payment ledger audit records every retry attempt and failure reason.",
    tags: ["payment", "audit"],
    organized: true,
    now: "2027-01-02T00:00:01.000Z",
  });
  createEntry(paths, {
    id: "cache-inval",
    type: "decision",
    title: "Cache invalidation strategy",
    summary: "Cache invalidation uses versioned keys.",
    body: "Cache invalidation uses versioned keys for session entries.",
    tags: ["cache"],
    organized: true,
    now: "2027-01-02T00:00:02.000Z",
  });
}

function makePayload(
  ws: string,
  sessionId: string,
  transcriptPath: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    conversationId: sessionId,
    workspacePaths: [ws],
    cwd: ws,
    transcriptPath,
    ...extra,
  };
}

function extractMessage(raw: string): string | null {
  const parsed = JSON.parse(raw) as {
    injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
  };
  return parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? null;
}

test("buildPinnedInjectBlock is deterministic, <=3KB, keeps tailReminders last, and tolerates missing files", () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  const emptyWs = makeTempDir("rivetmem-hook-empty-");
  try {
    const env = makeHookEnv(home);
    const block = buildPinnedInjectBlock({ workspace: ws, env, degraded: true });
    const again = buildPinnedInjectBlock({ workspace: ws, env, degraded: true });

    assert.equal(block.text, again.text);
    assert.equal(block.hash, again.hash);
    assert.ok(block.bytes <= MAX_INJECT_BYTES, `bytes=${block.bytes}`);
    assert.equal(block.bytes, Buffer.byteLength(block.text, "utf8"));
    assert.equal(block.truncated, true);
    assert.ok(block.text.includes("degraded: true"));
    assert.ok(block.text.includes("## Pinned Spec"));
    assert.ok(block.text.includes("## Pinned Redlines"));
    assert.ok(block.text.includes("## Active Checkpoint"));
    assert.ok(block.text.includes("CHECKPOINT_UNIQUE_MARKER"));
    assert.ok(block.text.includes("## Tail Reminders"));
    assert.ok(block.text.trimEnd().endsWith("4. REMINDER_FOUR"));
    assert.deepEqual(block.tailReminders, [
      "REMINDER_ONE",
      "REMINDER_TWO",
      "REMINDER_THREE",
      "REMINDER_FOUR",
    ]);

    const healthy = buildPinnedInjectBlock({
      workspace: ws,
      env,
      degraded: false,
    });
    assert.ok(healthy.text.includes("degraded: false"));

    mkdirSync(path.join(emptyWs, ".memory"), { recursive: true });
    const empty = buildPinnedInjectBlock({
      workspace: emptyWs,
      env,
      degraded: true,
    });
    assert.equal(empty.text, "");
    assert.equal(empty.hash, null);
    assert.equal(empty.bytes, 0);
    assert.deepEqual(empty.tailReminders, []);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(emptyWs, { recursive: true, force: true });
  }
});

test("SessionStart injects pinned constraints once per session and re-injects when content changes", () => {
  const { ws, paths } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const payload = JSON.stringify(
      makePayload(ws, "conv-session-1", transcript, {
        hookEventName: "SessionStart",
      })
    );

    const firstRaw = runAntigravitySessionStartHook(payload, { env });
    const firstMsg = extractMessage(firstRaw);
    assert.ok(firstMsg);
    assert.ok(Buffer.byteLength(firstMsg, "utf8") <= MAX_INJECT_BYTES);
    assert.ok(firstMsg.includes("CHECKPOINT_UNIQUE_MARKER"));
    assert.ok(firstMsg.includes("degraded: true"));
    assert.ok(firstMsg.includes("## Tail Reminders"));
    assert.ok(firstMsg.trimEnd().endsWith("4. REMINDER_FOUR"));

    const second = runAntigravitySessionStartHook(payload, { env });
    assert.deepEqual(JSON.parse(second), {});

    writeFileSync(
      paths.checkpointFile,
      "# Checkpoint\nCHECKPOINT_UPDATED_MARKER phase=hook-test\n",
      "utf8"
    );
    const thirdRaw = runAntigravitySessionStartHook(payload, { env });
    const thirdMsg = extractMessage(thirdRaw);
    assert.ok(thirdMsg?.includes("CHECKPOINT_UPDATED_MARKER"));
    assert.deepEqual(
      JSON.parse(runAntigravitySessionStartHook(payload, { env })),
      {}
    );

    // degraded=false is surfaced truthfully when the runtime is online.
    const onlineEnv = makeHookEnv(home, { DASHSCOPE_API_KEY: "dummy-test-key" });
    const onlineRaw = runAntigravitySessionStartHook(
      JSON.stringify(
        makePayload(ws, "conv-session-2", transcript, {
          hookEventName: "SessionStart",
        })
      ),
      { env: onlineEnv }
    );
    assert.ok(extractMessage(onlineRaw)?.includes("degraded: false"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity hooks fail open to {} on invalid input, missing metadata, or forced error", async () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const valid = JSON.stringify(
      makePayload(ws, "conv-fail-open", transcript, {
        hookEventName: "SessionStart",
      })
    );
    assert.equal(runAntigravitySessionStartHook("{not-json", { env }), "{}");
    assert.equal(
      runAntigravitySessionStartHook(
        JSON.stringify({ workspacePaths: [ws] }),
        { env }
      ),
      "{}"
    );
    assert.equal(
      runAntigravitySessionStartHook(valid, {
        env: { ...env, RIVETMEM_HOOK_FORCE_ERROR: "1" },
      }),
      "{}"
    );
    assert.equal(
      await runAntigravityPreInvocationHook("{not-json", { env }),
      "{}"
    );
    assert.equal(
      await runAntigravityPreInvocationHook(valid, {
        env: { ...env, RIVETMEM_HOOK_FORCE_ERROR: "1" },
      }),
      "{}"
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation injects pinned constraints on first turn when SessionStart was skipped", async () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-first-turn", transcript);

    const firstRaw = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "",
      }),
      { env }
    );
    const firstMsg = extractMessage(firstRaw);
    assert.ok(firstMsg?.includes("## Tail Reminders"));
    assert.ok(firstMsg?.includes("CHECKPOINT_UNIQUE_MARKER"));

    const second = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(second), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation re-injects full pinned constraints after transcript compaction", async () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 1,
        source: "USER",
        type: "USER_INPUT",
        content: "initial request",
      })}\n`,
      "utf8"
    );
    const base = makePayload(ws, "conv-compact", transcript);
    const startRaw = runAntigravitySessionStartHook(
      JSON.stringify({ ...base, hookEventName: "SessionStart" }),
      { env }
    );
    assert.ok(extractMessage(startRaw)?.includes("## Tail Reminders"));

    const noCompact = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(noCompact), {});

    appendFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 10,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2027-01-02T00:00:00Z",
        content: "# Resuming from a compaction\n\ncompacted summary",
      })}\n`,
      "utf8"
    );
    const afterCompaction = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 2,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    const afterMsg = extractMessage(afterCompaction);
    assert.ok(afterMsg?.includes("## Tail Reminders"));
    assert.ok(afterMsg?.includes("CHECKPOINT_UNIQUE_MARKER"));
    assert.ok(afterMsg?.trimEnd().endsWith("4. REMINDER_FOUR"));

    const duplicate = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 3,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(duplicate), {});

    const explicit = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 4,
        compacted: true,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.ok(extractMessage(explicit)?.includes("## Tail Reminders"));
    const afterExplicit = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 5,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(afterExplicit), {});

    // Persistent active compaction flags are consumed once, not every turn.
    const activeReinject = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 6,
        compacted: true,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.ok(extractMessage(activeReinject)?.includes("## Tail Reminders"));
    for (const invocationNum of [7, 8]) {
      const persistent = await runAntigravityPreInvocationHook(
        JSON.stringify({
          ...base,
          hookEventName: "PreInvocation",
          invocationNum,
          compacted: true,
          lastUserInput: "zzzzqqqq_nomatch",
        }),
        { env }
      );
      assert.deepEqual(JSON.parse(persistent), {});
    }
    const inactive = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 9,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(inactive), {});
    const activeAgain = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 10,
        compacted: true,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.ok(extractMessage(activeAgain)?.includes("## Tail Reminders"));
    const activeAgainPersistent = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 11,
        compacted: true,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(activeAgainPersistent), {});

    // Increasing compactionCount re-injects once per increment.
    const countOne = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 12,
        compactionCount: 1,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.ok(extractMessage(countOne)?.includes("## Tail Reminders"));
    const countOneAgain = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 13,
        compactionCount: 1,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(countOneAgain), {});
    const countTwo = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 14,
        compactionCount: 2,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.ok(extractMessage(countTwo)?.includes("## Tail Reminders"));
    const countTwoAgain = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 15,
        compactionCount: 2,
        lastUserInput: "zzzzqqqq_nomatch",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(countTwoAgain), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation recalls top-2 keyword-matched entries and stays silent without hits", async () => {
  const { ws, paths } = makeWorkspace();
  addRecallEntries(paths);
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-recall", transcript);
    const startRaw = runAntigravitySessionStartHook(
      JSON.stringify({ ...base, hookEventName: "SessionStart" }),
      { env }
    );
    assert.ok(extractMessage(startRaw)?.includes("## Tail Reminders"));

    const hitRaw = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "payment retry",
      }),
      { env }
    );
    const hitMsg = extractMessage(hitRaw);
    assert.ok(hitMsg);
    assert.ok(hitMsg.includes("相关项目记忆"));
    assert.ok(hitMsg.includes("Payment retry policy"));
    assert.ok(hitMsg.includes("id: pay-retry"));
    assert.ok(hitMsg.includes("Payment ledger audit"));
    assert.ok(hitMsg.includes("id: pay-audit"));
    assert.equal(hitMsg.includes("Cache invalidation strategy"), false);
    assert.equal(hitMsg.includes("## Tail Reminders"), false);
    const numbered = hitMsg.split("\n").filter((line) => /^\d\. \[/.test(line));
    assert.ok(numbered.length >= 1 && numbered.length <= 2);

    const repeat = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 2,
        lastUserInput: "payment retry",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(repeat), {});

    const differentHit = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 2,
        lastUserInput: "cache invalidation versioned keys",
      }),
      { env }
    );
    const differentHitMsg = extractMessage(differentHit);
    assert.ok(differentHitMsg?.includes("Cache invalidation strategy"));
    assert.ok(differentHitMsg?.includes("id: cache-inval"));

    const miss = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 3,
        lastUserInput: "zzzzqqqq_unmatched_token_98765",
      }),
      { env }
    );
    assert.deepEqual(JSON.parse(miss), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall dedupe ignores keyword wording for the same hit set but still injects new hits", async () => {
  const { ws, paths } = makeWorkspace();
  createEntry(paths, {
    id: "pay-retry",
    type: "decision",
    title: "Payment retry policy",
    summary: "Payment retry uses exponential backoff and idempotency keys.",
    body: "Payment retry uses exponential backoff and idempotency keys. Retry limit is five.",
    tags: ["payment", "retry"],
    organized: true,
    now: "2027-01-02T00:00:00.000Z",
  });
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-recall-key", transcript);
    runAntigravitySessionStartHook(
      JSON.stringify({ ...base, hookEventName: "SessionStart" }),
      { env }
    );

    const first = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "payment retry",
      }),
      { env }
    );
    assert.ok(extractMessage(first)?.includes("id: pay-retry"));

    for (const [invocationNum, input] of [
      [2, "payment retry limit"],
      [3, "payment retry idempotency"],
    ] as const) {
      const duplicateHit = await runAntigravityPreInvocationHook(
        JSON.stringify({
          ...base,
          hookEventName: "PreInvocation",
          invocationNum,
          lastUserInput: input,
        }),
        { env }
      );
      assert.deepEqual(JSON.parse(duplicateHit), {});
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation supports nested users.messages as a lastUserInput fallback", async () => {
  const { ws, paths } = makeWorkspace();
  addRecallEntries(paths);
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-users-messages", transcript);
    runAntigravitySessionStartHook(
      JSON.stringify({ ...base, hookEventName: "SessionStart" }),
      { env }
    );
    const raw = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        users: {
          messages: [
            { role: "assistant", content: "Ready." },
            { role: "user", content: "payment retry idempotency" },
          ],
        },
      }),
      { env }
    );
    assert.ok(extractMessage(raw)?.includes("Payment retry policy"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation puts recall before pinned and keeps tailReminders last in the same turn", async () => {
  const { ws, paths } = makeWorkspace();
  addRecallEntries(paths);
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-order", transcript);
    const raw = await runAntigravityPreInvocationHook(
      JSON.stringify({
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "payment retry",
      }),
      { env }
    );
    const message = extractMessage(raw);
    assert.ok(message);
    const recallIndex = message.indexOf("相关项目记忆");
    const pinnedIndex = message.indexOf("项目硬约束注入");
    assert.ok(recallIndex >= 0);
    assert.ok(pinnedIndex > recallIndex);
    assert.ok(message.trimEnd().endsWith("4. REMINDER_FOUR"));
    assert.ok(Buffer.byteLength(message, "utf8") <= MAX_INJECT_BYTES + 1200 + 2);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("PreInvocation re-injects pinned constraints when initialNumSteps drops", async () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-steps-drop", transcript);
    const call = (invocationNum: number, initialNumSteps: number) =>
      runAntigravityPreInvocationHook(
        JSON.stringify({
          ...base,
          hookEventName: "PreInvocation",
          invocationNum,
          initialNumSteps,
          lastUserInput: "zzzzqqqq_nomatch",
        }),
        { env }
      );
    assert.ok(extractMessage(await call(0, 10))?.includes("## Tail Reminders"));
    assert.deepEqual(JSON.parse(await call(1, 20)), {});
    assert.ok(extractMessage(await call(2, 5))?.includes("## Tail Reminders"));
    assert.deepEqual(JSON.parse(await call(3, 6)), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("SessionStart reports degraded=true for embedding lock mismatch and open embedding circuit", () => {
  const home = makeTempDir("rivetmem-hook-home-");
  const mismatchWorkspace = makeWorkspace();
  const openWorkspace = makeWorkspace();
  try {
    const onlineEnv = makeHookEnv(home, { DASHSCOPE_API_KEY: "dummy-test-key" });

    const mismatchDb = new MemoryDatabase(mismatchWorkspace.paths.dbFile);
    try {
      mismatchDb.setMeta("embedding_model_id", "mismatched-model");
      mismatchDb.setMeta("embedding_dimensions", "999");
    } finally {
      mismatchDb.close();
    }
    const mismatchMsg = extractMessage(
      runAntigravitySessionStartHook(
        JSON.stringify(
          makePayload(
            mismatchWorkspace.ws,
            "conv-mismatch",
            path.join(mismatchWorkspace.ws, "transcript.jsonl"),
            { hookEventName: "SessionStart" }
          )
        ),
        { env: onlineEnv }
      )
    );
    assert.ok(mismatchMsg?.includes("degraded: true"));

    const openDb = new MemoryDatabase(openWorkspace.paths.dbFile);
    try {
      const breaker = new CircuitBreakerManager(openDb, {
        failureThreshold: 1,
        cooldownMs: 300000,
      });
      breaker.recordFailure("embedding", "auth", "probe");
    } finally {
      openDb.close();
    }
    const openMsg = extractMessage(
      runAntigravitySessionStartHook(
        JSON.stringify(
          makePayload(
            openWorkspace.ws,
            "conv-circuit-open",
            path.join(openWorkspace.ws, "transcript.jsonl"),
            { hookEventName: "SessionStart" }
          )
        ),
        { env: onlineEnv }
      )
    );
    assert.ok(openMsg?.includes("degraded: true"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(mismatchWorkspace.ws, { recursive: true, force: true });
    rmSync(openWorkspace.ws, { recursive: true, force: true });
  }
});

test("PreInvocation keyword recall completes under 100ms in-process", async () => {
  const { ws, paths } = makeWorkspace();
  addRecallEntries(paths);
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const env = makeHookEnv(home);
    const transcript = path.join(ws, "transcript.jsonl");
    const base = makePayload(ws, "conv-latency", transcript);
    runAntigravitySessionStartHook(
      JSON.stringify({ ...base, hookEventName: "SessionStart" }),
      { env }
    );
    const payload = JSON.stringify({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      lastUserInput: "payment retry idempotency",
    });
    const started = performance.now();
    const raw = await runAntigravityPreInvocationHook(payload, { env });
    const elapsed = performance.now() - started;
    assert.ok(extractMessage(raw)?.includes("相关项目记忆"));
    assert.ok(elapsed < 100, `PreInvocation took ${elapsed.toFixed(2)}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("extractKeywordQuery filters stopwords and keeps code identifiers", () => {
  const query = extractKeywordQuery(
    "Please fix the failing unit test in src/core/auth.ts"
  );
  assert.ok(query.includes("failing"));
  assert.ok(query.includes("src/core/auth.ts"));
  assert.equal(query.split(" ").includes("the"), false);
  assert.equal(query.split(" ").includes("please"), false);
});

test("CLI hook antigravity commands emit injectSteps, dedupe, and fail open", () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const cliEntry = path.resolve("dist/src/cli.js");
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      RIVETMEM_HOME: home,
      RIVETMEM_CONFIG_PATH: path.resolve("config.default.json"),
      MEMORY_CONFIG_PATH: "",
      DASHSCOPE_API_KEY: "",
      RIVETMEM_API_KEY: "",
    };
    const transcript = path.join(ws, "transcript.jsonl");
    const payload = JSON.stringify(
      makePayload(ws, "conv-cli", transcript, {
        hookEventName: "SessionStart",
      })
    );
    const run = (
      args: string[],
      input: string,
      extraEnv: Record<string, string> = {}
    ) =>
      spawnSync(process.execPath, ["--no-warnings", cliEntry, ...args], {
        input,
        encoding: "utf8",
        env: { ...env, ...extraEnv },
      });

    const first = run(["hook", "antigravity", "session-start"], payload);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(extractMessage(first.stdout)?.includes("## Tail Reminders"));

    const second = run(["hook", "antigravity", "session-start"], payload);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout), {});

    const bad = run(["hook", "antigravity", "session-start"], "{not-json");
    assert.equal(bad.status, 0, bad.stderr);
    assert.deepEqual(JSON.parse(bad.stdout), {});

    const forced = run(["hook", "antigravity", "pre-invocation"], payload, {
      RIVETMEM_HOOK_FORCE_ERROR: "1",
    });
    assert.equal(forced.status, 0, forced.stderr);
    assert.deepEqual(JSON.parse(forced.stdout), {});

    const stop = run(["hook", "antigravity", "stop"], "{}");
    assert.equal(stop.status, 0, stop.stderr);
    assert.deepEqual(JSON.parse(stop.stdout), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("installed Antigravity hook bridge delegates to the CLI and dedupes", () => {
  const { ws } = makeWorkspace();
  const home = makeTempDir("rivetmem-hook-home-");
  try {
    const install = installAntigravityPlugin({
      env: { USERPROFILE: home, HOME: home },
    });
    const bridge = path.join(install.pluginDir, "bin", "rivetmem-hook.mjs");
    assert.equal(existsSync(bridge), true);
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      RIVETMEM_HOME: home,
      RIVETMEM_CONFIG_PATH: path.resolve("config.default.json"),
      MEMORY_CONFIG_PATH: "",
      DASHSCOPE_API_KEY: "",
      RIVETMEM_API_KEY: "",
    };
    const payload = JSON.stringify(
      makePayload(ws, "conv-bridge", path.join(ws, "transcript.jsonl"), {
        hookEventName: "SessionStart",
      })
    );
    const started = performance.now();
    const first = spawnSync(process.execPath, [bridge, "session-start"], {
      input: payload,
      encoding: "utf8",
      env,
    });
    const elapsedMs = performance.now() - started;
    assert.equal(first.status, 0, first.stderr);
    assert.ok(extractMessage(first.stdout)?.includes("## Tail Reminders"));
    assert.ok(
      elapsedMs < 5000,
      `installed bridge end-to-end took ${elapsedMs.toFixed(1)}ms`
    );

    const second = spawnSync(process.execPath, [bridge, "session-start"], {
      input: payload,
      encoding: "utf8",
      env,
    });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout), {});
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
