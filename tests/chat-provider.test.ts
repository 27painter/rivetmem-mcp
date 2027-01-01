import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, loadOrganizerSystemPrompt } from "../src/core/index.js";
import {
  ChatProviderError,
  DashScopeChatClient,
} from "../src/providers/index.js";

test("static organizer system prompt is >= 1,100 estimated tokens and has no dynamic placeholders", () => {
  const prompt = loadOrganizerSystemPrompt();
  const est = estimateTokens(prompt);
  assert.ok(est >= 1100, `Expected organizer system prompt >= 1100 tokens, got ${est}`);
  assert.equal(/\b(202\d-\d{2}-\d{2}|01J[A-Z0-9]{20,}|\{\{.*\}\})\b/.test(prompt), false);
});

test("non-stream call sets enable_thinking:false, never sends thinking_budget, and extracts cached_tokens", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const client = new DashScopeChatClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "deepseek-v4.1-flash-1214",
          choices: [
            {
              message: {
                content: '{"action":"ADD","target_id":null,"reason":"ok","normalized":{"title":"t","summary":"s","tags":[],"scope":[],"key_facts":[]}}',
                reasoning_content: null,
              },
            },
          ],
          usage: {
            prompt_tokens: 1977,
            completion_tokens: 156,
            total_tokens: 2133,
            prompt_tokens_details: { cached_tokens: 1920 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  const res = await client.complete({
    model: "deepseek-v4.1-flash-1214",
    messages: [{ role: "user", content: "hi" }],
    enableThinking: false,
    maxTokens: 1200,
    timeoutMs: 12000,
    temperature: 0,
    jsonMode: true,
  });

  assert.ok(capturedBody);
  assert.equal((capturedBody as Record<string, unknown>).enable_thinking, false);
  assert.equal((capturedBody as Record<string, unknown>).stream, false);
  assert.equal("thinking_budget" in (capturedBody as Record<string, unknown>), false);
  assert.deepEqual((capturedBody as Record<string, unknown>).response_format, {
    type: "json_object",
  });
  assert.equal(res.streamed, false);
  assert.equal(res.usage.cachedTokens, 1920);
  assert.equal(res.usage.promptTokens, 1977);
  assert.equal(res.usage.completionTokens, 156);
});

test("enableThinking:true forces SSE stream, sends include_usage, reassembles cross-chunk lines, and separates reasoning_content", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const encoder = new TextEncoder();

  const sseFull = [
    'data: {"model":"deepseek-v4.1-flash-1214","choices":[{"delta":{"reasoning_content":"分析冲突"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"细节。"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"{\\"conflicts\\":"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"[]}"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":80,"total_tokens":580,"prompt_tokens_details":{"cached_tokens":200},"completion_tokens_details":{"reasoning_tokens":60}}}\n\n',
    "data: [DONE]\n\n",
  ].join("");

  // Slice into odd 23-byte chunks to force mid-line and mid-UTF8 splits.
  const fullBytes = encoder.encode(sseFull);
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < fullBytes.length; i += 23) {
        controller.enqueue(fullBytes.slice(i, i + 23));
      }
      controller.close();
    },
  });

  const client = new DashScopeChatClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(bodyStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });

  const res = await client.complete({
    model: "deepseek-v4.1-flash-1214",
    messages: [{ role: "user", content: "reconcile" }],
    enableThinking: true,
    maxTokens: 2048,
    timeoutMs: 30000,
  });

  assert.ok(capturedBody);
  assert.equal((capturedBody as Record<string, unknown>).stream, true);
  assert.equal((capturedBody as Record<string, unknown>).enable_thinking, true);
  assert.equal("thinking_budget" in (capturedBody as Record<string, unknown>), false);
  assert.deepEqual((capturedBody as Record<string, unknown>).stream_options, {
    include_usage: true,
  });
  assert.equal(res.streamed, true);
  assert.equal(res.reasoningContent, "分析冲突细节。");
  assert.equal(res.content, '{"conflicts":[]}');
  assert.equal(res.usage.promptTokens, 500);
  assert.equal(res.usage.cachedTokens, 200);
  assert.equal(res.usage.reasoningTokens, 60);
});

test("classifies HTTP errors and per-request timeouts cleanly", async () => {
  for (const [status, expectedCat] of [
    [401, "auth"],
    [400, "bad_request"],
    [503, "retryable_http"],
  ] as const) {
    const client = new DashScopeChatClient({
      baseUrl: "https://mock.local/compatible-mode/v1",
      apiKey: "test-placeholder",
      fetchFn: async () => new Response('{"error":"x"}', { status }),
    });
    await assert.rejects(
      () =>
        client.complete({
          model: "m",
          messages: [{ role: "user", content: "x" }],
          enableThinking: false,
          maxTokens: 100,
          timeoutMs: 1000,
        }),
      (err: unknown) =>
        err instanceof ChatProviderError && err.category === expectedCat
    );
  }

  const slow = new DashScopeChatClient({
    baseUrl: "https://mock.local/compatible-mode/v1",
    apiKey: "test-placeholder",
    fetchFn: async (_url, init) =>
      new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(new Response("{}")), 400);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
        });
      }),
  });
  await assert.rejects(
    () =>
      slow.complete({
        model: "m",
        messages: [{ role: "user", content: "x" }],
        enableThinking: false,
        maxTokens: 100,
        timeoutMs: 70,
      }),
    (err: unknown) =>
      err instanceof ChatProviderError && err.category === "timeout" && err.retryable
  );
});
