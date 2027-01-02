import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config/index.js";
import { resolveMemoryPaths, type MemoryPaths } from "../core/paths.js";
import { extractTailReminders } from "../core/tail-reminders.js";

export const MAX_INJECT_BYTES = 3072;
export const MAX_RECALL_BYTES = 1200;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0) {
    const candidate = buf.subarray(0, end).toString("utf8");
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      return candidate;
    }
    end -= 1;
  }
  return "";
}

/**
 * Truncate to at most maxBytes of UTF-8, respecting multi-byte boundaries.
 * The result for the same input and limit is byte-for-byte deterministic.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const marker = "\n...[truncated]";
  const markerBytes = byteLength(marker);
  if (maxBytes <= markerBytes) {
    return { text: sliceUtf8Prefix(text, Math.max(0, maxBytes)), truncated: true };
  }
  const prefix = sliceUtf8Prefix(text, maxBytes - markerBytes);
  return { text: `${prefix}${marker}`, truncated: true };
}

function readNormalizedText(filePath: string): string {
  if (!existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .trim();
  } catch {
    return "";
  }
}

function resolvePathsForBlock(
  workspace: string,
  env: NodeJS.ProcessEnv,
  providedPaths?: MemoryPaths
): MemoryPaths {
  if (providedPaths) return providedPaths;
  const runtime = loadConfig({ workspacePath: workspace, env });
  return resolveMemoryPaths(workspace, {
    dirName: runtime.config.storage.dirName,
    rootPath: runtime.config.storage.rootPath,
    env,
  });
}

export interface PinnedInjectBlockOptions {
  workspace: string;
  env?: NodeJS.ProcessEnv;
  paths?: MemoryPaths;
  maxBytes?: number;
  degraded?: boolean;
}

export interface PinnedInjectBlock {
  text: string;
  bytes: number;
  truncated: boolean;
  hash: string | null;
  tailReminders: string[];
  workspace: string;
}

/**
 * Build the deterministic pinned hard-constraints block injected by hooks.
 * It reuses the same pinned files and TAIL_REMINDERS extraction as
 * memory_bootstrap, but caps the whole payload to <= MAX_INJECT_BYTES (3KB)
 * and keeps tailReminders at the very end.
 */
export function buildPinnedInjectBlock(
  options: PinnedInjectBlockOptions
): PinnedInjectBlock {
  const env = options.env ?? process.env;
  const workspace = path.resolve(options.workspace);
  const maxBytes = Math.max(
    64,
    Math.min(options.maxBytes ?? MAX_INJECT_BYTES, MAX_INJECT_BYTES)
  );
  const paths = resolvePathsForBlock(workspace, env, options.paths);
  const spec = readNormalizedText(paths.specFile);
  const redlines = readNormalizedText(paths.redlinesFile);
  const checkpoint = readNormalizedText(paths.checkpointFile);
  const tailReminders = extractTailReminders(redlines);

  const sections = [
    { title: "Pinned Spec", text: spec },
    { title: "Pinned Redlines", text: redlines },
    { title: "Active Checkpoint", text: checkpoint },
  ].filter((section) => section.text.length > 0);

  let tailBlock = "";
  if (tailReminders.length > 0) {
    tailBlock = [
      "## Tail Reminders",
      ...tailReminders.map((reminder, index) => `${index + 1}. ${reminder}`),
    ].join("\n");
  }

  if (sections.length === 0 && tailBlock.length === 0) {
    return {
      text: "",
      bytes: 0,
      truncated: false,
      hash: null,
      tailReminders,
      workspace,
    };
  }

  let truncated = false;
  const tailBudget = Math.max(0, Math.min(maxBytes, Math.floor(maxBytes / 2)));
  if (tailBlock.length > 0 && byteLength(tailBlock) > tailBudget) {
    tailBlock = truncateUtf8Bytes(tailBlock, tailBudget).text;
    truncated = true;
  }

  const header = [
    "[rivetmem-mcp] 项目硬约束注入（只读）",
    `workspace: ${workspace}`,
    `degraded: ${options.degraded ? "true" : "false"}`,
  ].join("\n");

  const bodyBudget = Math.max(
    0,
    maxBytes - byteLength(tailBlock) - (tailBlock.length > 0 ? 2 : 0)
  );

  const fullSections = sections
    .map((section) => `## ${section.title}\n${section.text}`)
    .join("\n\n");
  const fullBody =
    sections.length > 0 ? `${header}\n\n${fullSections}` : header;
  let body = fullBody;

  if (byteLength(body) > bodyBudget) {
    truncated = true;
    const titleOverhead =
      byteLength(header) +
      sections.reduce(
        (total, section) => total + byteLength(`\n\n## ${section.title}\n`),
        0
      );
    const perSection = Math.max(
      0,
      Math.floor((bodyBudget - titleOverhead) / Math.max(1, sections.length))
    );
    const fittedSections = sections
      .map((section) => {
        const fitted = truncateUtf8Bytes(section.text, perSection);
        if (fitted.truncated) truncated = true;
        return `## ${section.title}\n${fitted.text}`;
      })
      .join("\n\n");
    body =
      sections.length > 0 ? `${header}\n\n${fittedSections}` : header;
    if (byteLength(body) > bodyBudget) {
      body = truncateUtf8Bytes(body, bodyBudget).text;
    }
  }

  let text = body;
  if (tailBlock.length > 0) {
    if (text.length > 0) text = `${text}\n\n${tailBlock}`;
    else text = tailBlock;
  }
  if (byteLength(text) > maxBytes) {
    // Final safety net: keep tailReminders last and within the hard cap.
    const fitted = truncateUtf8Bytes(text, maxBytes);
    text = fitted.text;
    truncated = true;
  }

  return {
    text,
    bytes: byteLength(text),
    truncated,
    hash: text.length > 0 ? sha256(text) : null,
    tailReminders,
    workspace,
  };
}

export interface RecallBlockItem {
  id: string;
  type: string;
  title: string;
  summary: string;
}

function clipSingleLine(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxChars - 3))}...`;
}

export interface RecallInjectBlock {
  text: string;
  bytes: number;
  hash: string;
  dedupeKey: string;
}

export function buildRecallInjectBlock(
  items: RecallBlockItem[],
  keywords: string,
  maxBytes: number = MAX_RECALL_BYTES
): RecallInjectBlock | null {
  const picked = items.slice(0, 2);
  if (picked.length === 0) return null;
  const limit = Math.max(128, Math.min(maxBytes, MAX_RECALL_BYTES));
  const lines = [
    "[rivetmem-mcp] 相关项目记忆（关键词召回 top-2；仅作线索，使用前请核对）",
    `keywords: ${clipSingleLine(keywords, 200)}`,
  ];
  picked.forEach((item, index) => {
    lines.push(
      `${index + 1}. [${item.type}] ${clipSingleLine(item.title, 120)} (id: ${item.id}) — ${clipSingleLine(
        item.summary,
        240
      )}`
    );
  });
  lines.push(
    "需要细节用 memory_get 展开；若与源码或 pinned 约束冲突，以源码与 pinned 为准。"
  );
  const fitted = truncateUtf8Bytes(lines.join("\n"), limit);
  const dedupeSource = picked
    .map((item) => `${item.id}\u0000${item.title}\u0000${item.summary}`)
    .sort()
    .join("\u0001");
  return {
    text: fitted.text,
    bytes: byteLength(fitted.text),
    hash: sha256(fitted.text),
    dedupeKey: sha256(dedupeSource),
  };
}
