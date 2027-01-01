import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { getGlobalConfigDir } from "./config/loader.js";
import type { RerankProtocol } from "./config/schema.js";

export type SetupLang = "zh" | "en";
export type PresetId = "dashscope" | "openai" | "ollama" | "custom" | "offline";

export interface ModelPreset {
  id: PresetId;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  baseUrl: string;
  apiKeyEnv: string;
  sendEnableThinking: boolean;
  offline: boolean;
  organizerEnabled: boolean;
  organizerModel: string;
  organizerFallbackModel: string;
  embeddingEnabled: boolean;
  embeddingModel: string;
  embeddingDimensions: number;
  rerankEnabled: boolean;
  rerankProtocol: RerankProtocol;
  rerankUrl: string;
  rerankModel: string;
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "dashscope",
    labelZh: "推荐搭配 A：阿里云百炼 DashScope（中文 + 代码性价比首选）",
    labelEn: "Recommended A: Alibaba DashScope (Best value for CJK + code)",
    descriptionZh: "deepseek-v4.1-flash-1214 + qwen3.7-text-embedding-flash (1024d)",
    descriptionEn: "deepseek-v4.1-flash-1214 + qwen3.7-text-embedding-flash (1024d)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    sendEnableThinking: true,
    offline: false,
    organizerEnabled: true,
    organizerModel: "deepseek-v4.1-flash-1214",
    organizerFallbackModel: "qwen3.8-flash",
    embeddingEnabled: true,
    embeddingModel: "qwen3.7-text-embedding-flash",
    embeddingDimensions: 1024,
    rerankEnabled: false,
    rerankProtocol: "dashscope-compatible",
    rerankUrl: "",
    rerankModel: "qwen3.7-text-rerank",
  },
  {
    id: "openai",
    labelZh: "推荐搭配 B：OpenAI（海外通用开箱即用）",
    labelEn: "Recommended B: OpenAI (Global plug-and-play)",
    descriptionZh: "gpt-4o-mini + text-embedding-3-small (1536d)",
    descriptionEn: "gpt-4o-mini + text-embedding-3-small (1536d)",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    sendEnableThinking: false,
    offline: false,
    organizerEnabled: true,
    organizerModel: "gpt-4o-mini",
    organizerFallbackModel: "gpt-4o-mini",
    embeddingEnabled: true,
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 1536,
    rerankEnabled: false,
    rerankProtocol: "dashscope-compatible",
    rerankUrl: "",
    rerankModel: "qwen3.7-text-rerank",
  },
  {
    id: "ollama",
    labelZh: "推荐搭配 C：Ollama / 本地 OpenAI 兼容端点",
    labelEn: "Recommended C: Ollama / Local OpenAI-compatible server",
    descriptionZh: "qwen2.5:7b + nomic-embed-text (768d)",
    descriptionEn: "qwen2.5:7b + nomic-embed-text (768d)",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKeyEnv: "RIVETMEM_API_KEY",
    sendEnableThinking: false,
    offline: false,
    organizerEnabled: true,
    organizerModel: "qwen2.5:7b",
    organizerFallbackModel: "qwen2.5:7b",
    embeddingEnabled: true,
    embeddingModel: "nomic-embed-text",
    embeddingDimensions: 768,
    rerankEnabled: false,
    rerankProtocol: "dashscope-compatible",
    rerankUrl: "",
    rerankModel: "",
  },
  {
    id: "custom",
    labelZh: "完全自定义（DeepSeek / SiliconFlow / OpenRouter / 私有网关）",
    labelEn: "Custom (DeepSeek / SiliconFlow / OpenRouter / self-hosted)",
    descriptionZh: "自由填写 Base URL、API Key 环境变量、Chat / Embedding / Rerank 模型",
    descriptionEn: "Configure custom Base URL, API key env var, and models freely",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "RIVETMEM_API_KEY",
    sendEnableThinking: false,
    offline: false,
    organizerEnabled: true,
    organizerModel: "gpt-4o-mini",
    organizerFallbackModel: "gpt-4o-mini",
    embeddingEnabled: true,
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 1536,
    rerankEnabled: false,
    rerankProtocol: "dashscope-compatible",
    rerankUrl: "",
    rerankModel: "",
  },
  {
    id: "offline",
    labelZh: "纯本地离线模式（零 API Key、零费用、纯 SQLite FTS5）",
    labelEn: "Offline FTS5 Only (Zero API key, zero cost, local SQLite FTS5)",
    descriptionZh: "关闭远程模型，仅保留 Markdown + FTS5 词面检索与硬约束记忆",
    descriptionEn: "Disable remote providers; keep Markdown + FTS5 lexical search only",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "RIVETMEM_API_KEY",
    sendEnableThinking: false,
    offline: true,
    organizerEnabled: false,
    organizerModel: "deepseek-v4.1-flash-1214",
    organizerFallbackModel: "qwen3.8-flash",
    embeddingEnabled: false,
    embeddingModel: "qwen3.7-text-embedding-flash",
    embeddingDimensions: 1024,
    rerankEnabled: false,
    rerankProtocol: "dashscope-compatible",
    rerankUrl: "",
    rerankModel: "qwen3.7-text-rerank",
  },
];

