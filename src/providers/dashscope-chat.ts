import {
  classifyHttpStatus,
  isAbortOrTimeoutError,
  isRetryableCategory,
  truncateErrorBody,
  type ProviderErrorCategory,
} from "./errors.js";

export class ChatProviderError extends Error {
  public readonly code = "CHAT_PROVIDER_ERROR";
  public readonly category: ProviderErrorCategory;
  public readonly httpStatus?: number;
  public readonly retryable: boolean;

  constructor(
    category: ProviderErrorCategory,
    message: string,
    options: { httpStatus?: number; retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "ChatProviderError";
    this.category = category;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? isRetryableCategory(category);
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatUsage {
  promptTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  enableThinking: boolean;
  maxTokens: number;
  timeoutMs: number;
  temperature?: number;
  jsonMode?: boolean;
}

export interface ChatCompletionResult {
  model: string;
  content: string;
  reasoningContent: string;
  usage: ChatUsage;
  latencyMs: number;
  streamed: boolean;
}

export interface ChatProvider {
  complete(request: ChatCompletionRequest): Promise<ChatCompletionResult>;
}

export interface DashScopeChatClientOptions {
  baseUrl: string;
  apiKey: string;
  defaultTimeoutMs?: number;
  sendEnableThinking?: boolean;
  fetchFn?: typeof fetch;
}

function asNumber(obj: unknown, keys: string[]): number {
  let cur: unknown = obj;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return 0;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : 0;
}

export function normalizeChatUsage(raw: unknown): ChatUsage {
  const promptTokens = asNumber(raw, ["prompt_tokens"]);
  const completionTokens = asNumber(raw, ["completion_tokens"]);
  const totalTokens = asNumber(raw, ["total_tokens"]) || promptTokens + completionTokens;
  const cachedTokens =
    asNumber(raw, ["prompt_tokens_details", "cached_tokens"]) ||
    asNumber(raw, ["prompt_tokens_details", "cache_read_input_tokens"]) ||
    asNumber(raw, ["prompt_cache_hit_tokens"]);
  const cacheCreationTokens = asNumber(raw, [
    "prompt_tokens_details",
    "cache_creation_input_tokens",
  ]);
  const reasoningTokens = asNumber(raw, [
    "completion_tokens_details",
    "reasoning_tokens",
  ]);

  return {
    promptTokens,
    cachedTokens,
    cacheCreationTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
  };
}

export class DashScopeChatClient implements ChatProvider {
  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly defaultTimeoutMs: number;
  private readonly sendEnableThinking: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: DashScopeChatClientOptions) {
    const cleanBase = options.baseUrl.replace(/\/+$/, "");
    this.endpointUrl = `${cleanBase}/chat/completions`;
    this.apiKey = options.apiKey;
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? 12000);
    this.sendEnableThinking = options.sendEnableThinking ?? true;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async complete(
    request: ChatCompletionRequest
  ): Promise<ChatCompletionResult> {
    const timeoutMs = Math.max(1, request.timeoutMs || this.defaultTimeoutMs);
    // Force SSE streaming whenever enable_thinking is true (DashScope constraint).
    const useStream = request.enableThinking === true;

    // Never pass thinking_budget (ignored by deepseek-v4.1-flash); always cap with max_tokens.
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      stream: useStream,
      max_tokens: request.maxTokens,
    };

    // Only emit DashScope-specific enable_thinking field when enabled by provider config.
    if (this.sendEnableThinking) {
      body.enable_thinking = request.enableThinking;
    }

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.jsonMode) {
      body.response_format = { type: "json_object" };
    }
    if (useStream) {
      body.stream_options = { include_usage: true };
    }

    const started = performance.now();
    let response: Response;
    try {
      // Each individual HTTP call (including JSON repair retry) gets its own timeout timer.
      response = await this.fetchFn(this.endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new ChatProviderError(
          "timeout",
          `Chat request timed out after ${timeoutMs}ms.`,
          { retryable: true, cause: err }
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new ChatProviderError(
        "network",
        `Chat network request failed: ${message}`,
        { retryable: true, cause: err }
      );
    }

    if (!response.ok) {
      const errText = await response.text();
      const category = classifyHttpStatus(response.status);
      throw new ChatProviderError(
        category,
        `Chat HTTP ${response.status}: ${truncateErrorBody(errText)}`,
        { httpStatus: response.status }
      );
    }

    if (useStream) {
      return this.parseSseStream(response, request.model, started, timeoutMs);
    }

    const rawText = await response.text();
    let parsed: {
      model?: unknown;
      choices?: Array<{
        message?: {
          content?: unknown;
          reasoning_content?: unknown;
        };
      }>;
      usage?: unknown;
    };
    try {
      parsed = JSON.parse(rawText) as typeof parsed;
    } catch (err) {
      throw new ChatProviderError(
        "invalid_response",
        "Chat response body is not valid JSON.",
        { retryable: false, cause: err }
      );
    }

    const msg = parsed.choices?.[0]?.message;
    const content = typeof msg?.content === "string" ? msg.content : "";
    const reasoningContent =
      typeof msg?.reasoning_content === "string" ? msg.reasoning_content : "";
    const model =
      typeof parsed.model === "string" && parsed.model.length > 0
        ? parsed.model
        : request.model;

    return {
      model,
      content,
      reasoningContent,
      usage: normalizeChatUsage(parsed.usage),
      latencyMs: Math.round(performance.now() - started),
      streamed: false,
    };
  }

  private async parseSseStream(
    response: Response,
    requestedModel: string,
    started: number,
    timeoutMs: number
  ): Promise<ChatCompletionResult> {
    if (!response.body) {
      throw new ChatProviderError(
        "invalid_response",
        "Expected SSE stream body, got null.",
        { retryable: false }
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let content = "";
    let reasoningContent = "";
    let model = requestedModel;
    let usage: ChatUsage = {
      promptTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    };
    let doneSeen = false;

    const processLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith(":")) return;
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        doneSeen = true;
        return;
      }

      let chunk: {
        model?: unknown;
        choices?: Array<{
          delta?: {
            content?: unknown;
            reasoning_content?: unknown;
          };
        }>;
        usage?: unknown;
      };
      try {
        chunk = JSON.parse(payload) as typeof chunk;
      } catch (err) {
        throw new ChatProviderError(
          "invalid_response",
          `Invalid SSE JSON chunk: ${truncateErrorBody(payload, 160)}`,
          { retryable: false, cause: err }
        );
      }

      if (typeof chunk.model === "string" && chunk.model.length > 0) {
        model = chunk.model;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (typeof delta?.reasoning_content === "string") {
        reasoningContent += delta.reasoning_content;
      }
      if (typeof delta?.content === "string") {
        content += delta.content;
      }
      if (chunk.usage !== undefined && chunk.usage !== null) {
        usage = normalizeChatUsage(chunk.usage);
      }
    };

    try {
      while (!doneSeen) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          processLine(line);
          if (doneSeen) break;
        }
      }

      buffer += decoder.decode();
      if (!doneSeen && buffer.trim().length > 0) {
        processLine(buffer);
      }
    } catch (err) {
      if (err instanceof ChatProviderError) throw err;
      if (isAbortOrTimeoutError(err)) {
        throw new ChatProviderError(
          "timeout",
          `Chat SSE stream timed out after ${timeoutMs}ms.`,
          { retryable: true, cause: err }
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new ChatProviderError(
        "network",
        `Chat SSE stream failed: ${message}`,
        { retryable: true, cause: err }
      );
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error on already-closed stream
      }
    }

    return {
      model,
      content,
      reasoningContent,
      usage,
      latencyMs: Math.round(performance.now() - started),
      streamed: true,
    };
  }
}
