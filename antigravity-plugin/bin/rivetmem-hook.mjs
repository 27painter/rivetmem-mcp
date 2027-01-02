#!/usr/bin/env node
// Antigravity lifecycle hook bridge. It delegates to `rivetmem hook antigravity <event>`
// and always fails open (`{}`, exit 0) so a broken hook never blocks a session.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

function emitEmpty() {
  try {
    process.stdout.write("{}\n");
  } catch {
    // ignore stdout write failure
  }
}

const event = process.argv[2] ?? "";

try {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const runtimeFile = path.join(pluginRoot, "runtime.json");
  let runtime = null;
  if (existsSync(runtimeFile)) {
    try {
      runtime = JSON.parse(readFileSync(runtimeFile, "utf8"));
    } catch {
      runtime = null;
    }
  }

  const cliRaw =
    runtime && typeof runtime.cli === "string" ? runtime.cli.trim() : "";
  const cli = cliRaw ? path.resolve(pluginRoot, cliRaw) : "";
  if (!event || !cli || !existsSync(cli)) {
    emitEmpty();
  } else {
    let input = "";
    if (!process.stdin.isTTY) {
      try {
        input = readFileSync(0, "utf8");
      } catch {
        input = "";
      }
    }
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", cli, "hook", "antigravity", event],
      {
        input,
        encoding: "utf8",
        timeout: event === "stop" ? 9000 : 4500,
        windowsHide: true,
      }
    );
    const out = (result.stdout ?? "").trim();
    let valid = false;
    if (result.status === 0 && out.length > 0) {
      try {
        JSON.parse(out);
        valid = true;
      } catch {
        valid = false;
      }
    }
    if (valid) {
      process.stdout.write(`${out}\n`);
    } else {
      emitEmpty();
    }
  }
} catch {
  emitEmpty();
}

process.exitCode = 0;
