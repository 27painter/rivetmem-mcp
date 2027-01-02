import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { loadConfig, type ResolvedRuntimeConfig } from "../config/index.js";
import { CircuitBreakerManager } from "../core/circuit-breaker.js";
import { MemoryDatabase } from "../core/db.js";
import { syncEntriesIncremental } from "../core/fts.js";
import { hybridSearch } from "../core/hybrid.js";
import { resolveMemoryPaths, type MemoryPaths } from "../core/paths.js";
import { extractSearchTokens } from "../core/tokenizer.js";
import { checkEmbeddingLock } from "../core/vectors.js";
import {
  buildPinnedInjectBlock,
  buildRecallInjectBlock,
  type RecallInjectBlock,
} from "./inject.js";

const TRANSCRIPT_TAIL_BYTES = 131072;
const MAX_RECALL_HASHES = 50;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "bug",
  "but",
  "by",
  "can",
  "check",
  "code",
  "could",
  "did",
  "do",
  "does",
  "file",
  "files",
  "fix",
  "for",
  "from",
  "has",
  "have",
  "help",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "issue",
  "it",
  "its",
  "look",
  "make",
  "me",
  "my",
  "need",
  "not",
  "of",
  "on",
  "or",
  "our",
  "please",
  "should",
  "test",
  "that",
  "the",
  "then",
  "this",
  "to",
  "unit",
  "update",
  "use",
  "using",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
  "一个",
  "一些",
  "一下",
  "不是",
  "为了",
  "什么",
  "以及",
  "但是",
  "使用",
  "代码",
  "其中",
  "可以",
  "什么",
  "然后",
  "现在",
  "这个",
  "那个",
  "这些",
  "那些",
  "我们",
  "你们",
  "他们",
  "是否",
  "如果",
  "因为",
  "所以",
  "需要",
  "应该",
  "已经",
  "还是",
  "就是",
  "没有",
  "请帮",
  "帮我",
  "看看",
  "检查",
  "如何",
  "怎么",
  "问题",
  "通过",
  "进行",
  "处理",
  "实现",
  "文件",
]);

export interface HookRunOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

interface HookState {
  version: 1;
  lastPinnedHash?: string | null;
  recallHashes?: string[];
  compactionSignalSignature?: string | null;
  compactionFingerprint?: string | null;
  lastCompactionCount?: number;
  lastInvocationNum?: number;
  lastInitialNumSteps?: number;
}

