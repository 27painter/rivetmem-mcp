import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  checkRuntimeEnvironment,
  loadConfig,
  type ResolvedRuntimeConfig,
} from "../config/index.js";
import {
  CircuitBreakerManager,
  ENTRY_TYPES,
  GuardedChatProvider,
  GuardedEmbeddingProvider,
  MemoryDatabase,
  WorkspaceError,
  checkEmbeddingLock,
  createEntry,
  hybridSearch,
  initMemoryWorkspace,
  processOrganizeQueue,
  readEntryFile,
  recordDynamicMemory,
  resolveMemoryPaths,
  syncEntriesIncremental,
  updateEntryFile,
  writePinnedFile,
  type MemoryPaths,
} from "../core/index.js";
import {
  DashScopeChatClient,
  DashScopeEmbeddingClient,
  DashScopeRerankClient,
  UsageLedger,
  createRerankHook,
  validateRerankUrlProtocol,
} from "../providers/index.js";

const EntryTypeSchema = z.enum(ENTRY_TYPES);

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "memory_bootstrap",
    description:
      "Startup/post-compaction recall: loads pinned spec, redlines, active checkpoint, recent active entries, and appends tailReminders at the end.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        includeRecentProgress: { type: "boolean", default: true },
        maxBytes: { type: "number", default: 12000 },
      },
      required: ["workspace"],
    },
  },
  {
    name: "memory_search",
    description:
      "Hybrid search (FTS5/BM25 + optional vector RRF + optional Rerank) over dynamic memory entries with token-budgeted progressive disclosure.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        query: { type: "string", description: "Search query text." },
        types: {
          type: "array",
          items: { type: "string", enum: [...ENTRY_TYPES] },
        },
        scope: { type: "array", items: { type: "string" } },
        includeSuperseded: { type: "boolean", default: false },
        topK: { type: "number", default: 10 },
        tokenBudget: { type: "number", default: 1800 },
        useRerank: { type: "boolean" },
      },
      required: ["workspace", "query"],
    },
  },
  {
    name: "memory_get",
    description:
      "Expand full Markdown content and provenance metadata for up to 10 entry IDs.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
        },
      },
      required: ["workspace", "ids"],
    },
  },
  {
    name: "memory_record",
    description:
      "Fast-Ack write of a dynamic memory entry (decision/gotcha/progress/convention). Secret-guarded and indexed immediately; async organize runs in background when online.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        type: { type: "string", enum: [...ENTRY_TYPES] },
        title: { type: "string" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        scope: { type: "array", items: { type: "string" } },
        evidenceFiles: { type: "array", items: { type: "string" } },
        sessionId: { type: "string" },
        supersedesId: { type: "string" },
      },
      required: ["workspace", "type", "title", "content"],
    },
  },
  {
    name: "memory_checkpoint",
    description:
      "Update pinned/active-checkpoint.md for phase completion or handoff, append a searchable progress entry, and return tailReminders as the final key.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        phase: { type: "string" },
        completed: { type: "array", items: { type: "string" } },
        inProgress: { type: "array", items: { type: "string" } },
        nextActions: { type: "array", items: { type: "string" } },
        openQuestions: { type: "array", items: { type: "string" } },
        evidencePaths: { type: "array", items: { type: "string" } },
        tailReminders: { type: "array", items: { type: "string" } },
        sessionId: { type: "string" },
      },
      required: ["workspace", "phase", "completed", "inProgress", "nextActions"],
    },
  },
  {
    name: "memory_supersede",
    description:
      "Explicitly supersede an existing dynamic entry with a new entry while preserving the old Markdown file and revision chain.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
        oldId: { type: "string" },
        newTitle: { type: "string" },
        newContent: { type: "string" },
        reason: { type: "string" },
        evidenceFiles: { type: "array", items: { type: "string" } },
        sessionId: { type: "string" },
      },
      required: ["workspace", "oldId", "newTitle", "newContent", "reason"],
    },
  },
  {
    name: "memory_status",
    description:
      "Health diagnostics: Node/SQLite versions, entry counts, embedding lock, rerank URL check, circuit breaker states, and day/month usage summary.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Absolute path to the project workspace root (required).",
        },
      },
      required: ["workspace"],
    },
  },
] as const;

const BootstrapArgsSchema = z.object({
  workspace: z.string().optional(),
  includeRecentProgress: z.boolean().default(true),
  maxBytes: z.number().int().positive().max(100_000).default(12000),
});