export interface SetupConfigPayload {
  schemaVersion: 1;
  provider: {
    preset: string;
    apiKeyEnv: string;
    baseUrlEnv: string;
    rerankUrlEnv: string;
    baseUrl: string;
    sendEnableThinking: boolean;
    offline: boolean;
    timeoutMs: number;
  };
  organizer: {
    enabled: boolean;
    model: string;
    fallbackModel: string;
  };
  embedding: {
    enabled: boolean;
    modelId: string;
    dimensions: number;
  };
  rerank: {
    enabled: boolean;
    protocol: RerankProtocol;
    url: string;
    model: string;
  };
}

export interface SetupOptions {
  lang?: SetupLang;
  offline?: boolean;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  input?: Readable & { isTTY?: boolean };
  output?: Writable;
  fetchFn?: typeof fetch;
}

export interface SetupResult {
  preset: PresetId;
  configPath: string;
  credentialsPath: string | null;
  savedApiKeyToCredentials: boolean;
  probeOk: boolean | null;
  config: SetupConfigPayload;
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    ...(mode !== undefined ? { mode } : {}),
  });
  renameSync(tmpPath, filePath);
  if (mode !== undefined && process.platform !== "win32") {
    try {
      chmodSync(filePath, mode);
    } catch {
      // Ignore chmod failure on platforms/filesystems that do not support it.
    }
  }
}

export function buildConfigFromPreset(preset: ModelPreset): SetupConfigPayload {
  return {
    schemaVersion: 1,
    provider: {
      preset: preset.id,
      apiKeyEnv: preset.apiKeyEnv,
      baseUrlEnv: "RIVETMEM_BASE_URL",
      rerankUrlEnv: "RIVETMEM_RERANK_URL",
      baseUrl: preset.baseUrl,
      sendEnableThinking: preset.sendEnableThinking,
      offline: preset.offline,
      timeoutMs: 5000,
    },
    organizer: {
      enabled: preset.organizerEnabled,
      model: preset.organizerModel,
      fallbackModel: preset.organizerFallbackModel,
    },
    embedding: {
      enabled: preset.embeddingEnabled,
      modelId: preset.embeddingModel,
      dimensions: preset.embeddingDimensions,
    },
    rerank: {
      enabled: preset.rerankEnabled,
      protocol: preset.rerankProtocol,
      url: preset.rerankUrl,
      model: preset.rerankModel,
    },
  };
}

function resolveTargetPaths(options: SetupOptions): {
  configPath: string;
  credentialsPath: string;
} {
  if (options.configPath && options.configPath.trim().length > 0) {
    const configPath = path.resolve(options.configPath.trim());
    return {
      configPath,
      credentialsPath: path.join(path.dirname(configPath), "credentials.json"),
    };
  }
  const env = options.env ?? process.env;
  const globalDir = getGlobalConfigDir(env, true);
  if (!globalDir) {
    throw new Error("Could not determine global config directory for rivetmem.");
  }
  return {
    configPath: path.join(globalDir, "config.json"),
    credentialsPath: path.join(globalDir, "credentials.json"),
  };
}

