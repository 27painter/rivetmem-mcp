import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppConfigSchema,
  type AppConfig,
  type RedactedRuntimeConfig,
  type RerankProtocol,
  type ResolvedRuntimeConfig,
} from "./schema.js";

const DEFAULT_CONFIG_FILENAME = "config.default.json";
const GLOBAL_CONFIG_DIRNAME = ".rivetmem";
const GLOBAL_CONFIG_FILENAME = "config.json";
const GLOBAL_CREDENTIALS_FILENAME = "credentials.json";

function getPackageRoot(): string {
  // Works both from src/config/loader.ts and dist/src/config/loader.js
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..");
  if (existsSync(path.join(candidate, DEFAULT_CONFIG_FILENAME))) {
    return candidate;
  }
  return path.resolve(here, "..", "..", "..");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const prev = result[key];
    if (isPlainObject(prev) && isPlainObject(value)) {
      result[key] = deepMerge(prev, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Config file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export function getGlobalConfigDir(
  env?: NodeJS.ProcessEnv,
  useDefaultHome = true
): string | null {
  const effectiveEnv = env ?? process.env;
  const override = (effectiveEnv.RIVETMEM_HOME ?? "").trim();
  if (override.length > 0) {
    return path.resolve(override);
  }
  if (!useDefaultHome) {
    const explicitHome = (
      effectiveEnv.HOME ??
      effectiveEnv.USERPROFILE ??
      ""
    ).trim();
    if (explicitHome.length === 0) {
      return null;
    }
    return path.join(path.resolve(explicitHome), GLOBAL_CONFIG_DIRNAME);
  }
  return path.join(os.homedir(), GLOBAL_CONFIG_DIRNAME);
}

export function getGlobalConfigPath(
  env?: NodeJS.ProcessEnv,
  useDefaultHome = true
): string | null {
  const dir = getGlobalConfigDir(env, useDefaultHome);
  return dir ? path.join(dir, GLOBAL_CONFIG_FILENAME) : null;
}

export function getGlobalCredentialsPath(
  env?: NodeJS.ProcessEnv,
  useDefaultHome = true
): string | null {
  const dir = getGlobalConfigDir(env, useDefaultHome);
  return dir ? path.join(dir, GLOBAL_CREDENTIALS_FILENAME) : null;
}

export function deriveRerankUrl(
  baseUrl: string,
  protocol: RerankProtocol,
  explicitUrl = ""
): string {
  const candidate = explicitUrl.trim();
  let resolved: string;

  if (candidate.length > 0) {
    resolved = stripTrailingSlashes(candidate);
  } else {
    const parsedBase = new URL(baseUrl);
    if (protocol === "dashscope-compatible") {
      resolved = `${parsedBase.origin}/compatible-api/v1/reranks`;
    } else {
      resolved = `${parsedBase.origin}/api/v1/services/rerank/text-rerank/text-rerank`;
    }
  }

  // Validate resolved URL syntax
  new URL(resolved);

  if (
    protocol === "dashscope-compatible" &&
    resolved.includes("/compatible-mode/")
  ) {
    throw new Error(
      `Invalid DashScope rerank URL "${resolved}": compatible rerank uses "/compatible-api/v1/reranks", NOT "/compatible-mode/v1/reranks".`
    );
  }

  return resolved;
}

export interface LoadConfigOptions {
  workspacePath?: string;
  configPath?: string;
  defaultConfigPath?: string;
  env?: NodeJS.ProcessEnv;
}

function readStoredApiKey(credentialsPath: string | null): string {
  if (!credentialsPath || !existsSync(credentialsPath)) return "";
  try {
    const parsed = readJsonObject(credentialsPath);
    return typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  } catch {
    return "";
  }
}

export function loadConfig(options: LoadConfigOptions = {}): ResolvedRuntimeConfig {
  const hasExplicitEnv = options.env !== undefined;
  const env = options.env ?? process.env;
  const loadedFrom: string[] = [];
  const warnings: string[] = [];

  const defaultPath =
    options.defaultConfigPath ??
    path.join(getPackageRoot(), DEFAULT_CONFIG_FILENAME);

  let merged: Record<string, unknown> = {};
  if (existsSync(defaultPath)) {
    merged = deepMerge(merged, readJsonObject(defaultPath));
    loadedFrom.push(defaultPath);
  } else {
    warnings.push(
      `Default config file not found at "${defaultPath}"; falling back to schema defaults.`
    );
  }

  // 2. Global user config (~/.rivetmem/config.json), unless hermetic env: {} was passed.
  const globalConfigPath = getGlobalConfigPath(env, !hasExplicitEnv);
  const globalCredentialsPath = getGlobalCredentialsPath(env, !hasExplicitEnv);
  let hasGlobalConfig = false;
  if (globalConfigPath && existsSync(globalConfigPath)) {
    merged = deepMerge(merged, readJsonObject(globalConfigPath));
    loadedFrom.push(globalConfigPath);
    hasGlobalConfig = true;
  }

  // 3. Explicit config path override (CLI arg or RIVETMEM_CONFIG_PATH / MEMORY_CONFIG_PATH)
  const extraConfigPath = (
    options.configPath ??
    env.RIVETMEM_CONFIG_PATH ??
    env.MEMORY_CONFIG_PATH ??
    ""
  ).trim();
  if (extraConfigPath.length > 0) {
    if (!existsSync(extraConfigPath)) {
      throw new Error(
        `Configured config path does not exist: ${extraConfigPath}`
      );
    }
    merged = deepMerge(merged, readJsonObject(extraConfigPath));
    loadedFrom.push(extraConfigPath);
  }

  // 4. Workspace-level override (<workspace>/.memory/config.json)
  if (options.workspacePath && options.workspacePath.trim().length > 0) {
    const dirName =
      isPlainObject(merged.storage) && typeof merged.storage.dirName === "string"
        ? merged.storage.dirName
        : ".memory";
    const workspaceConfigPath = path.join(
      options.workspacePath,
      dirName,
      "config.json"
    );
    if (existsSync(workspaceConfigPath)) {
      merged = deepMerge(merged, readJsonObject(workspaceConfigPath));
      loadedFrom.push(workspaceConfigPath);
    }
  }

  const parsed = AppConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid rivetmem-mcp configuration: ${detail}`);
  }

  const config: AppConfig = parsed.data;

  // API key precedence: provider env > dashscope env > optional ~/.rivetmem/credentials.json
  let apiKey = "";
  if (!config.provider.offline) {
    apiKey =
      (env[config.provider.apiKeyEnv] ?? "").trim() ||
      (env[config.dashscope.apiKeyEnv] ?? "").trim() ||
      readStoredApiKey(globalCredentialsPath);
  }

  const hasApiKey = apiKey.length > 0;
  const offlineMode = config.provider.offline || !hasApiKey;

  if (offlineMode && !config.provider.offline) {
    warnings.push(
      `No API key found in ${config.provider.apiKeyEnv} or ${config.dashscope.apiKeyEnv}; running in offline FTS5-only mode. Run "npx rivetmem setup" to configure provider/models, or continue in free offline FTS5 mode.`
    );
  }

  const rawBaseUrl = (
    (env[config.provider.baseUrlEnv] ?? "").trim() ||
    (env[config.dashscope.baseUrlEnv] ?? "").trim() ||
    (config.provider.baseUrl ?? "").trim() ||
    config.dashscope.defaultBaseUrl
  ).trim();
  // Validate baseUrl syntax
  new URL(rawBaseUrl);
  const baseUrl = stripTrailingSlashes(rawBaseUrl);

  const envRerankUrl =
    (env[config.provider.rerankUrlEnv] ?? "").trim() ||
    (env[config.dashscope.rerankUrlEnv] ?? "").trim();
  const rerankUrl = deriveRerankUrl(
    baseUrl,
    config.rerank.protocol,
    envRerankUrl.length > 0 ? envRerankUrl : config.rerank.url
  );

  const timeoutMs = config.provider.timeoutMs ?? config.dashscope.timeoutMs;

  return {
    config,
    provider: {
      preset: config.provider.preset,
      apiKey,
      hasApiKey,
      baseUrl,
      rerankUrl,
      sendEnableThinking: config.provider.sendEnableThinking,
      timeoutMs,
    },
    dashscope: {
      apiKey,
      hasApiKey,
      baseUrl,
      rerankUrl,
      timeoutMs,
    },
    hasGlobalConfig,
    offlineMode,
    warnings,
    loadedFrom,
  };
}

export function redactConfigForLog(
  resolved: ResolvedRuntimeConfig
): RedactedRuntimeConfig {
  return {
    config: resolved.config,
    provider: {
      preset: resolved.provider.preset,
      hasApiKey: resolved.provider.hasApiKey,
      baseUrl: resolved.provider.baseUrl,
      rerankUrl: resolved.provider.rerankUrl,
      sendEnableThinking: resolved.provider.sendEnableThinking,
      timeoutMs: resolved.provider.timeoutMs,
    },
    dashscope: {
      hasApiKey: resolved.dashscope.hasApiKey,
      baseUrl: resolved.dashscope.baseUrl,
      rerankUrl: resolved.dashscope.rerankUrl,
      timeoutMs: resolved.dashscope.timeoutMs,
    },
    hasGlobalConfig: resolved.hasGlobalConfig,
    offlineMode: resolved.offlineMode,
    warnings: resolved.warnings,
    loadedFrom: resolved.loadedFrom,
  };
}
