import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_NODE_VERSION = "24.19.0";

export interface AntigravityInstallOptions {
  env?: NodeJS.ProcessEnv;
  packageRoot?: string;
  nodePath?: string;
  nodeVersion?: string;
  now?: () => Date;
}

export interface AntigravityInstallResult {
  ide: "antigravity";
  configDir: string;
  pluginDir: string;
  globalMcpConfigPath: string;
  nodePath: string;
  runtimeEntry: string;
  mcpConfigUpdated: boolean;
  backupPath: string | null;
  verifyCommands: string[];
}

interface PreparedGlobalMcpConfig {
  configPath: string;
  existed: boolean;
  originalRaw: string | null;
  nextContent: string;
  changed: boolean;
  backupPath: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNodeVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSupportedNodeVersion(
  version: string = process.versions.node
): boolean {
  const current = parseNodeVersion(version);
  const minimum = parseNodeVersion(MIN_NODE_VERSION);
  if (!current || !minimum) return false;
  for (let i = 0; i < 3; i += 1) {
    if (current[i]! > minimum[i]!) return true;
    if (current[i]! < minimum[i]!) return false;
  }
  return true;
}

function formatLocalStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function writeTextAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  writeFileSync(tmpPath, content, "utf8");
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function nextBackupPath(configPath: string, now: () => Date): string {
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const stamp = formatLocalStamp(now());
  let candidate = path.join(dir, `${base}.bak.${stamp}`);
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${base}.bak.${stamp}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

export function findRivetmemPackageRoot(
  startDir = path.dirname(fileURLToPath(import.meta.url))
): string {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (isPlainObject(parsed) && parsed.name === "rivetmem-mcp") {
          return dir;
        }
      } catch {
        // Keep walking up if this package.json is unreadable.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "Could not locate the rivetmem-mcp package root (package.json with name rivetmem-mcp)."
  );
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  const fromEnv =
    (env.USERPROFILE ?? "").trim() || (env.HOME ?? "").trim();
  return fromEnv.length > 0 ? path.resolve(fromEnv) : os.homedir();
}

export function getAntigravityConfigDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  return path.join(resolveHomeDir(env), ".gemini", "config");
}

function prepareGlobalMcpConfig(
  configPath: string,
  serverEntry: Record<string, unknown>,
  now: () => Date
): PreparedGlobalMcpConfig {
  const existed = existsSync(configPath);
  const originalRaw = existed ? readFileSync(configPath, "utf8") : null;
  const parseSource = originalRaw ? originalRaw.replace(/^\uFEFF/, "") : null;
  let merged: Record<string, unknown> = {};

  if (existed && parseSource !== null && parseSource.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(parseSource);
    } catch (err) {
      throw new Error(
        `Existing MCP config is not valid JSON (${configPath}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `Existing MCP config must be a JSON object: ${configPath}`
      );
    }
    merged = structuredClone(parsed);
  }

  if (merged.mcpServers === undefined) {
    merged.mcpServers = {};
  }
  if (!isPlainObject(merged.mcpServers)) {
    throw new Error(
      `Existing MCP config field "mcpServers" must be a JSON object: ${configPath}`
    );
  }
  merged.mcpServers.rivetmem = serverEntry;

  const nextContent = `${JSON.stringify(merged, null, 2)}\n`;
  const changed = !existed || originalRaw !== nextContent;
  const backupPath =
    changed && existed ? nextBackupPath(configPath, now) : null;
  return {
    configPath,
    existed,
    originalRaw,
    nextContent,
    changed,
    backupPath,
  };
}

function applyGlobalMcpConfig(
  prepared: PreparedGlobalMcpConfig
): { updated: boolean; backupPath: string | null } {
  if (!prepared.changed) {
    return { updated: false, backupPath: null };
  }

  let backupCreated = false;
  try {
    if (
      prepared.existed &&
      prepared.originalRaw !== null &&
      prepared.backupPath
    ) {
      copyFileSync(prepared.configPath, prepared.backupPath);
      backupCreated = true;
    }
    writeTextAtomic(prepared.configPath, prepared.nextContent);
  } catch (err) {
    if (backupCreated && prepared.backupPath) {
      try {
        rmSync(prepared.backupPath, { force: true });
      } catch {
        // ignore backup cleanup failure
      }
    }
    throw err;
  }
  return { updated: true, backupPath: prepared.backupPath };
}

function rewriteInstalledHooks(hooksPath: string, nodePath: string): void {
  const parsed: unknown = JSON.parse(readFileSync(hooksPath, "utf8"));
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid hooks config (expected JSON object): ${hooksPath}`);
  }
  for (const group of Object.values(parsed)) {
    if (!isPlainObject(group)) continue;
    for (const handlers of Object.values(group)) {
      if (!Array.isArray(handlers)) continue;
      for (const handler of handlers) {
        if (!isPlainObject(handler) || typeof handler.command !== "string") {
          continue;
        }
        const match = /^node\s+(.+)$/.exec(handler.command);
        if (match) {
          handler.command = `"${nodePath}" ${match[1]}`;
        }
      }
    }
  }
  writeTextAtomic(hooksPath, `${JSON.stringify(parsed, null, 2)}\n`);
}