interface HookContext {
  runtime: ResolvedRuntimeConfig;
  paths: MemoryPaths;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readStdinText(env: NodeJS.ProcessEnv): string {
  try {
    if (process.stdin.isTTY) return "";
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function parseAntigravityHookPayload(
  raw: string
): Record<string, unknown> | null {
  try {
    const cleaned = raw.replace(/^\uFEFF/, "").trim();
    if (!cleaned) return null;
    const parsed: unknown = JSON.parse(cleaned);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function normalizeForCompare(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveHookWorkspace(
  payload: Record<string, unknown>
): string | null {
  const candidates: string[] = [];
  const rawWorkspaces = payload.workspacePaths;
  if (Array.isArray(rawWorkspaces)) {
    for (const raw of rawWorkspaces) {
      if (
        typeof raw === "string" &&
        raw.trim().length > 0 &&
        path.isAbsolute(raw) &&
        isDirectory(raw)
      ) {
        candidates.push(path.resolve(raw));
      }
    }
  }

  let cwd: string | null = null;
  if (typeof payload.cwd === "string" && payload.cwd.trim().length > 0) {
    if (path.isAbsolute(payload.cwd) && isDirectory(payload.cwd)) {
      cwd = path.resolve(payload.cwd);
    }
  }
  if (candidates.length === 0 && cwd) candidates.push(cwd);
  if (candidates.length === 0) return null;

  if (cwd) {
    const matching = candidates.filter((candidate) => isWithin(candidate, cwd));
    if (matching.length > 0) {
      matching.sort((a, b) => b.length - a.length);
      return matching[0]!;
    }
  }
  return candidates[0]!;
}

function extractSessionId(payload: Record<string, unknown>): string | null {
  for (const key of ["conversationId", "rootConversationId"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function contentToText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string" && part.trim().length > 0) {
        parts.push(part.trim());
      } else if (isPlainObject(part)) {
        const text =
          typeof part.text === "string"
            ? part.text
            : typeof part.content === "string"
              ? part.content
              : "";
        if (text.trim().length > 0) parts.push(text.trim());
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

function extractFromMessages(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (!isPlainObject(item)) continue;
    const role = item.role ?? item.author ?? item.sender;
    if (
      role !== undefined &&
      role !== "user" &&
      role !== "human"
    ) {
      continue;
    }
    const text = contentToText(item.content ?? item.text ?? item.message);
    if (text.length > 0) return text;
  }
  return "";
}

export function extractHookUserInput(
  payload: Record<string, unknown>
): string {
  for (const key of [
    "lastUserInput",
    "userInput",
    "userPrompt",
    "prompt",
    "message",
    "input",
    "text",
  ]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  for (const key of ["lastUserMessage", "userMessage"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (isPlainObject(value) && typeof value.content === "string") {
      return value.content.trim();
    }
  }
  const topLevel = extractFromMessages(payload.messages);
  if (topLevel.length > 0) return topLevel;

  const users = payload.users;
  if (isPlainObject(users)) {
    for (const key of ["lastUserInput", "userInput", "prompt", "message", "text"]) {
      const value = users[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    const fromNested = extractFromMessages(users.messages);
    if (fromNested.length > 0) return fromNested;
    for (const key of ["messages", "content", "message"]) {
      const text = contentToText(users[key]);
      if (text.length > 0) return text;
    }
  } else if (Array.isArray(users)) {
    for (let i = users.length - 1; i >= 0; i -= 1) {
      const user = users[i];
      if (!isPlainObject(user)) continue;
      const fromMessages = extractFromMessages(user.messages);
      if (fromMessages.length > 0) return fromMessages;
      for (const key of ["lastUserInput", "prompt", "text", "content", "message"]) {
        const text = contentToText(user[key]);
        if (text.length > 0) return text;
      }
    }
  }
  return "";
}

export function extractKeywordQuery(userInput: string): string {
  const cleaned = userInput
    .replace(/```[\s\S]*?```/g, " ")
    .slice(0, 2000);
  const { tokens } = extractSearchTokens(cleaned);
  const picked: string[] = [];
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    picked.push(token);
    if (picked.length >= 12) break;
  }
  return picked.join(" ");
}

function resolveHookContext(
  workspace: string,
  env: NodeJS.ProcessEnv
): HookContext | null {
  const runtime = loadConfig({ workspacePath: workspace, env });
  const paths = resolveMemoryPaths(workspace, {
    dirName: runtime.config.storage.dirName,
    rootPath: runtime.config.storage.rootPath,
    env,
  });
  if (!existsSync(paths.memoryRoot)) return null;
  return { runtime, paths };
}

function computeDegraded(
  paths: MemoryPaths,
  runtime: ResolvedRuntimeConfig
): boolean {
  let degraded = runtime.offlineMode;
  if (!degraded && existsSync(paths.dbFile)) {
    let db: MemoryDatabase | null = null;
    try {
      db = new MemoryDatabase(paths.dbFile);
      const lock = checkEmbeddingLock(
        db,
        runtime.config.embedding.modelId,
        runtime.config.embedding.dimensions
      );
      const cb = new CircuitBreakerManager(db, {
        failureThreshold: runtime.config.circuitBreaker.failureThreshold,
        cooldownMs: runtime.config.circuitBreaker.cooldownMs,
      });
      if (
        lock.status === "mismatch" ||
        cb.getState("embedding").state === "OPEN"
      ) {
        degraded = true;
      }
    } catch {
      degraded = true;
    } finally {
      db?.close();
    }
  }
  return degraded;
}

function hookStatePath(paths: MemoryPaths, sessionId: string): string {
  return path.join(paths.indexDir, "hooks", `${sha256(sessionId)}.json`);
}

function readHookState(
  paths: MemoryPaths,
  sessionId: string
): HookState | null {
  try {
    const statePath = hookStatePath(paths, sessionId);
    if (!existsSync(statePath)) return null;
    const raw: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (!isPlainObject(raw)) return null;
    const state: HookState = { version: 1 };
    if (typeof raw.lastPinnedHash === "string") {
      state.lastPinnedHash = raw.lastPinnedHash;
    }
    if (Array.isArray(raw.recallHashes)) {
      state.recallHashes = raw.recallHashes.filter(
        (item): item is string => typeof item === "string"
      );
    }
    if (
      typeof raw.compactionSignalSignature === "string" ||
      raw.compactionSignalSignature === null
    ) {
      state.compactionSignalSignature = raw.compactionSignalSignature;
    }
    if (typeof raw.compactionFingerprint === "string") {
      state.compactionFingerprint = raw.compactionFingerprint;
    }
    if (typeof raw.lastCompactionCount === "number") {
      state.lastCompactionCount = raw.lastCompactionCount;
    }
    if (typeof raw.lastInvocationNum === "number") {
      state.lastInvocationNum = raw.lastInvocationNum;
    }
    if (typeof raw.lastInitialNumSteps === "number") {
      state.lastInitialNumSteps = raw.lastInitialNumSteps;
    }
    return state;
  } catch {
    return null;
  }
}

function persistHookState(
  paths: MemoryPaths,
  sessionId: string,
  state: HookState
): void {
  try {
    const statePath = hookStatePath(paths, sessionId);
    const dir = path.dirname(statePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(statePath)}.${process.pid}.${Date.now()}.tmp`
    );
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    try {
      renameSync(tmpPath, statePath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  } catch {
    // State is an optimization; never block an injection because it failed.
  }
}

/**
 * Detect Antigravity context compaction from the persistent transcript.
 * Empirically, compaction appends a row with type=CHECKPOINT and content
 * beginning "# Resuming from a compaction"; the row fingerprint changes once
 * per compaction. Only the tail is read to keep hook latency low.
 */
export function transcriptCompactionFingerprint(
  transcriptPath: unknown
): string | null {
  if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
    return null;
  }
  let resolved = transcriptPath;
  try {
    if (!path.isAbsolute(resolved)) return null;
    if (!existsSync(resolved)) return null;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size <= 0) return null;
    const length = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
    const fd = openSync(resolved, "r");
    let text = "";
    try {
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, stat.size - length);
      text = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
    let fingerprint: string | null = null;
    for (const line of text.split(/\r?\n/)) {
      if (
        !line.includes("CHECKPOINT") ||
        !line.includes("Resuming from a compaction")
      ) {
        continue;
      }
      try {
        const row: unknown = JSON.parse(line);
        if (
          isPlainObject(row) &&
          row.type === "CHECKPOINT" &&
          typeof row.content === "string" &&
          row.content.includes("Resuming from a compaction")
        ) {
          fingerprint = `${String(row.step_index ?? "")}:${String(
            row.created_at ?? ""
          )}:${sha256(line).slice(0, 16)}`;
        }
      } catch {
        // A partial first line from tail-seeking is expected; skip it.
      }
    }
    return fingerprint;
  } catch {
    return null;
  }
}

function compactionSignalKind(value: unknown): string | null {
  if (value === true) return "true";
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (
      normalized.length > 0 &&
      !["false", "0", "no", "none", "null"].includes(normalized)
    ) {
      return "string";
    }
    return null;
  }
  if (isPlainObject(value) && Object.keys(value).length > 0) return "object";
  if (Array.isArray(value) && value.length > 0) return "array";
  return null;
}

/**
 * Boolean/string/object compaction flags are "active state" signals, not
 * per-invocation events. Their signature only records which keys are active
 * (and their value kind), so a persistent `compacted: true` is consumed once.
 */
function activeCompactionSignalSignature(
  payload: Record<string, unknown>
): string | null {
  const active: string[] = [];
  for (const key of [
    "compacted",
    "isCompacted",
    "contextCompacted",
    "compactionTriggered",
    "contextCompaction",
  ]) {
    const kind = compactionSignalKind(payload[key]);
    if (kind) active.push(`${key}:${kind}`);
  }
  return active.length > 0 ? active.sort().join("|") : null;
}

function detectCompaction(
  payload: Record<string, unknown>,
  state: HookState | null,
  transcriptFingerprint: string | null
): boolean {
  const signal = activeCompactionSignalSignature(payload);
  if (
    signal &&
    signal !== (state?.compactionSignalSignature ?? null)
  ) {
    return true;
  }
  if (
    typeof payload.compactionCount === "number" &&
    Number.isFinite(payload.compactionCount) &&
    payload.compactionCount > (state?.lastCompactionCount ?? 0)
  ) {
    return true;
  }
  if (
    transcriptFingerprint &&
    transcriptFingerprint !== (state?.compactionFingerprint ?? null)
  ) {
    return true;
  }
  if (
    typeof payload.invocationNum === "number" &&
    payload.invocationNum > 0 &&
    typeof payload.initialNumSteps === "number" &&
    typeof state?.lastInitialNumSteps === "number" &&
    payload.initialNumSteps < state.lastInitialNumSteps
  ) {
    return true;
  }
  return false;
}

function nextTrackingState(
  previous: HookState | null,
  payload: Record<string, unknown>,
  transcriptFingerprint: string | null
): HookState {
  const next: HookState = {
    version: 1,
    lastPinnedHash: previous?.lastPinnedHash ?? null,
    recallHashes: previous?.recallHashes ? [...previous.recallHashes] : [],
    compactionSignalSignature: activeCompactionSignalSignature(payload),
    compactionFingerprint:
      transcriptFingerprint ?? previous?.compactionFingerprint ?? null,
    lastCompactionCount: previous?.lastCompactionCount ?? 0,
    lastInvocationNum: previous?.lastInvocationNum,
    lastInitialNumSteps: previous?.lastInitialNumSteps,
  };
  if (
    typeof payload.compactionCount === "number" &&
    Number.isFinite(payload.compactionCount)
  ) {
    next.lastCompactionCount = Math.max(
      next.lastCompactionCount ?? 0,
      payload.compactionCount
    );
  }
  if (typeof payload.invocationNum === "number") {
    next.lastInvocationNum = payload.invocationNum;
  }
  if (typeof payload.initialNumSteps === "number") {
    next.lastInitialNumSteps = payload.initialNumSteps;
  }
  return next;
}

export function formatInjectOutput(text: string): string {
  return JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  });
}

async function searchRecall(
  paths: MemoryPaths,
  runtime: ResolvedRuntimeConfig,
  keywords: string
): Promise<RecallInjectBlock | null> {
  const db = new MemoryDatabase(paths.dbFile);
  try {
    syncEntriesIncremental(paths, db);
    const result = await hybridSearch(db, runtime.config, {
      query: keywords,
      topK: 2,
      tokenBudget: 500,
      useRerank: false,
    });
    if (result.items.length === 0) return null;
    return buildRecallInjectBlock(
      result.items.map((item) => ({
        id: item.id,
        type: item.type,
        title: item.title,
        summary: item.summary,
      })),
      keywords
    );
  } finally {
    db.close();
  }
}

export function runAntigravitySessionStartHook(
  rawInput?: string,
  options: HookRunOptions = {}
): string {
  try {
    const env = options.env ?? process.env;
    if (
      env.RIVETMEM_HOOK_FORCE_ERROR === "1" ||
      env.LOCAL_MEMORY_HOOK_FORCE_ERROR === "1"
    ) {
      return "{}";
    }
    const payload = parseAntigravityHookPayload(
      rawInput ?? readStdinText(env)
    );
    if (!payload) return "{}";
    const workspace = resolveHookWorkspace(payload);
    const sessionId = extractSessionId(payload);
    if (!workspace || !sessionId) return "{}";

    const context = resolveHookContext(workspace, env);
    if (!context) return "{}";
    const { runtime, paths } = context;
    const degraded = computeDegraded(paths, runtime);
    const block = buildPinnedInjectBlock({
      workspace,
      env,
      paths,
      maxBytes: 3072,
      degraded,
    });
    if (!block.text || !block.hash) return "{}";

    const state = readHookState(paths, sessionId);
    const fingerprint = transcriptCompactionFingerprint(payload.transcriptPath);
    const compaction = detectCompaction(payload, state, fingerprint);
    const next = nextTrackingState(state, payload, fingerprint);
    if (state?.lastPinnedHash === block.hash && !compaction) {
      persistHookState(paths, sessionId, next);
      return "{}";
    }
    next.lastPinnedHash = block.hash;
    persistHookState(paths, sessionId, next);
    return formatInjectOutput(block.text);
  } catch {
    return "{}";
  }
}

export async function runAntigravityPreInvocationHook(
  rawInput?: string,
  options: HookRunOptions = {}
): Promise<string> {
  try {
    const env = options.env ?? process.env;
    if (
      env.RIVETMEM_HOOK_FORCE_ERROR === "1" ||
      env.LOCAL_MEMORY_HOOK_FORCE_ERROR === "1"
    ) {
      return "{}";
    }
    const payload = parseAntigravityHookPayload(
      rawInput ?? readStdinText(env)
    );
    if (!payload) return "{}";
    const workspace = resolveHookWorkspace(payload);
    const sessionId = extractSessionId(payload);
    if (!workspace || !sessionId) return "{}";

    const context = resolveHookContext(workspace, env);
    if (!context) return "{}";
    const { runtime, paths } = context;

    const state = readHookState(paths, sessionId);
    const fingerprint = transcriptCompactionFingerprint(payload.transcriptPath);
    const compaction = detectCompaction(payload, state, fingerprint);
    const degraded = computeDegraded(paths, runtime);
    const pinned = buildPinnedInjectBlock({
      workspace,
      env,
      paths,
      maxBytes: 3072,
      degraded,
    });
    const next = nextTrackingState(state, payload, fingerprint);

    const parts: string[] = [];
    let pinnedInjected = false;
    if (
      pinned.text &&
      pinned.hash &&
      (compaction || state?.lastPinnedHash !== pinned.hash)
    ) {
      next.lastPinnedHash = pinned.hash;
      pinnedInjected = true;
    }

    const userInput = extractHookUserInput(payload);
    const keywords = extractKeywordQuery(userInput);
    if (keywords.length > 0) {
      let recall: RecallInjectBlock | null = null;
      try {
        recall = await searchRecall(paths, runtime, keywords);
      } catch {
        recall = null;
      }
      if (recall && !(next.recallHashes ?? []).includes(recall.dedupeKey)) {
        parts.push(recall.text);
        next.recallHashes = [
          ...(next.recallHashes ?? []),
          recall.dedupeKey,
        ].slice(-MAX_RECALL_HASHES);
      }
    }

    // Put the pinned block last so its tailReminders stay at the very end.
    if (pinnedInjected && pinned.text) parts.push(pinned.text);
    persistHookState(paths, sessionId, next);
    if (parts.length === 0) return "{}";
    return formatInjectOutput(parts.join("\n\n"));
  } catch {
    return "{}";
  }
}
