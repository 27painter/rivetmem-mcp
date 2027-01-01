import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist"]);
const EXCLUDED_FILES = new Set(["package-lock.json", "scripts/check-secrets.mjs"]);

const PATTERNS = [
  { name: "sk_token", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: "gho_token", regex: /\bgho_[A-Za-z0-9_]{16,}\b/g },
  { name: "npm_token", regex: /\bnpm_[A-Za-z0-9_]{16,}\b/g },
  { name: "pem_private_key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  {
    name: "json_secret_field",
    regex:
      /"(?:api[_-]?key|dashscope_api_key|rivetmem_api_key|secret|token|password)"\s*:\s*"[^<$][^"]{7,}"/gi,
  },
  {
    name: "env_secret_assignment",
    regex: /(?:DASHSCOPE_API_KEY|RIVETMEM_API_KEY|OPENAI_API_KEY)\s*=\s*[^<$"'\s]/gi,
  },
  { name: "local_dir_dsh_plugins", regex: /dsh_plugins/gi },
  { name: "local_node_path", regex: /D:\/nodejs/gi },
  { name: "windows_user_path", regex: /C:\\Users\\/gi },
  { name: "pilot_dir_name", regex: /local-memory-pilot/gi },
  { name: "legacy_brand_name", regex: /\blocal-memory\b/gi },
];

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(ROOT, fullPath).split(path.sep).join("/");
      if (EXCLUDED_FILES.has(rel)) continue;
      out.push({ fullPath, rel });
    }
  }
}

const files = [];
if (existsSync(ROOT)) walk(ROOT, files);

let hits = 0;
for (const file of files) {
  let content;
  try {
    content = readFileSync(file.fullPath, "utf8");
  } catch {
    continue;
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const pat of PATTERNS) {
      pat.regex.lastIndex = 0;
      if (pat.regex.test(line)) {
        hits += 1;
        console.error(`HIT [${pat.name}] ${file.rel}:${i + 1}`);
      }
    }
  }
}

console.log(`SCANNED_FILES=${files.length}`);
console.log(`SECRET_HITS=${hits}`);
process.exitCode = hits > 0 ? 1 : 0;
