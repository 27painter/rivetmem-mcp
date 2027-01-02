import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, checkRuntimeEnvironment } from "./config/index.js";
import {
  CircuitBreakerManager,
  GuardedChatProvider,
  GuardedEmbeddingProvider,
  MemoryDatabase,
  checkEmbeddingLock,
  executeReindexForce,
  initMemoryWorkspace,
  organizePendingStopCandidates,
  planReindex,
  rebuildIndexFromMarkdown,
  resolveMemoryPaths,
  runReconcile,
  searchFts,
  syncEntriesIncremental,
} from "./core/index.js";
import { runHookSessionStart } from "./hook-session-start.js";
import { installAntigravityPlugin } from "./install.js";
import {
  DashScopeChatClient,
  DashScopeEmbeddingClient,
  UsageLedger,
  validateRerankUrlProtocol,
} from "./providers/index.js";
import { runSetupWizard, type SetupLang } from "./setup.js";

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "..", "package.json"),
      path.resolve(here, "..", "..", "package.json"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.length > 0) {
          return pkg.version;
        }
      }
    }
  } catch {
    // Fallback below
  }
  return "1.1.0";
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printHelp(): void {
  const help = [
    `rivetmem (rivetmem-mcp v${readPackageVersion()})`,
    "",
    "Usage:",
    "  rivetmem setup [--lang zh|en] [--offline] [--config-path <file>]",
    "  rivetmem init --workspace <dir>",
    "  rivetmem rebuild --workspace <dir>",
    "  rivetmem reindex --workspace <dir> (--dry-run | --force)",
    "  rivetmem organize --workspace <dir> [--limit N]",
    "  rivetmem reconcile --workspace <dir> [--dry-run]",
    "  rivetmem usage --workspace <dir>",
    "  rivetmem doctor --workspace <dir>",
    "  rivetmem search <query> --workspace <dir> [--include-superseded]",
    "  rivetmem hook-session-start",
    "  rivetmem hook antigravity <session-start|pre-invocation|stop>",
    "  rivetmem install --ide antigravity",
    "",
    "Options:",
    "  -h, --help      Show help",
    "  -v, --version   Show version",
    "",
  ].join("\n");
  process.stdout.write(help);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";

  if (command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }

  if (command === "hook-session-start") {
    runHookSessionStart();
    return;
  }

  if (command === "install") {
    const inlineIde = args
      .find((arg) => arg.startsWith("--ide="))
      ?.slice("--ide=".length);
    const ide = getFlagValue(args, "--ide") ?? inlineIde;
    if (ide !== "antigravity") {
      process.stderr.write("Usage: rivetmem install --ide antigravity\n");
      process.exitCode = 1;
      return;
    }
    const result = installAntigravityPlugin();
    printJson({
      command: "install",
      ok: true,
      ...result,
    });
    return;
  }

  if (command === "setup") {
    const rawLang = getFlagValue(args, "--lang");
    const lang: SetupLang | undefined =
      rawLang === "zh" || rawLang === "en" ? rawLang : undefined;
    const offline = hasFlag(args, "--offline");
    const configPath = getFlagValue(args, "--config-path");
    await runSetupWizard({ lang, offline, configPath });
    return;
  }

  const workspaceArg = getFlagValue(args, "--workspace") ?? "";

  if (command === "init") {
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const res = initMemoryWorkspace(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const db = new MemoryDatabase(res.paths.dbFile);
    try {
      const hint =
        !runtime.hasGlobalConfig && runtime.offlineMode && !runtime.config.provider.offline
          ? 'Tip: run "npx rivetmem setup" to choose your provider/models, or keep using free offline FTS5 mode.'
          : undefined;
      printJson({
        command: "init",
        ok: true,
        memoryRoot: res.paths.memoryRoot,
        sqliteVersion: db.sqliteVersion,
        createdDirs: res.createdDirs.length,
        createdFiles: res.createdFiles,
        ...(hint ? { hint } : {}),
      });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "rebuild") {
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const rebuild = rebuildIndexFromMarkdown(paths, db);
      const counts = db.getCounts();
      printJson({
        command: "rebuild",
        ok: true,
        dbFile: paths.dbFile,
        sqliteVersion: db.sqliteVersion,
        rebuild,
        counts,
      });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "doctor") {
    const envCheck = checkRuntimeEnvironment();
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const db = new MemoryDatabase(paths.dbFile);
    try {
      const cb = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });
      const rerankUrlCheck = validateRerankUrlProtocol(
        runtime.provider.rerankUrl,
        runtime.config.rerank.protocol
      );
      printJson({
        command: "doctor",
        ok: envCheck.ok && rerankUrlCheck.ok,
        runtime: envCheck,
        providerPreset: runtime.provider.preset,
        hasGlobalConfig: runtime.hasGlobalConfig,
        offlineMode: runtime.offlineMode,
        memoryRoot: paths.memoryRoot,
        dbFile: paths.dbFile,
        indexMeta: db.getAllMeta(),
        embeddingLock: checkEmbeddingLock(
          db,
          runtime.config.embedding.modelId,
          runtime.config.embedding.dimensions
        ),
        rerankUrlCheck,
        circuitBreakers: cb.getAllStates(),
        counts: db.getCounts(),
        warnings: [
          ...runtime.warnings,
          ...(rerankUrlCheck.warning ? [rerankUrlCheck.warning] : []),
        ],
      });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "reindex") {
    const dryRun = hasFlag(args, "--dry-run");
    const force = hasFlag(args, "--force");
    if (!dryRun && !force) {
      process.stderr.write(
        "Usage: rivetmem reindex --workspace <dir> (--dry-run | --force)\n"
      );
      process.exitCode = 1;
      return;
    }

    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const db = new MemoryDatabase(paths.dbFile);
    try {
      syncEntriesIncremental(paths, db);
      if (dryRun) {
        const plan = planReindex(
          db,
          runtime.config.embedding.modelId,
          runtime.config.embedding.dimensions
        );
        printJson({
          command: "reindex",
          ok: true,
          plan,
        });
        return;
      }

      if (runtime.offlineMode) {
        throw new Error(
          `Cannot run reindex --force in offline mode (set ${runtime.config.provider.apiKeyEnv} or run "rivetmem setup").`
        );
      }

      const provider = new DashScopeEmbeddingClient({
        baseUrl: runtime.provider.baseUrl,
        apiKey: runtime.provider.apiKey,
        modelId: runtime.config.embedding.modelId,
        dimensions: runtime.config.embedding.dimensions,
        batchSize: runtime.config.embedding.batchSize,
        timeoutMs: runtime.config.embedding.timeoutMs,
      });
      const result = await executeReindexForce(db, provider);
      printJson({
        command: "reindex",
        ok: true,
        result,
      });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "search") {
    const query = args[1] ?? "";
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const db = new MemoryDatabase(paths.dbFile);
    try {
      syncEntriesIncremental(paths, db);
      const includeSuperseded = hasFlag(args, "--include-superseded");
      const hits = searchFts(db, {
        query,
        includeSuperseded,
        topK: 10,
      });
      printJson({
        command: "search",
        query,
        mode: "fts_only",
        hitCount: hits.length,
        hits: hits.map((h) => ({
          id: h.entry.id,
          type: h.entry.type,
          status: h.entry.status,
          organized: h.entry.organized,
          title: h.entry.title,
          score: h.score,
          matchMode: h.matchMode,
          filePath: h.entry.filePath,
        })),
      });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "organize") {
    const rawLimit = getFlagValue(args, "--limit");
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 10;
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    if (runtime.offlineMode) {
      throw new Error(
        `Cannot run organize in offline mode (set ${runtime.config.provider.apiKeyEnv} or run "rivetmem setup").`
      );
    }
    const db = new MemoryDatabase(paths.dbFile);
    try {
      syncEntriesIncremental(paths, db);
      const usageLedger = new UsageLedger(paths.logsDir, runtime.config);
      const circuitBreaker = new CircuitBreakerManager(db, {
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
        circuitBreaker,
        usageLedger,
      });
      const embeddingProvider = runtime.config.embedding.enabled
        ? new GuardedEmbeddingProvider({
            inner: new DashScopeEmbeddingClient({
              baseUrl: runtime.provider.baseUrl,
              apiKey: runtime.provider.apiKey,
              modelId: runtime.config.embedding.modelId,
              dimensions: runtime.config.embedding.dimensions,
              batchSize: runtime.config.embedding.batchSize,
              timeoutMs: runtime.config.embedding.timeoutMs,
            }),
            circuitBreaker,
            usageLedger,
          })
        : null;
      const result = await organizePendingStopCandidates({
        paths,
        db,
        config: runtime.config,
        chatProvider,
        embeddingProvider,
        usageLedger,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
      });
      printJson({ command: "organize", ok: true, result });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "reconcile") {
    const dryRun = hasFlag(args, "--dry-run");
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    if (runtime.offlineMode) {
      throw new Error(
        `Cannot run reconcile in offline mode (set ${runtime.config.provider.apiKeyEnv} or run "rivetmem setup").`
      );
    }
    const db = new MemoryDatabase(paths.dbFile);
    try {
      syncEntriesIncremental(paths, db);
      const usageLedger = new UsageLedger(paths.logsDir, runtime.config);
      const circuitBreaker = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });
      const chatProvider = new GuardedChatProvider({
        inner: new DashScopeChatClient({
          baseUrl: runtime.provider.baseUrl,
          apiKey: runtime.provider.apiKey,
          defaultTimeoutMs: runtime.config.reconciler.timeoutMs,
          sendEnableThinking: runtime.provider.sendEnableThinking,
        }),
        circuitBreaker,
        usageLedger,
      });
      const result = await runReconcile({
        paths,
        db,
        config: runtime.config,
        chatProvider,
        usageLedger,
        dryRun,
      });
      printJson({ command: "reconcile", ok: true, result });
    } finally {
      db.close();
    }
    return;
  }

  if (command === "usage") {
    const runtime = loadConfig({ workspacePath: workspaceArg || undefined });
    const paths = resolveMemoryPaths(workspaceArg, {
      dirName: runtime.config.storage.dirName,
      rootPath: runtime.config.storage.rootPath,
    });
    const ledger = new UsageLedger(paths.logsDir, runtime.config);
    printJson({
      command: "usage",
      ok: true,
      day: ledger.getSummary({ scope: "day" }),
      month: ledger.getSummary({ scope: "month" }),
    });
    return;
  }

  printHelp();
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code)
      : "CLI_ERROR";
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(JSON.stringify({ ok: false, code, message }) + "\n");
  process.exitCode = 1;
});
