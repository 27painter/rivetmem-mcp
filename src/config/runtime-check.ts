import { DatabaseSync } from "node:sqlite";

export const MIN_NODE_VERSION = "24.19.0";
export const MIN_SQLITE_VERSION = "3.53.2";

export interface RuntimeCheckResult {
  ok: boolean;
  nodeVersion: string;
  minNodeVersion: string;
  nodeOk: boolean;
  sqliteVersion: string;
  minSqliteVersion: string;
  sqliteOk: boolean;
  fts5Ok: boolean;
  errors: string[];
}

function parseVersionParts(version: string): number[] {
  const cleaned = version.trim().replace(/^v/i, "").split("-")[0] ?? "";
  return cleaned.split(".").map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

export function compareSemver(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

export function checkRuntimeEnvironment(): RuntimeCheckResult {
  const errors: string[] = [];
  const nodeVersion = process.versions.node;
  const nodeOk = compareSemver(nodeVersion, MIN_NODE_VERSION) >= 0;
  if (!nodeOk) {
    errors.push(
      `Node.js version ${nodeVersion} is below required >= ${MIN_NODE_VERSION}.`
    );
  }

  let sqliteVersion = "unknown";
  let sqliteOk = false;
  let fts5Ok = false;
  let db: DatabaseSync | undefined;

  try {
    db = new DatabaseSync(":memory:");
    const row = db.prepare("SELECT sqlite_version() AS version").get() as
      | { version?: string }
      | undefined;
    sqliteVersion = typeof row?.version === "string" ? row.version : "unknown";
    sqliteOk =
      sqliteVersion !== "unknown" &&
      compareSemver(sqliteVersion, MIN_SQLITE_VERSION) >= 0;
    if (!sqliteOk) {
      errors.push(
        `SQLite version ${sqliteVersion} is below required >= ${MIN_SQLITE_VERSION} (older FTS5 builds have known vulnerabilities).`
      );
    }

    db.exec("CREATE VIRTUAL TABLE _fts5_probe USING fts5(content)");
    fts5Ok = true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`SQLite/FTS5 probe failed: ${message}`);
  } finally {
    db?.close();
  }

  return {
    ok: nodeOk && sqliteOk && fts5Ok,
    nodeVersion,
    minNodeVersion: MIN_NODE_VERSION,
    nodeOk,
    sqliteVersion,
    minSqliteVersion: MIN_SQLITE_VERSION,
    sqliteOk,
    fts5Ok,
    errors,
  };
}