function parseUrlSafe(raw: string, fallback: string): string {
  const candidate = raw.trim() || fallback;
  const parsed = new URL(candidate);
  return parsed.toString().replace(/\/+$/, "");
}

function parseDimensions(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 64 || parsed > 4096) {
    throw new Error(
      `Invalid embedding dimensions "${trimmed}": expected an integer between 64 and 4096.`
    );
  }
  return parsed;
}

function formatMcpSnippet(): string {
  return JSON.stringify(
    {
      mcpServers: {
        rivetmem: {
          command: "npx",
          args: ["-y", "rivetmem-mcp"],
        },
      },
    },
    null,
    2
  );
}

function printEnvInstructions(
  output: Writable,
  lang: SetupLang,
  apiKeyEnv: string,
  baseUrl: string
): void {
  if (lang === "zh") {
    output.write(`\n环境变量设置参考（请将占位符替换为你的真实 Key，切勿提交到 Git）：\n`);
    output.write(`  PowerShell (当前用户永久):\n`);
    output.write(`    [Environment]::SetEnvironmentVariable("${apiKeyEnv}", "<YOUR_API_KEY>", "User")\n`);
    output.write(`    [Environment]::SetEnvironmentVariable("RIVETMEM_BASE_URL", "${baseUrl}", "User")\n`);
    output.write(`  macOS / Linux (bash / zsh):\n`);
    output.write(`    export ${apiKeyEnv}="<YOUR_API_KEY>"\n`);
    output.write(`    export RIVETMEM_BASE_URL="${baseUrl}"\n`);
  } else {
    output.write(`\nEnvironment variable setup (replace the placeholder; never commit real keys):\n`);
    output.write(`  PowerShell (current user):\n`);
    output.write(`    [Environment]::SetEnvironmentVariable("${apiKeyEnv}", "<YOUR_API_KEY>", "User")\n`);
    output.write(`    [Environment]::SetEnvironmentVariable("RIVETMEM_BASE_URL", "${baseUrl}", "User")\n`);
    output.write(`  macOS / Linux (bash / zsh):\n`);
    output.write(`    export ${apiKeyEnv}="<YOUR_API_KEY>"\n`);
    output.write(`    export RIVETMEM_BASE_URL="${baseUrl}"\n`);
  }
}

