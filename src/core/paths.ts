import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENTRY_TYPES = [
  "decision",
  "gotcha",
  "progress",
  "convention",
] as const;

export type EntryType = (typeof ENTRY_TYPES)[number];

export const ENTRY_TYPE_DIRS: Record<EntryType, string> = {
  decision: "decisions",
  gotcha: "gotchas",
  progress: "progress",
  convention: "conventions",
};

export const PINNED_FILENAMES = [
  "spec.md",
  "redlines.md",
  "active-checkpoint.md",
] as const;

export type PinnedFilename = (typeof PINNED_FILENAMES)[number];

export type WorkspaceErrorCode =
  | "WORKSPACE_REQUIRED"
  | "UNSAFE_WORKSPACE_ROOT"
  | "PATH_TRAVERSAL_BLOCKED";

export class WorkspaceError extends Error {
  public readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export interface MemoryPaths {
  workspaceRoot: string;
  memoryRoot: string;
  pinnedDir: string;
  entriesDir: string;
  entryTypeDirs: Record<EntryType, string>;
  rawInboxDir: string;
  rawInboxFile: string;
  indexDir: string;
  dbFile: string;
  logsDir: string;
  configFile: string;
  specFile: string;
  redlinesFile: string;
  checkpointFile: string;
}

export interface ResolveMemoryPathsOptions {
  dirName?: string;
  rootPath?: string;
  env?: NodeJS.ProcessEnv;
  installDir?: string;
}

function defaultInstallDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..");
  if (existsSync(path.join(candidate, "package.json"))) {
    return candidate;
  }
  return path.resolve(here, "..", "..", "..");
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  const stripped = resolved.replace(/[\\/]+$/, "") || resolved;
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isSamePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isFilesystemRoot(p: string): boolean {
  const resolved = path.resolve(p);
  const parsed = path.parse(resolved);
  return isSamePath(resolved, parsed.root);
}

export function assertWithinBoundary(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);

  const cmpBase =
    process.platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
  const cmpTarget =
    process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;

  const rel = path.relative(cmpBase, cmpTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new WorkspaceError(
      "PATH_TRAVERSAL_BLOCKED",
      `Path "${resolvedTarget}" escapes allowed boundary "${resolvedBase}".`
    );
  }
  return resolvedTarget;
}

export function assertSafeRoot(
  candidatePath: string,
  label: string,
  installDir: string
): string {
  const resolved = path.resolve(candidatePath);
  if (isFilesystemRoot(resolved)) {
    throw new WorkspaceError(
      "UNSAFE_WORKSPACE_ROOT",
      `${label} cannot be a filesystem root: "${resolved}".`
    );
  }
  if (isSamePath(resolved, os.homedir())) {
    throw new WorkspaceError(
      "UNSAFE_WORKSPACE_ROOT",
      `${label} cannot be the user home directory: "${resolved}".`
    );
  }
  if (isSamePath(resolved, installDir)) {
    throw new WorkspaceError(
      "UNSAFE_WORKSPACE_ROOT",
      `${label} cannot be the rivetmem-mcp install directory: "${resolved}".`
    );
  }
  return resolved;
}

export function resolveMemoryPaths(
  workspacePath: string,
  options: ResolveMemoryPathsOptions = {}
): MemoryPaths {
  const trimmed = workspacePath.trim();
  if (trimmed.length === 0) {
    throw new WorkspaceError(
      "WORKSPACE_REQUIRED",
      "A valid workspace path is required (refusing to fall back to cwd, home, or install directory)."
    );
  }

  const installDir = options.installDir ?? defaultInstallDir();
  const env = options.env ?? process.env;
  const dirName = (options.dirName ?? ".memory").trim();
  if (
    dirName.length === 0 ||
    dirName.includes("..") ||
    dirName.includes("/") ||
    dirName.includes("\\")
  ) {
    throw new WorkspaceError(
      "PATH_TRAVERSAL_BLOCKED",
      `Invalid memory dirName: "${dirName}".`
    );
  }

  const workspaceRoot = assertSafeRoot(trimmed, "workspace", installDir);

  const rootOverride = (
    options.rootPath ??
    env.MEMORY_ROOT ??
    ""
  ).trim();

  const memoryRoot =
    rootOverride.length > 0
      ? assertSafeRoot(rootOverride, "MEMORY_ROOT", installDir)
      : assertWithinBoundary(workspaceRoot, path.join(workspaceRoot, dirName));

  const pinnedDir = assertWithinBoundary(memoryRoot, path.join(memoryRoot, "pinned"));
  const entriesDir = assertWithinBoundary(memoryRoot, path.join(memoryRoot, "entries"));
  const rawInboxDir = assertWithinBoundary(memoryRoot, path.join(memoryRoot, "raw-inbox"));
  const indexDir = assertWithinBoundary(memoryRoot, path.join(memoryRoot, "index"));
  const logsDir = assertWithinBoundary(memoryRoot, path.join(memoryRoot, "logs"));

  const entryTypeDirs: Record<EntryType, string> = {
    decision: assertWithinBoundary(entriesDir, path.join(entriesDir, ENTRY_TYPE_DIRS.decision)),
    gotcha: assertWithinBoundary(entriesDir, path.join(entriesDir, ENTRY_TYPE_DIRS.gotcha)),
    progress: assertWithinBoundary(entriesDir, path.join(entriesDir, ENTRY_TYPE_DIRS.progress)),
    convention: assertWithinBoundary(entriesDir, path.join(entriesDir, ENTRY_TYPE_DIRS.convention)),
  };

  return {
    workspaceRoot,
    memoryRoot,
    pinnedDir,
    entriesDir,
    entryTypeDirs,
    rawInboxDir,
    rawInboxFile: path.join(rawInboxDir, "events.jsonl"),
    indexDir,
    dbFile: path.join(indexDir, "memory.sqlite"),
    logsDir,
    configFile: path.join(memoryRoot, "config.json"),
    specFile: path.join(pinnedDir, "spec.md"),
    redlinesFile: path.join(pinnedDir, "redlines.md"),
    checkpointFile: path.join(pinnedDir, "active-checkpoint.md"),
  };
}

