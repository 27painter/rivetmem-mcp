#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function fail(message) {
  process.stderr.write(`[rivetmem] ${message}\n`);
  process.exit(1);
}

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimeFile = path.join(pluginRoot, "runtime.json");
if (!existsSync(runtimeFile)) {
  fail("runtime.json is missing; re-run `rivetmem install --ide antigravity`.");
}

let runtime;
try {
  runtime = JSON.parse(readFileSync(runtimeFile, "utf8"));
} catch (err) {
  fail(`cannot read runtime.json: ${err instanceof Error ? err.message : String(err)}`);
}

const entryRaw =
  runtime && typeof runtime.entry === "string" ? runtime.entry.trim() : "";
if (!entryRaw) {
  fail("runtime.json has no entry; re-run `rivetmem install --ide antigravity`.");
}

const entry = path.resolve(pluginRoot, entryRaw);
if (!existsSync(entry)) {
  fail(`runtime entry not found: ${entry}; re-run \`rivetmem install --ide antigravity\`.`);
}

await import(pathToFileURL(entry).href);