async function probeEndpoint(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch
): Promise<{ ok: boolean; status?: number; message: string }> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      return { ok: true, status: res.status, message: `HTTP ${res.status} OK` };
    }
    return {
      ok: false,
      status: res.status,
      message: `HTTP ${res.status}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}

export async function runSetupWizard(
  options: SetupOptions = {}
): Promise<SetupResult> {
  const output = options.output ?? process.stdout;
  const input = options.input ?? process.stdin;
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const { configPath, credentialsPath } = resolveTargetPaths(options);

  // Fast non-interactive offline mode
  if (options.offline) {
    const offlinePreset = MODEL_PRESETS.find((p) => p.id === "offline")!;
    const config = buildConfigFromPreset(offlinePreset);
    writeJsonAtomic(configPath, config);
    const lang: SetupLang = options.lang ?? "en";
    output.write(
      lang === "zh"
        ? `已写入纯本地离线配置：${configPath}\n`
        : `Wrote offline FTS5-only config to: ${configPath}\n`
    );
    output.write(`${formatMcpSnippet()}\n`);
    return {
      preset: "offline",
      configPath,
      credentialsPath: null,
      savedApiKeyToCredentials: false,
      probeOk: null,
      config,
    };
  }

  // Friendly guard when run in non-TTY without custom injected stream
  if (options.input === undefined && !process.stdin.isTTY) {
    throw new Error(
      'Interactive setup requires a TTY. Use "rivetmem setup --offline" for non-interactive offline mode, or edit ~/.rivetmem/config.json directly.'
    );
  }

  const rl = createInterface({ input, output });
  const queuedLines: string[] = [];
  let lineWaiter: ((line: string) => void) | null = null;
  let streamClosed = false;

  rl.on("line", (line) => {
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = null;
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on("close", () => {
    streamClosed = true;
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = null;
      resolve("");
    }
  });

  const ask = async (prompt: string, fallback = ""): Promise<string> => {
    output.write(prompt);
    let rawLine: string;
    if (queuedLines.length > 0) {
      rawLine = queuedLines.shift()!;
    } else if (streamClosed) {
      rawLine = "";
    } else {
      rawLine = await new Promise<string>((resolve) => {
        lineWaiter = resolve;
      });
    }
    const trimmed = rawLine.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  };

  try {
    output.write("\n=== rivetmem-mcp Interactive Setup / 交互式配置向导 ===\n");

    let lang: SetupLang = options.lang ?? "en";
    if (!options.lang) {
      const langChoice = await ask(
        "Select language / 选择语言 [1=简体中文, 2=English] (default 1): ",
        "1"
      );
      lang = langChoice === "2" || langChoice.toLowerCase() === "en" ? "en" : "zh";
    }
    const isZh = lang === "zh";

    output.write(
      isZh
        ? "\n请选择模型预设（推荐搭配 A/B 可开箱即用，也可自定义任意 OpenAI 兼容服务）：\n"
        : "\nChoose a provider/model preset (A/B are recommended defaults, or configure any OpenAI-compatible server):\n"
    );
    MODEL_PRESETS.forEach((p, idx) => {
      const label = isZh ? p.labelZh : p.labelEn;
      const desc = isZh ? p.descriptionZh : p.descriptionEn;
      output.write(`  ${idx + 1}. ${label}\n     ${desc}\n`);
    });

    const presetChoice = await ask(
      isZh ? "输入序号 [1-5] (默认 1): " : "Enter choice [1-5] (default 1): ",
      "1"
    );
    const presetIdx = Number.parseInt(presetChoice, 10) - 1;
    const preset =
      MODEL_PRESETS[
        Number.isInteger(presetIdx) && presetIdx >= 0 && presetIdx < MODEL_PRESETS.length
          ? presetIdx
          : 0
      ]!;

    const config = buildConfigFromPreset(preset);
    let savedApiKeyToCredentials = false;
    let probeOk: boolean | null = null;

    if (!preset.offline) {
      const baseUrlInput = await ask(
        isZh
          ? `Base URL (默认 ${preset.baseUrl}): `
          : `Base URL (default ${preset.baseUrl}): `,
        preset.baseUrl
      );
      config.provider.baseUrl = parseUrlSafe(baseUrlInput, preset.baseUrl);

      const apiKeyEnvInput = await ask(
        isZh
          ? `API Key 环境变量名 (默认 ${preset.apiKeyEnv}): `
          : `API Key env variable name (default ${preset.apiKeyEnv}): `,
        preset.apiKeyEnv
      );
      config.provider.apiKeyEnv = apiKeyEnvInput;

      const organizerModel = await ask(
        isZh
          ? `后台整理模型 Organizer (默认 ${preset.organizerModel}): `
          : `Organizer chat model (default ${preset.organizerModel}): `,
        preset.organizerModel
      );
      config.organizer.model = organizerModel;

      const embeddingModel = await ask(
        isZh
          ? `向量模型 Embedding (默认 ${preset.embeddingModel}): `
          : `Embedding model (default ${preset.embeddingModel}): `,
        preset.embeddingModel
      );
      config.embedding.modelId = embeddingModel;

      const dimsInput = await ask(
        isZh
          ? `向量维度 [64-4096] (默认 ${preset.embeddingDimensions}): `
          : `Embedding dimensions [64-4096] (default ${preset.embeddingDimensions}): `,
        String(preset.embeddingDimensions)
      );
      config.embedding.dimensions = parseDimensions(
        dimsInput,
        preset.embeddingDimensions
      );

      const rerankAnswer = await ask(
        isZh
          ? "是否启用候选精排 Rerank？[y/N] (默认 N): "
          : "Enable Rerank? [y/N] (default N): ",
        "N"
      );
      if (/^y(es)?$/i.test(rerankAnswer)) {
        config.rerank.enabled = true;
        config.rerank.url = await ask(
          isZh
            ? "Rerank 端点 URL (留空则按 Base URL 自动推导): "
            : "Rerank endpoint URL (blank to auto-derive from Base URL): ",
          preset.rerankUrl
        );
        config.rerank.model = await ask(
          isZh
            ? `Rerank 模型 (默认 ${preset.rerankModel || "qwen3.7-text-rerank"}): `
            : `Rerank model (default ${preset.rerankModel || "qwen3.7-text-rerank"}): `,
          preset.rerankModel || "qwen3.7-text-rerank"
        );
      }

      if (preset.id === "custom") {
        const thinkingFlag = await ask(
          isZh
            ? "服务端是否支持 DashScope 私有字段 enable_thinking？[y/N] (默认 N): "
            : "Does the server accept DashScope's enable_thinking field? [y/N] (default N): ",
          "N"
        );
        config.provider.sendEnableThinking = /^y(es)?$/i.test(thinkingFlag);
      }

      output.write(
        isZh
          ? "\nAPI Key 保存方式：\n  1. 仅使用环境变量（默认，推荐；不把密钥写入任何文件）\n  2. 保存到本机用户目录 ~/.rivetmem/credentials.json（绝不会写入项目 .memory/ 或 Git）\n"
          : "\nAPI Key storage:\n  1. Environment variable only (default, recommended; no key written to disk)\n  2. Save to local ~/.rivetmem/credentials.json (never inside project .memory/ or Git)\n"
      );
      const keyMode = await ask(
        isZh ? "选择 [1/2] (默认 1): " : "Choose [1/2] (default 1): ",
        "1"
      );

      let probeKey = (env[config.provider.apiKeyEnv] ?? "").trim();
      if (keyMode === "2") {
        const rawKey = await ask(
          isZh
            ? "请输入 API Key（留空跳过写入）: "
            : "Enter API Key (leave blank to skip saving): ",
          ""
        );
        if (rawKey.length > 0) {
          writeJsonAtomic(credentialsPath, { apiKey: rawKey }, 0o600);
          savedApiKeyToCredentials = true;
          probeKey = rawKey;
          output.write(
            isZh
              ? `已安全保存 API Key 到：${credentialsPath}\n`
              : `Saved API Key to: ${credentialsPath}\n`
          );
        }
      } else {
        printEnvInstructions(output, lang, config.provider.apiKeyEnv, config.provider.baseUrl);
      }

      const probeChoice = await ask(
        isZh
          ? "\n是否发送一次轻量 GET /models 探测连通性？（不会发起计费推理）[y/N] (默认 N): "
          : "\nRun a lightweight GET /models connectivity check? (no billable inference) [y/N] (default N): ",
        "N"
      );
      if (/^y(es)?$/i.test(probeChoice)) {
        const check = await probeEndpoint(config.provider.baseUrl, probeKey, fetchFn);
        probeOk = check.ok;
        output.write(
          isZh
            ? `连通性探测结果：${check.ok ? "成功" : "失败"} (${check.message})\n`
            : `Connectivity check: ${check.ok ? "OK" : "FAILED"} (${check.message})\n`
        );
      }
    }

    // Never persist raw API keys inside config.json.
    writeJsonAtomic(configPath, config);

    output.write(
      isZh
        ? `\n配置已写入：${configPath}\n`
        : `\nConfiguration saved to: ${configPath}\n`
    );
    output.write(
      isZh
        ? "\n将以下片段粘贴到你的 MCP 客户端配置（Antigravity / Claude Desktop / Cursor / Windsurf）：\n"
        : "\nAdd this snippet to your MCP client config (Antigravity / Claude Desktop / Cursor / Windsurf):\n"
    );
    output.write(`${formatMcpSnippet()}\n\n`);
    output.write(
      isZh
        ? "下一步：在项目根目录运行 `npx rivetmem init --workspace <项目绝对路径>` 初始化 `.memory/`。\n"
        : "Next step: run `npx rivetmem init --workspace <abs-path>` to initialize `.memory/` in your project.\n"
    );

    return {
      preset: preset.id,
      configPath,
      credentialsPath: savedApiKeyToCredentials ? credentialsPath : null,
      savedApiKeyToCredentials,
      probeOk,
      config,
    };
  } finally {
    rl.close();
  }
}
