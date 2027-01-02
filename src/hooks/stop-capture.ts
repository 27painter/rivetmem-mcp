import { createHash } from "node:crypto";
import {
  appendFileSync,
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
import { loadConfig } from "../config/index.js";
import { resolveMemoryPaths, type MemoryPaths } from "../core/paths.js";
import { assertNoSecrets } from "../core/secret-guard.js";
import {
  parseAntigravityHookPayload,
  resolveHookWorkspace,
} from "./antigravity.js";

const STOP_SLICE_TAIL_BYTES = 256 * 1024;
const MAX_CANDIDATES_PER_STOP = 5;
const MAX_BODY_CHARS = 1000;

const DECISION_RE =
  /(决定|决策|采用|选用|改用|放弃|不再|约定|规范为|定为|改为|只使用|decided|decision|adopt(?:ed|ing)?|chose|choose|use .{1,40} instead|convention)/i;
const PROGRESS_RE =
  /(已完成|完成了|已修复|修复了|已实现|实现了|已通过|通过验证|已验证|已归档|已提交|已落地|completed|implemented|fixed|resolved|verified|passed|milestone)/i;

export interface StopCaptureOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface StopCaptureResult {
  enabled: boolean;
  captured: number;
  pendingFile: string | null;
  newOffset: number | null;
  skipped?: string;
}

export interface StopCaptureCandidate {
  schema_version: 1;
  candidate_id: string;
  created_at: string;
  session_id: string;
  workspace: string;
  transcript_path: string;
  transcript_offset: number;
  type: "progress" | "decision";
  title: string;
  summary: string;
  body: string;
  tags: string[];
  scope: string[];
  source: {
    step_index: number | null;
    created_at: string | null;
    row_type: string;
  };
}

interface StopState {
  version: 1;
  transcriptPath: string;
  offset: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

function clip(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3))}...`;
}

function readStdinText(env: NodeJS.ProcessEnv): string {
  try {
    if (process.stdin.isTTY) return "";
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function stopStatePath(paths: MemoryPaths, sessionId: string): string {
  return path.join(
    paths.indexDir,
    "hooks",
    `stop-${sha256(sessionId).slice(0, 32)}.json`
  );
}

function readStopState(paths: MemoryPaths, sessionId: string): StopState | null {
  try {
    const statePath = stopStatePath(paths, sessionId);
    if (!existsSync(statePath)) return null;
    const raw: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (!isPlainObject(raw)) return null;
    if (
      typeof raw.transcriptPath !== "string" ||
      typeof raw.offset !== "number" ||
      !Number.isFinite(raw.offset) ||
      raw.offset < 0
    ) {
      return null;
    }
    return {
      version: 1,
      transcriptPath: raw.transcriptPath,
      offset: raw.offset,
    };
  } catch {
    return null;
  }
}

function writeStopState(
  paths: MemoryPaths,
  sessionId: string,
  state: StopState
): void {
  const statePath = stopStatePath(paths, sessionId);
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
}

function extractRequestText(raw: string): string {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  return (match ? match[1]! : raw).trim();
}

function cleanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+[.)、]|#{1,6})\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function splitCandidateLines(content: string): string[] {
  const lines: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = cleanLine(rawLine);
    if (cleaned.length < 8) continue;
    for (const part of cleaned.split(/[。；;]+/)) {
      const sentence = part.trim();
      if (sentence.length >= 8) lines.push(sentence);
    }
  }
  return lines;
}

interface CandidateExtractionMeta {
  sessionId: string;
  workspace: string;
  transcriptPath: string;
  offset: number;
  nowIso: string;
}

export function extractStopCandidatesFromRows(
  rows: unknown[],
  meta: CandidateExtractionMeta
): StopCaptureCandidate[] {
  const candidates: StopCaptureCandidate[] = [];
  const seen = new Set<string>();

  for (const rawRow of rows) {
    if (!isPlainObject(rawRow)) continue;
    if (typeof rawRow.content !== "string" || rawRow.content.trim().length === 0) {
      continue;
    }
    const rowType = typeof rawRow.type === "string" ? rawRow.type : "";
    let content = "";
    let kind: "user" | "assistant" | null = null;
    if (rowType === "USER_INPUT") {
      if (
        typeof rawRow.source === "string" &&
        rawRow.source.length > 0 &&
        !["USER_EXPLICIT", "USER"].includes(rawRow.source)
      ) {
        continue;
      }
      content = extractRequestText(rawRow.content);
      kind = "user";
    } else if (rowType === "PLANNER_RESPONSE") {
      content = rawRow.content;
      kind = "assistant";
    } else {
      continue;
    }

    for (const line of splitCandidateLines(content)) {
      let candidateType: "progress" | "decision" | null = null;
      if (DECISION_RE.test(line)) {
        candidateType = "decision";
      } else if (kind === "assistant" && PROGRESS_RE.test(line)) {
        candidateType = "progress";
      }
      if (!candidateType) continue;

      const title = clip(line, 80);
      const summary = clip(line, 220);
      const body =
        line.length > MAX_BODY_CHARS ? clip(line, MAX_BODY_CHARS) : line;
      const sourceCreatedAt =
        typeof rawRow.created_at === "string" ? rawRow.created_at : null;
      const stepIndex =
        typeof rawRow.step_index === "number" ? rawRow.step_index : null;
      const candidateId = sha256(
        [
          meta.sessionId,
          sourceCreatedAt ?? "",
          String(stepIndex ?? ""),
          candidateType,
          title,
          body,
        ].join("\u0000")
      ).slice(0, 24);
      if (seen.has(candidateId)) continue;
      seen.add(candidateId);

      candidates.push({
        schema_version: 1,
        candidate_id: candidateId,
        created_at: meta.nowIso,
        session_id: meta.sessionId,
        workspace: meta.workspace,
        transcript_path: meta.transcriptPath,
        transcript_offset: meta.offset,
        type: candidateType,
        title,
        summary,
        body,
        tags: ["stop-capture", candidateType],
        scope: [],
        source: {
          step_index: stepIndex,
          created_at: sourceCreatedAt,
          row_type: rowType,
        },
      });
      if (candidates.length >= MAX_CANDIDATES_PER_STOP) return candidates;
    }
  }
  return candidates;
}

function readTranscriptSlice(
  transcriptPath: string,
  previous: StopState | null
): { rows: unknown[]; newOffset: number } {
  const stat = statSync(transcriptPath);
  if (!stat.isFile() || stat.size <= 0) {
    return { rows: [], newOffset: 0 };
  }
  const size = stat.size;
  const canResume =
    previous !== null &&
    previous.transcriptPath === transcriptPath &&
    previous.offset >= 0 &&
    previous.offset <= size;
  let start = canResume
    ? previous!.offset
    : Math.max(0, size - STOP_SLICE_TAIL_BYTES);

  const length = size - start;
  if (length <= 0) return { rows: [], newOffset: start };
  const fd = openSync(transcriptPath, "r");
  let buffer: Buffer;
  try {
    buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }

  let processBuffer = buffer;
  let baseOffset = start;
  if (!canResume && start > 0) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline === -1) return { rows: [], newOffset: size };
    processBuffer = buffer.subarray(firstNewline + 1);
    baseOffset = start + firstNewline + 1;
  }
  const lastNewline = processBuffer.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { rows: [], newOffset: baseOffset };
  }
  const completeText = processBuffer.subarray(0, lastNewline).toString("utf8");
  const newOffset = baseOffset + lastNewline + 1;
  const rows: unknown[] = [];
  for (const line of completeText.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      rows.push(JSON.parse(line) as unknown);
    } catch {
      // Skip malformed or partial transcript rows.
    }
  }
  return { rows, newOffset };
}

function collectEnvSecrets(env: NodeJS.ProcessEnv): string[] {
  return [
    env.DASHSCOPE_API_KEY,
    env.RIVETMEM_API_KEY,
    env.OPENAI_API_KEY,
    env.ANTHROPIC_API_KEY,
  ]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length >= 8);
}

function writePendingCandidates(
  paths: MemoryPaths,
  sessionId: string,
  candidates: StopCaptureCandidate[],
  now: Date
): string {
  mkdirSync(paths.rawInboxDir, { recursive: true });
  const stamp = formatLocalStamp(now);
  const filePath = path.join(
    paths.rawInboxDir,
    `pending-${stamp}-${sha256(sessionId).slice(0, 8)}.jsonl`
  );
  const lines = `${candidates.map((item) => JSON.stringify(item)).join("\n")}\n`;
  if (existsSync(filePath)) {
    appendFileSync(filePath, lines, "utf8");
  } else {
    writeFileSync(filePath, lines, "utf8");
  }
  return filePath;
}

export function captureStopCandidates(
  rawInput?: string,
  options: StopCaptureOptions = {}
): StopCaptureResult {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const payload = parseAntigravityHookPayload(
    rawInput ?? readStdinText(env)
  );
  if (!payload) {
    return {
      enabled: false,
      captured: 0,
      pendingFile: null,
      newOffset: null,
      skipped: "invalid_payload",
    };
  }
  if (
    typeof payload.hookEventName === "string" &&
    payload.hookEventName.length > 0 &&
    payload.hookEventName !== "Stop"
  ) {
    return {
      enabled: false,
      captured: 0,
      pendingFile: null,
      newOffset: null,
      skipped: "not_stop_event",
    };
  }

  const workspace = resolveHookWorkspace(payload);
  const sessionId =
    typeof payload.conversationId === "string" && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : typeof payload.rootConversationId === "string" &&
          payload.rootConversationId.trim()
        ? payload.rootConversationId.trim()
        : "";
  const transcriptPath =
    typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  if (!workspace || !sessionId || !transcriptPath) {
    return {
      enabled: false,
      captured: 0,
      pendingFile: null,
      newOffset: null,
      skipped: "missing_metadata",
    };
  }

  const runtime = loadConfig({ workspacePath: workspace, env });
  if (!runtime.config.hooks.stopCapture) {
    return {
      enabled: false,
      captured: 0,
      pendingFile: null,
      newOffset: null,
      skipped: "disabled",
    };
  }
  const paths = resolveMemoryPaths(workspace, {
    dirName: runtime.config.storage.dirName,
    rootPath: runtime.config.storage.rootPath,
    env,
  });
  if (
    !existsSync(paths.memoryRoot) ||
    !existsSync(transcriptPath) ||
    !statSync(transcriptPath).isFile()
  ) {
    return {
      enabled: true,
      captured: 0,
      pendingFile: null,
      newOffset: null,
      skipped: "missing_memory_or_transcript",
    };
  }

  const previous = readStopState(paths, sessionId);
  const slice = readTranscriptSlice(transcriptPath, previous);
  const nowDate = now();
  const candidates = extractStopCandidatesFromRows(slice.rows, {
    sessionId,
    workspace,
    transcriptPath,
    offset: slice.newOffset,
    nowIso: nowDate.toISOString(),
  });

  let pendingFile: string | null = null;
  try {
    if (candidates.length > 0) {
      assertNoSecrets(
        { candidates },
        { envSecrets: collectEnvSecrets(env) }
      );
      pendingFile = writePendingCandidates(
        paths,
        sessionId,
        candidates,
        nowDate
      );
    }
    writeStopState(paths, sessionId, {
      version: 1,
      transcriptPath,
      offset: slice.newOffset,
    });
  } catch (err) {
    // Consume the blocked slice to avoid retrying the same secret every Stop.
    try {
      writeStopState(paths, sessionId, {
        version: 1,
        transcriptPath,
        offset: slice.newOffset,
      });
    } catch {
      // ignore state write failure
    }
    throw err;
  }

  return {
    enabled: true,
    captured: candidates.length,
    pendingFile,
    newOffset: slice.newOffset,
  };
}

export function runAntigravityStopHook(
  rawInput?: string,
  options: StopCaptureOptions = {}
): string {
  try {
    const env = options.env ?? process.env;
    if (
      env.RIVETMEM_HOOK_FORCE_ERROR === "1" ||
      env.LOCAL_MEMORY_HOOK_FORCE_ERROR === "1"
    ) {
      return "{}";
    }
    captureStopCandidates(rawInput, options);
  } catch {
    // Stop capture is strictly fail-open; failures never block the session.
  }
  return "{}";
}
