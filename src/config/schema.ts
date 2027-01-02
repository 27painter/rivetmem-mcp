import { z } from "zod";

export const PricingEntrySchema = z.object({
  inPeak: z.number().nonnegative(),
  inOffPeak: z.number().nonnegative(),
  outPeak: z.number().nonnegative(),
  outOffPeak: z.number().nonnegative(),
  cachedPeak: z.number().nonnegative().optional(),
  cachedOffPeak: z.number().nonnegative().optional(),
});

// Compatible with DashScope (1024d), OpenAI (1536d), Ollama (768d), and custom models (64-4096d).
export const EmbeddingDimensionsSchema = z.number().int().min(64).max(4096);

export const RerankProtocolSchema = z.enum([
  "dashscope-compatible",
  "dashscope-native",
]);

export const AppConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  storage: z
    .object({
      dirName: z.string().min(1).default(".memory"),
      rootPath: z.string().default(""),
      maxBootstrapBytes: z.number().int().positive().default(12000),
      defaultTokenBudget: z.number().int().positive().default(1800),
      maxTokenBudget: z.number().int().positive().default(4000),
      maxExpandedFullEntries: z.number().int().nonnegative().default(3),
    })
    .default({}),
  provider: z
    .object({
      preset: z.string().min(1).default("dashscope"),
      apiKeyEnv: z.string().min(1).default("RIVETMEM_API_KEY"),
      baseUrlEnv: z.string().min(1).default("RIVETMEM_BASE_URL"),
      rerankUrlEnv: z.string().min(1).default("RIVETMEM_RERANK_URL"),
      baseUrl: z.string().url().optional(),
      sendEnableThinking: z.boolean().default(true),
      offline: z.boolean().default(false),
      timeoutMs: z.number().int().positive().default(5000),
    })
    .default({}),
  dashscope: z
    .object({
      apiKeyEnv: z.string().min(1).default("DASHSCOPE_API_KEY"),
      baseUrlEnv: z.string().min(1).default("DASHSCOPE_BASE_URL"),
      rerankUrlEnv: z.string().min(1).default("DASHSCOPE_RERANK_URL"),
      defaultBaseUrl: z
        .string()
        .url()
        .default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
      timeoutMs: z.number().int().positive().default(5000),
    })
    .default({}),
  organizer: z
    .object({
      enabled: z.boolean().default(true),
      asyncInProcess: z.boolean().default(true),
      model: z.string().min(1).default("deepseek-v4.1-flash-1214"),
      fallbackModel: z.string().min(1).default("qwen3.8-flash"),
      enableThinking: z.boolean().default(false),
      maxTokens: z.number().int().positive().default(1200),
      temperature: z.number().min(0).max(2).default(0),
      timeoutMs: z.number().int().positive().default(12000),
      jsonRetryAttempts: z.number().int().nonnegative().default(1),
      promptCache: z
        .object({
          explicit: z.boolean().default(false),
        })
        .default({}),
    })
    .default({}),
  reconciler: z
    .object({
      enabled: z.boolean().default(false),
      model: z.string().min(1).default("deepseek-v4.1-flash-1214"),
      enableThinking: z.boolean().default(true),
      maxTokens: z.number().int().positive().default(2048),
      timeoutMs: z.number().int().positive().default(30000),
    })
    .default({}),
  embedding: z
    .object({
      enabled: z.boolean().default(true),
      modelId: z.string().min(1).default("qwen3.7-text-embedding-flash"),
      dimensions: EmbeddingDimensionsSchema.default(1024),
      batchSize: z.number().int().min(1).max(100).default(10),
      timeoutMs: z.number().int().positive().default(5000),
    })
    .default({}),
  rerank: z
    .object({
      enabled: z.boolean().default(false),
      protocol: RerankProtocolSchema.default("dashscope-compatible"),
      url: z.string().default(""),
      model: z.string().default("qwen3.7-text-rerank"),
      topKIn: z.number().int().min(1).max(500).default(15),
      topNOut: z.number().int().min(1).max(500).default(10),
      maxDocChars: z.number().int().positive().default(2000),
      timeoutMs: z.number().int().positive().default(5000),
      instruct: z
        .string()
        .default(
          "Retrieve relevant software engineering memory entries that answer the query."
        ),
    })
    .default({}),
  retrieval: z
    .object({
      ftsTopK: z.number().int().positive().default(20),
      vecTopK: z.number().int().positive().default(20),
      rrfK: z.number().int().positive().default(60),
      ftsWeight: z.number().nonnegative().default(0.55),
      vecWeight: z.number().nonnegative().default(0.45),
      scopeBoost: z.number().positive().default(1.15),
      supersededMultiplier: z.number().nonnegative().default(0.6),
      progressHalfLifeDays: z.number().positive().default(30),
      progressDecayFloor: z.number().min(0).max(1).default(0.75),
    })
    .default({}),
  circuitBreaker: z
    .object({
      failureThreshold: z.number().int().positive().default(3),
      cooldownMs: z.number().int().positive().default(300000),
    })
    .default({}),
  hooks: z
    .object({
      stopCapture: z.boolean().default(false),
    })
    .default({}),
  budget: z
    .object({
      dailyMaxCny: z.number().positive().default(2.0),
      pricingNote: z.string().optional(),
      pricingCnyPer1M: z.record(z.string(), PricingEntrySchema).default({}),
    })
    .default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type RerankProtocol = z.infer<typeof RerankProtocolSchema>;
export type EmbeddingDimensions = z.infer<typeof EmbeddingDimensionsSchema>;

export interface ResolvedProviderRuntime {
  preset: string;
  apiKey: string;
  hasApiKey: boolean;
  baseUrl: string;
  rerankUrl: string;
  sendEnableThinking: boolean;
  timeoutMs: number;
}

export interface ResolvedRuntimeConfig {
  config: AppConfig;
  provider: ResolvedProviderRuntime;
  // Kept for backward compatibility with existing callers/tests.
  dashscope: {
    apiKey: string;
    hasApiKey: boolean;
    baseUrl: string;
    rerankUrl: string;
    timeoutMs: number;
  };
  hasGlobalConfig: boolean;
  offlineMode: boolean;
  warnings: string[];
  loadedFrom: string[];
}

export interface RedactedRuntimeConfig {
  config: AppConfig;
  provider: Omit<ResolvedProviderRuntime, "apiKey">;
  dashscope: {
    hasApiKey: boolean;
    baseUrl: string;
    rerankUrl: string;
    timeoutMs: number;
  };
  hasGlobalConfig: boolean;
  offlineMode: boolean;
  warnings: string[];
  loadedFrom: string[];
}
