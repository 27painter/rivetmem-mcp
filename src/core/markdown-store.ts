import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { ulid } from "ulid";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import {
  assertWithinBoundary,
  ENTRY_TYPE_DIRS,
  ENTRY_TYPES,
  toPosixRelative,
  type EntryType,
  type MemoryPaths,
  type PinnedFilename,
} from "./paths.js";
import { assertNoSecrets, type SecretScanOptions } from "./secret-guard.js";

export const EntryTypeSchema = z.enum(ENTRY_TYPES);

export const EntryStatusSchema = z.enum([
  "active",
  "superseded",
  "pinned",
  "archived",
]);
export type EntryStatus = z.infer<typeof EntryStatusSchema>;

export const EntryAuthorSchema = z.enum([
  "user",
  "agent",
  "organizer",
  "reconciler",
]);
export type EntryAuthor = z.infer<typeof EntryAuthorSchema>;

export const EntryFrontmatterSchema = z.object({
  schema_version: z.literal(1),
  id: z.string().min(1),
  type: EntryTypeSchema,
  status: EntryStatusSchema,
  organized: z.boolean().default(false),
  title: z.string().min(1),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  scope: z.array(z.string()).default([]),
  source: z.object({
    session_id: z.string().min(1),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    author: EntryAuthorSchema,
    raw_event_id: z.string().min(1),
    evidence_files: z.array(z.string()).default([]),
  }),
  relations: z.object({
    supersedes: z.string().nullable().default(null),
    superseded_by: z.string().nullable().default(null),
    related_ids: z.array(z.string()).default([]),
  }),
  content_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

export type EntryFrontmatter = z.infer<typeof EntryFrontmatterSchema>;

export interface StoredEntry {
  frontmatter: EntryFrontmatter;
  body: string;
  filePath: string; // POSIX path relative to .memory/
  absPath: string;
  mtimeMs: number;
}

export class PinnedWriteProtectedError extends Error {
  public readonly code = "PINNED_WRITE_PROTECTED";

  constructor(filename: string, caller: string) {
    super(
      `Refused write to pinned file "${filename}" by caller "${caller}". Only explicit user-approved actions may modify spec.md or redlines.md.`
    );
    this.name = "PinnedWriteProtectedError";
  }
}

export interface AtomicWriteOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  renameFn?: (oldPath: string, newPath: string) => void;
  sleepFn?: (ms: number) => void;
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function syncSleep(ms: number): void {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

export function atomicWriteFile(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {}
): void {
  const maxRetries = options.maxRetries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 50;
  const renameFn = options.renameFn ?? renameSync;
  const sleepFn = options.sleepFn ?? syncSleep;

  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${ulid()}.tmp`
  );

  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "w");
    const buffer = Buffer.from(content, "utf8");
    writeSync(fd, buffer, 0, buffer.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    let attempt = 0;
    while (true) {
      try {
        renameFn(tmpPath, filePath);
        return;
      } catch (err) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt >= maxRetries) {
          throw err;
        }
        attempt += 1;
        sleepFn(retryDelayMs);
      }
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

export function computeEntryContentHash(input: {
  type: EntryType;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  scope: string[];
}): string {
  const canonical = JSON.stringify({
    type: input.type,
    title: input.title.trim(),
    summary: input.summary.trim(),
    body: input.body.replace(/\r\n/g, "\n").trim(),
    tags: [...input.tags].sort(),
    scope: [...input.scope].sort(),
  });
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}

export function slugifyTitle(title: string): string {
  const normalized = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const sliced = normalized.slice(0, 40).replace(/-+$/g, "");
  return sliced.length > 0 ? sliced : "entry";
}

export function serializeEntryMarkdown(
  frontmatter: EntryFrontmatter,
  body: string
): string {
  const validated = EntryFrontmatterSchema.parse(frontmatter);
  const yamlText = stringifyYaml(validated, { lineWidth: 120 }).trimEnd();
  const cleanBody = body.replace(/\r\n/g, "\n").trim();
  return `---\n${yamlText}\n---\n\n${cleanBody}\n`;
}

export function parseEntryMarkdown(raw: string): {
  frontmatter: EntryFrontmatter;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error("Invalid entry Markdown: missing opening YAML frontmatter delimiter.");
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const endEofIdx =
    endIdx === -1 && normalized.endsWith("\n---")
      ? normalized.length - 4
      : -1;
  const closePos = endIdx !== -1 ? endIdx : endEofIdx;
  if (closePos === -1) {
    throw new Error("Invalid entry Markdown: missing closing YAML frontmatter delimiter.");
  }

  const yamlPart = normalized.slice(4, closePos);
  const bodyStart = endIdx !== -1 ? endIdx + 5 : normalized.length;
  const body = normalized.slice(bodyStart).trim();

  const parsedYaml: unknown = parseYaml(yamlPart);
  const parsed = EntryFrontmatterSchema.safeParse(parsedYaml);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid entry frontmatter: ${detail}`);
  }

  return {
    frontmatter: parsed.data,
    body,
  };
}

export interface RawInboxEvent {
  raw_event_id: string;
  ts: string;
  kind: "record" | "checkpoint" | "supersede";
  entry_id?: string;
  session_id: string;
  payload: Record<string, unknown>;
}

export function appendRawInboxEvent(
  paths: MemoryPaths,
  event: RawInboxEvent,
  secretOptions: SecretScanOptions = {}
): void {
  assertNoSecrets(event, secretOptions);
  if (!existsSync(paths.rawInboxDir)) {
    mkdirSync(paths.rawInboxDir, { recursive: true });
  }
  const line = `${JSON.stringify(event)}\n`;
  appendFileSync(paths.rawInboxFile, line, "utf8");
}

export type PinnedCaller =
  | "checkpoint"
  | "explicit_user_approved"
  | "organizer"
  | "reconciler"
  | "agent_auto";

export function writePinnedFile(
  paths: MemoryPaths,
  filename: PinnedFilename,
  content: string,
  caller: PinnedCaller,
  options: {
    secretOptions?: SecretScanOptions;
    atomicOptions?: AtomicWriteOptions;
  } = {}
): string {
  const isHardLocked = filename === "spec.md" || filename === "redlines.md";
  if (isHardLocked && caller !== "explicit_user_approved") {
    throw new PinnedWriteProtectedError(filename, caller);
  }
  if (
    filename === "active-checkpoint.md" &&
    caller !== "checkpoint" &&
    caller !== "explicit_user_approved"
  ) {
    throw new PinnedWriteProtectedError(filename, caller);
  }

  assertNoSecrets(content, options.secretOptions);
  const target = assertWithinBoundary(
    paths.pinnedDir,
    path.join(paths.pinnedDir, filename)
  );
  atomicWriteFile(target, content, options.atomicOptions);
  return target;
}

export interface CreateEntryInput {
  type: EntryType;
  title: string;
  summary?: string;
  body: string;
  tags?: string[];
  scope?: string[];
  status?: EntryStatus;
  organized?: boolean;
  sessionId?: string;
  author?: EntryAuthor;
  evidenceFiles?: string[];
  supersedes?: string | null;
  relatedIds?: string[];
  id?: string;
  now?: string;
}

function defaultSummaryFromBody(body: string, title: string): string {
  const singleLine = body.replace(/\s+/g, " ").trim();
  if (singleLine.length === 0) return title.trim();
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}

export function createEntry(
  paths: MemoryPaths,
  input: CreateEntryInput,
  options: {
    secretOptions?: SecretScanOptions;
    atomicOptions?: AtomicWriteOptions;
  } = {}
): StoredEntry {
  assertNoSecrets(input, options.secretOptions);

  const id = input.id ?? ulid();
  const rawEventId = `evt-${ulid()}`;
  const now = input.now ?? new Date().toISOString();
  const sessionId = input.sessionId ?? "local";
  const author = input.author ?? "agent";
  const tags = input.tags ?? [];
  const scope = input.scope ?? [];
  const summary = input.summary?.trim() || defaultSummaryFromBody(input.body, input.title);
  const body = input.body.replace(/\r\n/g, "\n").trim();

  const contentHash = computeEntryContentHash({
    type: input.type,
    title: input.title,
    summary,
    body,
    tags,
    scope,
  });

  const frontmatter: EntryFrontmatter = {
    schema_version: 1,
    id,
    type: input.type,
    status: input.status ?? "active",
    organized: input.organized ?? false,
    title: input.title.trim(),
    summary,
    tags,
    scope,
    source: {
      session_id: sessionId,
      created_at: now,
      updated_at: now,
      author,
      raw_event_id: rawEventId,
      evidence_files: input.evidenceFiles ?? [],
    },
    relations: {
      supersedes: input.supersedes ?? null,
      superseded_by: null,
      related_ids: input.relatedIds ?? [],
    },
    content_hash: contentHash,
  };

  appendRawInboxEvent(
    paths,
    {
      raw_event_id: rawEventId,
      ts: now,
      kind: "record",
      entry_id: id,
      session_id: sessionId,
      payload: {
        type: frontmatter.type,
        title: frontmatter.title,
        summary: frontmatter.summary,
        tags,
        scope,
        organized: frontmatter.organized,
      },
    },
    options.secretOptions
  );

  const typeDir = paths.entryTypeDirs[input.type];
  const fileName = `${id}__${slugifyTitle(input.title)}.md`;
  const absPath = assertWithinBoundary(paths.entriesDir, path.join(typeDir, fileName));
  const serialized = serializeEntryMarkdown(frontmatter, body);
  atomicWriteFile(absPath, serialized, options.atomicOptions);

  const stat = statSync(absPath);
  return {
    frontmatter,
    body,
    filePath: toPosixRelative(paths.memoryRoot, absPath),
    absPath,
    mtimeMs: Math.trunc(stat.mtimeMs),
  };
}

export function readEntryFile(paths: MemoryPaths, absPath: string): StoredEntry {
  const safeAbs = assertWithinBoundary(paths.entriesDir, absPath);
  const raw = readFileSync(safeAbs, "utf8");
  const { frontmatter, body } = parseEntryMarkdown(raw);
  const stat = statSync(safeAbs);
  return {
    frontmatter,
    body,
    filePath: toPosixRelative(paths.memoryRoot, safeAbs),
    absPath: safeAbs,
    mtimeMs: Math.trunc(stat.mtimeMs),
  };
}

export function updateEntryFile(
  paths: MemoryPaths,
  existing: StoredEntry,
  patch: {
    status?: EntryStatus;
    organized?: boolean;
    title?: string;
    summary?: string;
    body?: string;
    tags?: string[];
    scope?: string[];
    author?: EntryAuthor;
    supersedes?: string | null;
    superseded_by?: string | null;
    related_ids?: string[];
    now?: string;
  },
  options: {
    secretOptions?: SecretScanOptions;
    atomicOptions?: AtomicWriteOptions;
  } = {}
): StoredEntry {
  assertNoSecrets(patch, options.secretOptions);
  const safeAbs = assertWithinBoundary(paths.entriesDir, existing.absPath);
  const now = patch.now ?? new Date().toISOString();
  const nextTitle = patch.title?.trim() ?? existing.frontmatter.title;
  const nextSummary = patch.summary?.trim() ?? existing.frontmatter.summary;
  const nextBody = (patch.body ?? existing.body).replace(/\r\n/g, "\n").trim();
  const nextTags = patch.tags ?? existing.frontmatter.tags;
  const nextScope = patch.scope ?? existing.frontmatter.scope;

  const frontmatter: EntryFrontmatter = {
    ...existing.frontmatter,
    status: patch.status ?? existing.frontmatter.status,
    organized: patch.organized ?? existing.frontmatter.organized,
    title: nextTitle,
    summary: nextSummary,
    tags: nextTags,
    scope: nextScope,
    source: {
      ...existing.frontmatter.source,
      updated_at: now,
      author: patch.author ?? existing.frontmatter.source.author,
    },
    relations: {
      supersedes:
        patch.supersedes !== undefined
          ? patch.supersedes
          : existing.frontmatter.relations.supersedes,
      superseded_by:
        patch.superseded_by !== undefined
          ? patch.superseded_by
          : existing.frontmatter.relations.superseded_by,
      related_ids: patch.related_ids ?? existing.frontmatter.relations.related_ids,
    },
    content_hash: computeEntryContentHash({
      type: existing.frontmatter.type,
      title: nextTitle,
      summary: nextSummary,
      body: nextBody,
      tags: nextTags,
      scope: nextScope,
    }),
  };

  const serialized = serializeEntryMarkdown(frontmatter, nextBody);
  atomicWriteFile(safeAbs, serialized, options.atomicOptions);
  const stat = statSync(safeAbs);
  return {
    frontmatter,
    body: nextBody,
    filePath: toPosixRelative(paths.memoryRoot, safeAbs),
    absPath: safeAbs,
    mtimeMs: Math.trunc(stat.mtimeMs),
  };
}

export function listAllEntryFiles(paths: MemoryPaths): string[] {
  const result: string[] = [];
  for (const type of ENTRY_TYPES) {
    const dir = path.join(paths.entriesDir, ENTRY_TYPE_DIRS[type]);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".md")) continue;
      result.push(assertWithinBoundary(paths.entriesDir, path.join(dir, name)));
    }
  }
  return result.sort();
}