function buildStagedPlugin(
  sourcePluginDir: string,
  stagingDir: string,
  runtimeInfo: { packageRoot: string; entry: string; cli: string },
  pluginMcpEntry: { command: string; args: string[] },
  nodePath: string
): void {
  rmSync(stagingDir, { recursive: true, force: true });
  cpSync(sourcePluginDir, stagingDir, { recursive: true, force: true });
  writeTextAtomic(
    path.join(stagingDir, "runtime.json"),
    `${JSON.stringify(runtimeInfo, null, 2)}\n`
  );
  writeTextAtomic(
    path.join(stagingDir, "mcp_config.json"),
    `${JSON.stringify({ mcpServers: { rivetmem: pluginMcpEntry } }, null, 2)}\n`
  );
  rewriteInstalledHooks(path.join(stagingDir, "hooks.json"), nodePath);
}

function swapPluginDir(
  pluginsDir: string,
  pluginDir: string,
  stagingDir: string
): { previousDir: string | null } {
  const stamp = `${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const previousDir = path.join(pluginsDir, `.rivetmem.previous-${stamp}`);
  let movedOld = false;
  if (existsSync(pluginDir)) {
    renameSync(pluginDir, previousDir);
    movedOld = true;
  }
  try {
    renameSync(stagingDir, pluginDir);
  } catch (err) {
    if (movedOld && existsSync(previousDir) && !existsSync(pluginDir)) {
      try {
        renameSync(previousDir, pluginDir);
      } catch {
        // Preserve the original error even if rollback also fails.
      }
    }
    throw err;
  }
  return { previousDir: movedOld ? previousDir : null };
}

function rollbackPluginSwap(
  pluginDir: string,
  previousDir: string | null
): void {
  try {
    rmSync(pluginDir, { recursive: true, force: true });
  } catch {
    // Best-effort rollback; keep the original install error.
  }
  if (previousDir && existsSync(previousDir)) {
    try {
      renameSync(previousDir, pluginDir);
    } catch {
      // Best-effort rollback; keep the original install error.
    }
  }
}

export function installAntigravityPlugin(
  options: AntigravityInstallOptions = {}
): AntigravityInstallResult {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  if (!isSupportedNodeVersion(nodeVersion)) {
    throw new Error(
      `Node.js >= ${MIN_NODE_VERSION} is required by rivetmem-mcp; current Node is ${nodeVersion}. Upgrade Node.js and re-run "rivetmem install --ide antigravity".`
    );
  }

  const packageRoot = options.packageRoot ?? findRivetmemPackageRoot();
  const sourcePluginDir = path.join(packageRoot, "antigravity-plugin");
  if (!existsSync(sourcePluginDir) || !statSync(sourcePluginDir).isDirectory()) {
    throw new Error(
      `Antigravity plugin source directory is missing: ${sourcePluginDir}`
    );
  }
  for (const required of [
    ".antigravity-plugin/plugin.json",
    "mcp_config.json",
    "hooks.json",
    "assets/logo.svg",
    "rules/AGENTS.md",
    "skills/rivetmem-recall/SKILL.md",
    "bin/rivetmem-mcp.mjs",
    "bin/rivetmem-hook.mjs",
  ]) {
    const requiredPath = path.join(sourcePluginDir, required);
    if (!existsSync(requiredPath)) {
      throw new Error(
        `Antigravity plugin source is incomplete; missing ${requiredPath}`
      );
    }
  }

  const entryPath = path.join(packageRoot, "dist", "src", "index.js");
  const cliPath = path.join(packageRoot, "dist", "src", "cli.js");
  for (const runtimePath of [entryPath, cliPath]) {
    if (!existsSync(runtimePath)) {
      throw new Error(
        `Built rivetmem runtime is missing: ${runtimePath}. Run "npm run build" first.`
      );
    }
  }

  const nodePath = options.nodePath ?? process.execPath;
  if (!path.isAbsolute(nodePath)) {
    throw new Error(`Node executable must be an absolute path: ${nodePath}`);
  }

  const configDir = getAntigravityConfigDir(env);
  const pluginsDir = path.join(configDir, "plugins");
  const pluginDir = path.join(pluginsDir, "rivetmem");
  const globalMcpConfigPath = path.join(configDir, "mcp_config.json");

  // Validate and compute the merged global MCP config before touching the
  // filesystem. A malformed config must fail without replacing plugin files.
  const globalServerEntry = {
    command: nodePath,
    args: [
      "--no-warnings",
      path.join(pluginDir, "bin", "rivetmem-mcp.mjs"),
    ],
  };
  const preparedGlobalMcp = prepareGlobalMcpConfig(
    globalMcpConfigPath,
    globalServerEntry,
    now
  );

  mkdirSync(configDir, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });

  const stagingDir = path.join(
    pluginsDir,
    `.rivetmem.staging-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`
  );
  const runtimeInfo = {
    packageRoot,
    entry: entryPath,
    cli: cliPath,
  };
  const pluginMcpEntry = {
    command: nodePath,
    args: ["--no-warnings", "${PLUGIN_ROOT}/bin/rivetmem-mcp.mjs"],
  };

  let previousDir: string | null = null;
  let swapped = false;
  try {
    buildStagedPlugin(
      sourcePluginDir,
      stagingDir,
      runtimeInfo,
      pluginMcpEntry,
      nodePath
    );
    const swapResult = swapPluginDir(pluginsDir, pluginDir, stagingDir);
    previousDir = swapResult.previousDir;
    swapped = true;
    const mergeResult = applyGlobalMcpConfig(preparedGlobalMcp);
    if (previousDir) {
      try {
        rmSync(previousDir, { recursive: true, force: true });
      } catch {
        // A leftover hidden backup is harmless and must not fail the install.
      }
    }

    return {
      ide: "antigravity",
      configDir,
      pluginDir,
      globalMcpConfigPath,
      nodePath,
      runtimeEntry: entryPath,
      mcpConfigUpdated: mergeResult.updated,
      backupPath: mergeResult.backupPath,
      verifyCommands: [
        "agy plugin list",
        `agy plugin validate --strict "${pluginDir}"`,
        `"${nodePath}" "${path.join(
          pluginDir,
          "bin",
          "rivetmem-hook.mjs"
        )}" session-start`,
      ],
    };
  } catch (err) {
    if (swapped) {
      rollbackPluginSwap(pluginDir, previousDir);
    } else {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }
}