export function toPosixRelative(memoryRoot: string, absoluteFilePath: string): string {
  const safeAbs = assertWithinBoundary(memoryRoot, absoluteFilePath);
  const rel = path.relative(path.resolve(memoryRoot), safeAbs);
  return rel.split(path.sep).join("/");
}

const STARTER_SPEC = `# 项目硬约束规范（Pinned Spec）

> **警告**：本文件由人工/显式指令维护，后台记忆整理器严禁修改或摘要本文件。

## 1. 底层设计目标
- <填写本项目唯一核心目标>

## 2. 核心接口与数据契约
- <列出不可随意破坏的对外 API、Schema 版本、错误码、文件路径>

## 3. 非目标与边界条件
- <列出明确不做的事项与关键边界条件>
`;

const STARTER_REDLINES = `# 不可逾越红线（Pinned Redlines）

## 禁止修改的文件 / 目录
- <列出禁止修改的文件或目录>

## TAIL_REMINDERS（3~5 条精简红线，交接提示词末尾原样复述）
1. 硬约束文件（spec.md / redlines.md）永不交由自动摘要或整理任务覆盖。
2. 禁止硬编码或提交任何 API Key / Token / 私钥到代码、记忆或 Git 仓库。
3. 未经用户明确批准，不得修改锁定范围外的文件或触发付费批处理。
4. 未读到源记录或源码的细节严禁编造。
`;

const STARTER_CHECKPOINT = `---
updated_at: 1970-01-01T00:00:00.000Z
phase: initialized
session_id: init
---

# 当前任务交接检查点（Active Checkpoint）

## 已完成（附可核验证据）
- [x] 初始化 .memory 双轨记忆目录结构

## 进行中
- [ ] 填写 pinned/spec.md 与 pinned/redlines.md

## 下一步明确动作（新窗口直接从此开始）
1. 读取 \`.memory/pinned/spec.md\` 与 \`.memory/pinned/redlines.md\`
2. 开始第一个里程碑任务

## 关键边界条件与未决问题
- 暂无

## 末尾红线复述（原样拷贝自 redlines.md#TAIL_REMINDERS）
1. 硬约束文件（spec.md / redlines.md）永不交由自动摘要或整理任务覆盖。
2. 禁止硬编码或提交任何 API Key / Token / 私钥到代码、记忆或 Git 仓库。
3. 未经用户明确批准，不得修改锁定范围外的文件或触发付费批处理。
4. 未读到源记录或源码的细节严禁编造。
`;

export interface InitWorkspaceResult {
  paths: MemoryPaths;
  createdDirs: string[];
  createdFiles: string[];
}

export function initMemoryWorkspace(
  workspacePath: string,
  options: ResolveMemoryPathsOptions = {}
): InitWorkspaceResult {
  const paths = resolveMemoryPaths(workspacePath, options);
  const dirsToCreate = [
    paths.memoryRoot,
    paths.pinnedDir,
    paths.entriesDir,
    paths.entryTypeDirs.decision,
    paths.entryTypeDirs.gotcha,
    paths.entryTypeDirs.progress,
    paths.entryTypeDirs.convention,
    paths.rawInboxDir,
    paths.indexDir,
    paths.logsDir,
  ];

  const createdDirs: string[] = [];
  for (const dir of dirsToCreate) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      createdDirs.push(dir);
    }
  }

  const starterFiles: Array<[string, string]> = [
    [paths.specFile, STARTER_SPEC],
    [paths.redlinesFile, STARTER_REDLINES],
    [paths.checkpointFile, STARTER_CHECKPOINT],
  ];

  const createdFiles: string[] = [];
  for (const [filePath, content] of starterFiles) {
    if (!existsSync(filePath)) {
      writeFileSync(filePath, content, "utf8");
      createdFiles.push(filePath);
    }
  }

  return { paths, createdDirs, createdFiles };
}