const SearchArgsSchema = z.object({
  workspace: z.string().optional(),
  query: z.string().min(1),
  types: z.array(EntryTypeSchema).optional(),
  scope: z.array(z.string()).optional(),
  includeSuperseded: z.boolean().default(false),
  topK: z.number().int().positive().max(50).default(10),
  tokenBudget: z.number().int().positive().max(4000).default(1800),
  useRerank: z.boolean().optional(),
});

const GetArgsSchema = z.object({
  workspace: z.string().optional(),
  ids: z.array(z.string().min(1)).min(1).max(10),
});

const RecordArgsSchema = z.object({
  workspace: z.string().optional(),
  type: EntryTypeSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).optional(),
  scope: z.array(z.string()).optional(),
  evidenceFiles: z.array(z.string()).optional(),
  sessionId: z.string().optional(),
  supersedesId: z.string().optional(),
});

const CheckpointArgsSchema = z.object({
  workspace: z.string().optional(),
  phase: z.string().min(1),
  completed: z.array(z.string()),
  inProgress: z.array(z.string()),
  nextActions: z.array(z.string()),
  openQuestions: z.array(z.string()).optional(),
  evidencePaths: z.array(z.string()).optional(),
  tailReminders: z.array(z.string()).optional(),
  sessionId: z.string().optional(),
});

const SupersedeArgsSchema = z.object({
  workspace: z.string().optional(),
  oldId: z.string().min(1),
  newTitle: z.string().min(1),
  newContent: z.string().min(1),
  reason: z.string().min(1),
  evidenceFiles: z.array(z.string()).optional(),
  sessionId: z.string().optional(),
});

const StatusArgsSchema = z.object({
  workspace: z.string().optional(),
});

export class EntryNotFoundError extends Error {
  public readonly code = "ENTRY_NOT_FOUND";
  constructor(id: string) {
    super(`Entry "${id}" was not found in dynamic memory entries/.`);
    this.name = "EntryNotFoundError";
  }
}

export function extractTailReminders(redlinesMarkdown: string): string[] {
  const lines = redlinesMarkdown.replace(/\r\n/g, "\n").split("\n");
  const startIdx = lines.findIndex((l) => /^##\s+TAIL_REMINDERS/i.test(l.trim()));
  if (startIdx === -1) return [];

  const reminders: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("## ")) break;
    const match = /^(?:\d+[.)]|[-*])\s+(.+)$/.exec(trimmed);
    if (match && match[1]) {
      reminders.push(match[1].trim());
      if (reminders.length >= 5) break;
    }
  }
  return reminders;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: `${buf.subarray(0, Math.max(0, maxBytes)).toString("utf8")}\n...[truncated]`,
    truncated: true,
  };
}

function readTextIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

export interface ResolveMcpWorkspaceOptions {
  tryListRoots?: () => Promise<string[]>;
  dirName?: string;
  rootPath?: string;
  env?: NodeJS.ProcessEnv;
  installDir?: string;
}

export async function resolveMcpWorkspace(
  explicitWorkspace: string | undefined,
  options: ResolveMcpWorkspaceOptions = {}
): Promise<string> {
  const direct = (explicitWorkspace ?? "").trim();
  if (direct.length > 0) {
    const paths = resolveMemoryPaths(direct, {
      dirName: options.dirName,
      rootPath: options.rootPath,
      env: options.env,
      installDir: options.installDir,
    });
    return paths.workspaceRoot;
  }

  if (options.tryListRoots) {
    try {
      const roots = await Promise.race([
        options.tryListRoots(),
        new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1500)),
      ]);
      if (roots.length === 1 && roots[0]!.startsWith("file://")) {
        const converted = fileURLToPath(roots[0]!);
        const paths = resolveMemoryPaths(converted, {
          dirName: options.dirName,
          rootPath: options.rootPath,
          env: options.env,
          installDir: options.installDir,
        });
        return paths.workspaceRoot;
      }
    } catch {
      // Ignore roots/list failure and fall through to explicit WORKSPACE_REQUIRED error.
    }
  }

  throw new WorkspaceError(
    "WORKSPACE_REQUIRED",
    "Parameter 'workspace' is required (refusing to fall back to process.cwd(), user home directory, or rivetmem-mcp install directory)."
  );
}

export interface McpMemoryServiceOptions {
  tryListRoots?: () => Promise<string[]>;
  env?: NodeJS.ProcessEnv;
  installDir?: string;
  onBackgroundError?: (err: unknown) => void;
  backgroundOrganizerOverride?: (paths: MemoryPaths, db: MemoryDatabase, runtime: ResolvedRuntimeConfig) => Promise<unknown>;
}

export class McpMemoryService {
  private readonly tryListRoots?: () => Promise<string[]>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly installDir?: string;
  private readonly onBackgroundError: (err: unknown) => void;
  private readonly backgroundOrganizerOverride?: McpMemoryServiceOptions["backgroundOrganizerOverride"];
  private readonly runningWorkers = new Set<string>();

  constructor(options: McpMemoryServiceOptions = {}) {
    this.tryListRoots = options.tryListRoots;
    this.env = options.env ?? process.env;
    this.installDir = options.installDir;
    this.onBackgroundError =
      options.onBackgroundError ??
      ((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[rivetmem-mcp:bg] ${msg}\n`);
      });
    this.backgroundOrganizerOverride = options.backgroundOrganizerOverride;
  }

  private async openWorkspace(explicitWorkspace: string | undefined): Promise<{
    runtime: ResolvedRuntimeConfig;
    paths: MemoryPaths;
    db: MemoryDatabase;
  }> {
    const baseRuntime = loadConfig({ env: this.env });
    const ws = await resolveMcpWorkspace(explicitWorkspace, {
      tryListRoots: this.tryListRoots,
      dirName: baseRuntime.config.storage.dirName,
      rootPath: baseRuntime.config.storage.rootPath,
      env: this.env,
      installDir: this.installDir,
    });
    const runtime = loadConfig({ workspacePath: ws, env: this.env });
    const { paths } = initMemoryWorkspace(ws, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
      env: this.env,
      installDir: this.installDir,
    });
    const db = new MemoryDatabase(paths.dbFile);
    return { runtime, paths, db };
  }

  public async callTool(name: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    switch (name) {
      case "memory_bootstrap":
        return this.bootstrap(BootstrapArgsSchema.parse(rawArgs ?? {}));
      case "memory_search":
        return this.search(SearchArgsSchema.parse(rawArgs ?? {}));
      case "memory_get":
        return this.get(GetArgsSchema.parse(rawArgs ?? {}));
      case "memory_record":
        return this.record(RecordArgsSchema.parse(rawArgs ?? {}));
      case "memory_checkpoint":
        return this.checkpoint(CheckpointArgsSchema.parse(rawArgs ?? {}));
      case "memory_supersede":
        return this.supersede(SupersedeArgsSchema.parse(rawArgs ?? {}));
      case "memory_status":
        return this.status(StatusArgsSchema.parse(rawArgs ?? {}));
      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  private async bootstrap(args: z.infer<typeof BootstrapArgsSchema>) {
    const { runtime, paths, db } = await this.openWorkspace(args.workspace);
    try {
      syncEntriesIncremental(paths, db);
      const maxBytes = Math.min(args.maxBytes, runtime.config.storage.maxBootstrapBytes);
      const perPinnedCap = Math.max(512, Math.floor(maxBytes / 3));
      const warnings = [...runtime.warnings];

      const specRaw = readTextIfExists(paths.specFile);
      const redlinesRaw = readTextIfExists(paths.redlinesFile);
      const checkpointRaw = readTextIfExists(paths.checkpointFile);

      const specTrunc = truncateUtf8(specRaw, perPinnedCap);
      const redlinesTrunc = truncateUtf8(redlinesRaw, perPinnedCap);
      const checkpointTrunc = truncateUtf8(checkpointRaw, perPinnedCap);
      if (specTrunc.truncated || redlinesTrunc.truncated || checkpointTrunc.truncated) {
        warnings.push("One or more pinned files were truncated to respect maxBytes.");
      }

      const tailReminders = extractTailReminders(redlinesRaw);
      const whereClause = args.includeRecentProgress
        ? "status = 'active'"
        : "status = 'active' AND type != 'progress'";
      const recentRows = db.raw
        .prepare(
          `SELECT id, type, status, organized, title, summary, file_path, updated_at
           FROM memory_entries WHERE ${whereClause} ORDER BY updated_at DESC LIMIT 5`
        )
        .all() as Array<{
        id: string;
        type: string;
        status: string;
        organized: number;
        title: string;
        summary: string;
        file_path: string;
        updated_at: string;
      }>;

      const cb = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });
      const lock = checkEmbeddingLock(
        db,
        runtime.config.embedding.modelId,
        runtime.config.embedding.dimensions
      );
      if (lock.status === "mismatch" && lock.warning) {
        warnings.push(lock.warning);
      }

      // Guarantee tailReminders is the LAST key in returned JSON for recency attention.
      return {
        workspace: paths.workspaceRoot,
        spec: specTrunc.text,
        redlines: redlinesTrunc.text,
        checkpoint: checkpointTrunc.text,
        recentEntries: recentRows.map((r) => ({
          id: r.id,
          type: r.type,
          status: r.status,
          organized: r.organized === 1,
          title: r.title,
          summary: r.summary,
          filePath: r.file_path,
          updatedAt: r.updated_at,
        })),
        meta: {
          degraded: runtime.offlineMode || lock.status === "mismatch" || cb.getState("embedding").state === "OPEN",
          offlineMode: runtime.offlineMode,
          warnings,
        },
        tailReminders,
      };
    } finally {
      db.close();
    }
  }

  private async search(args: z.infer<typeof SearchArgsSchema>) {
    const { runtime, paths, db } = await this.openWorkspace(args.workspace);
    try {
      syncEntriesIncremental(paths, db);
      const ledger = new UsageLedger(paths.logsDir, runtime.config);
      const cb = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });

      const embeddingProvider =
        !runtime.offlineMode && runtime.config.embedding.enabled
          ? new GuardedEmbeddingProvider({
              inner: new DashScopeEmbeddingClient({
                baseUrl: runtime.dashscope.baseUrl,
                apiKey: runtime.dashscope.apiKey,
                modelId: runtime.config.embedding.modelId,
                dimensions: runtime.config.embedding.dimensions,
                batchSize: runtime.config.embedding.batchSize,
                timeoutMs: runtime.config.embedding.timeoutMs,
              }),
              circuitBreaker: cb,
            })
          : null;

      const wantsRerank = args.useRerank ?? runtime.config.rerank.enabled;
      const rerankHook =
        !runtime.offlineMode && wantsRerank
          ? createRerankHook({
              provider: new DashScopeRerankClient({
                url: runtime.dashscope.rerankUrl,
                protocol: runtime.config.rerank.protocol,
                apiKey: runtime.dashscope.apiKey,
                model: runtime.config.rerank.model,
                timeoutMs: runtime.config.rerank.timeoutMs,
                maxDocChars: runtime.config.rerank.maxDocChars,
                instruct: runtime.config.rerank.instruct,
              }),
              circuitBreaker: cb,
              usageLedger: ledger,
            })
          : null;

      const res = await hybridSearch(db, runtime.config, {
        query: args.query,
        types: args.types,
        scope: args.scope,
        includeSuperseded: args.includeSuperseded,
        topK: args.topK,
        tokenBudget: args.tokenBudget,
        useRerank: wantsRerank,
        embeddingProvider,
        rerankHook,
        usageLedger: ledger,
      });
      return res as unknown as Record<string, unknown>;
    } finally {
      db.close();
    }
  }

  private async get(args: z.infer<typeof GetArgsSchema>) {
    const { paths, db } = await this.openWorkspace(args.workspace);
    try {
      syncEntriesIncremental(paths, db);
      const entries: Array<Record<string, unknown>> = [];
      const missingIds: string[] = [];
      for (const id of args.ids) {
        const row = db.getEntryById(id);
        if (!row) {
          missingIds.push(id);
          continue;
        }
        entries.push({
          id: row.id,
          type: row.type,
          status: row.status,
          organized: row.organized,
          title: row.title,
          summary: row.summary,
          body: row.body,
          tags: row.tags,
          scope: row.scope,
          source: row.source,
          relations: row.relations,
          filePath: row.filePath,
        });
      }
      return { entries, missingIds };
    } finally {
      db.close();
    }
  }

  private scheduleAsyncOrganize(workspaceRoot: string, runtime: ResolvedRuntimeConfig): void {
    if (this.runningWorkers.has(workspaceRoot)) return;
    this.runningWorkers.add(workspaceRoot);

    setImmediate(() => {
      void (async () => {
        let db: MemoryDatabase | undefined;
        try {
          const paths = resolveMemoryPaths(workspaceRoot, {
            dirName: runtime.config.storage.dirName,
            rootPath: runtime.config.storage.rootPath,
            env: this.env,
            installDir: this.installDir,
          });
          db = new MemoryDatabase(paths.dbFile);
          if (this.backgroundOrganizerOverride) {
            await this.backgroundOrganizerOverride(paths, db, runtime);
            return;
          }
          const ledger = new UsageLedger(paths.logsDir, runtime.config);
          const cb = new CircuitBreakerManager(db, {
            failureThreshold: runtime.config.circuitBreaker.failureThreshold,
            cooldownMs: runtime.config.circuitBreaker.cooldownMs,
          });
          const chatProvider = new GuardedChatProvider({
            inner: new DashScopeChatClient({
              baseUrl: runtime.provider.baseUrl,
              apiKey: runtime.provider.apiKey,
              defaultTimeoutMs: runtime.config.organizer.timeoutMs,
              sendEnableThinking: runtime.provider.sendEnableThinking,
            }),
            circuitBreaker: cb,
            usageLedger: ledger,
          });
          const embeddingProvider = runtime.config.embedding.enabled
            ? new GuardedEmbeddingProvider({
                inner: new DashScopeEmbeddingClient({
                  baseUrl: runtime.dashscope.baseUrl,
                  apiKey: runtime.dashscope.apiKey,
                  modelId: runtime.config.embedding.modelId,
                  dimensions: runtime.config.embedding.dimensions,
                  batchSize: runtime.config.embedding.batchSize,
                  timeoutMs: runtime.config.embedding.timeoutMs,
                }),
                circuitBreaker: cb,
                usageLedger: ledger,
              })
            : null;
          await processOrganizeQueue({
            paths,
            db,
            config: runtime.config,
            chatProvider,
            embeddingProvider,
            usageLedger: ledger,
            limit: 1,
          });
        } catch (err) {
          this.onBackgroundError(err);
        } finally {
          try {
            db?.close();
          } catch {
            // ignore close error in bg cleanup
          }
          this.runningWorkers.delete(workspaceRoot);
        }
      })();
    });
  }

  private async record(args: z.infer<typeof RecordArgsSchema>) {
    const { runtime, paths, db } = await this.openWorkspace(args.workspace);
    try {
      const res = recordDynamicMemory(paths, db, {
        type: args.type,
        title: args.title,
        body: args.content,
        tags: args.tags,
        scope: args.scope,
        evidenceFiles: args.evidenceFiles,
        sessionId: args.sessionId,
        supersedes: args.supersedesId ?? null,
      });

      const canRunAsync =
        runtime.config.organizer.enabled &&
        runtime.config.organizer.asyncInProcess &&
        (!runtime.offlineMode || Boolean(this.backgroundOrganizerOverride)) &&
        this.env.RIVETMEM_DISABLE_ASYNC_WORKER !== "1" &&
        this.env.LOCAL_MEMORY_DISABLE_ASYNC_WORKER !== "1";

      if (canRunAsync) {
        this.scheduleAsyncOrganize(paths.workspaceRoot, runtime);
      }

      return {
        ...res,
        warnings: [...res.warnings, ...runtime.warnings],
      };
    } finally {
      db.close();
    }
  }

  private async checkpoint(args: z.infer<typeof CheckpointArgsSchema>) {
    const { paths, db } = await this.openWorkspace(args.workspace);
    try {
      const now = new Date().toISOString();
      const redlinesRaw = readTextIfExists(paths.redlinesFile);
      const tailReminders =
        args.tailReminders && args.tailReminders.length > 0
          ? args.tailReminders.slice(0, 5)
          : extractTailReminders(redlinesRaw);

      const listOrNone = (arr?: string[]) =>
        arr && arr.length > 0 ? arr.map((x) => `- ${x}`).join("\n") : "- 暂无";
      const numberedOrNone = (arr?: string[]) =>
        arr && arr.length > 0
          ? arr.map((x, i) => `${i + 1}. ${x}`).join("\n")
          : "1. 暂无";

      const markdown = [
        "---",
        `updated_at: ${now}`,
        `phase: ${args.phase}`,
        `session_id: ${args.sessionId ?? "local"}`,
        "---",
        "",
        "# 当前任务交接检查点（Active Checkpoint）",
        "",
        "## 已完成（附可核验证据）",
        listOrNone(args.completed),
        "",
        "## 进行中",
        listOrNone(args.inProgress),
        "",
        "## 下一步明确动作（新窗口直接从此开始）",
        numberedOrNone(args.nextActions),
        "",
        "## 关键边界条件与未决问题",
        listOrNone(args.openQuestions),
        "",
        "## 证据文件",
        listOrNone(args.evidencePaths),
        "",
        "## 末尾红线复述（原样拷贝自 redlines.md#TAIL_REMINDERS）",
        numberedOrNone(tailReminders),
        "",
      ].join("\n");

      const checkpointPath = writePinnedFile(
        paths,
        "active-checkpoint.md",
        markdown,
        "checkpoint"
      );

      const progressEntry = createEntry(paths, {
        type: "progress",
        title: `检查点：${args.phase}`,
        summary: `完成 ${args.completed.length} 项，进行中 ${args.inProgress.length} 项，下一步 ${args.nextActions.length} 项。`,
        body: markdown,
        tags: ["checkpoint"],
        evidenceFiles: args.evidencePaths ?? [],
        sessionId: args.sessionId ?? "local",
        status: "active",
        organized: true,
        now,
      });
      db.upsertEntry(progressEntry);

      // Guarantee tailReminders is the LAST key in returned JSON.
      return {
        checkpointPath,
        updatedAt: now,
        progressEntryId: progressEntry.frontmatter.id,
        tailReminders,
      };
    } finally {
      db.close();
    }
  }

  private async supersede(args: z.infer<typeof SupersedeArgsSchema>) {
    const { paths, db } = await this.openWorkspace(args.workspace);
    try {
      syncEntriesIncremental(paths, db);
      const oldRow = db.getEntryById(args.oldId);
      if (!oldRow) {
        throw new EntryNotFoundError(args.oldId);
      }
      const oldAbs = path.join(paths.memoryRoot, oldRow.filePath);
      const oldStored = readEntryFile(paths, oldAbs);
      const now = new Date().toISOString();

      const newEntry = createEntry(paths, {
        type: oldStored.frontmatter.type,
        title: args.newTitle,
        body: `${args.newContent.trim()}\n\n## 修订历史\n- ${now} [agent:supersede] 替代 ${oldRow.id}：${args.reason}`,
        tags: oldStored.frontmatter.tags,
        scope: oldStored.frontmatter.scope,
        evidenceFiles: args.evidenceFiles ?? [],
        sessionId: args.sessionId ?? "local",
        supersedes: oldRow.id,
        status: "active",
        organized: true,
        now,
      });

      const updatedOld = updateEntryFile(paths, oldStored, {
        status: "superseded",
        organized: true,
        superseded_by: newEntry.frontmatter.id,
        body: `${oldStored.body}\n\n## 修订历史\n- ${now} [agent:supersede] 已被 ${newEntry.frontmatter.id} 替代：${args.reason}`,
        now,
      });

      db.upsertEntry(newEntry);
      db.upsertEntry(updatedOld);

      return {
        oldId: oldRow.id,
        newId: newEntry.frontmatter.id,
        status: "superseded_chain_updated",
      };
    } finally {
      db.close();
    }
  }

  private async status(args: z.infer<typeof StatusArgsSchema>) {
    const { runtime, paths, db } = await this.openWorkspace(args.workspace);
    try {
      syncEntriesIncremental(paths, db);
      const envCheck = checkRuntimeEnvironment();
      const cb = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });
      const rerankUrlCheck = validateRerankUrlProtocol(
        runtime.dashscope.rerankUrl,
        runtime.config.rerank.protocol
      );
      const ledger = new UsageLedger(paths.logsDir, runtime.config);
      const lock = checkEmbeddingLock(
        db,
        runtime.config.embedding.modelId,
        runtime.config.embedding.dimensions
      );
      return {
        runtime: envCheck,
        offlineMode: runtime.offlineMode,
        memoryRoot: paths.memoryRoot,
        indexMeta: db.getAllMeta(),
        embeddingLock: lock,
        rerankUrlCheck,
        circuitBreakers: cb.getAllStates(),
        counts: db.getCounts(),
        dayUsage: ledger.getSummary({ scope: "day" }),
        monthUsage: ledger.getSummary({ scope: "month" }),
        warnings: [
          ...runtime.warnings,
          ...(lock.warning ? [lock.warning] : []),
          ...(rerankUrlCheck.warning ? [rerankUrlCheck.warning] : []),
        ],
      };
    } finally {
      db.close();
    }
  }
}
