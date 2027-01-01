import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config/index.js";

test("hook-session-start.js exits 0 and emits valid JSON under normal, malformed stdin, and forced error", () => {
  const script = path.resolve("dist/src/hook-session-start.js");

  const normal = spawnSync(process.execPath, ["--no-warnings", script], {
    input: JSON.stringify({ conversationId: "test-1" }),
    encoding: "utf8",
  });
  assert.equal(normal.status, 0);
  const normalJson = JSON.parse(normal.stdout.trim()) as {
    injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
  };
  assert.ok(
    normalJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes(
      "memory_bootstrap"
    )
  );

  const badInput = spawnSync(process.execPath, ["--no-warnings", script], {
    input: "{not-json",
    encoding: "utf8",
  });
  assert.equal(badInput.status, 0);
  const badJson = JSON.parse(badInput.stdout.trim()) as { injectSteps?: unknown[] };
  assert.ok(Array.isArray(badJson.injectSteps));

  const forcedErr = spawnSync(process.execPath, ["--no-warnings", script], {
    input: "{}",
    encoding: "utf8",
    env: { ...process.env, RIVETMEM_HOOK_FORCE_ERROR: "1" },
  });
  assert.equal(forcedErr.status, 0);
  assert.deepEqual(JSON.parse(forcedErr.stdout.trim()), {});
});

test("templates comply with size, disabled-default hook, portable npx command, and config loading", () => {
  const agentsPath = path.resolve("templates/AGENTS.md");
  const agentsBytes = statSync(agentsPath).size;
  assert.ok(agentsBytes > 0 && agentsBytes <= 3072, `AGENTS.md is ${agentsBytes} bytes (> 3072)`);

  const hooksJson = JSON.parse(
    readFileSync(path.resolve("templates/hooks.json"), "utf8")
  ) as {
    "rivetmem-reminder": {
      enabled: boolean;
      SessionStart: Array<{ command: string }>;
    };
  };
  assert.equal(hooksJson["rivetmem-reminder"].enabled, false);
  assert.ok(
    hooksJson["rivetmem-reminder"].SessionStart[0]!.command.includes(
      "hook-session-start"
    )
  );

  const snippet = JSON.parse(
    readFileSync(path.resolve("templates/mcp_config.snippet.json"), "utf8")
  ) as {
    mcpServers: {
      rivetmem: {
        command: string;
        args: string[];
      };
    };
  };
  const srv = snippet.mcpServers.rivetmem;
  assert.equal(srv.command, "npx");
  assert.deepEqual(srv.args, ["-y", "rivetmem-mcp"]);

  // Confirm loadConfig honors RIVETMEM_CONFIG_PATH and legacy MEMORY_CONFIG_PATH
  const loadedNew = loadConfig({
    env: { RIVETMEM_CONFIG_PATH: path.resolve("config.default.json") },
  });
  assert.ok(loadedNew.loadedFrom.some((p) => p.endsWith("config.default.json")));

  const loadedLegacy = loadConfig({
    env: { MEMORY_CONFIG_PATH: path.resolve("config.default.json") },
  });
  assert.ok(loadedLegacy.loadedFrom.some((p) => p.endsWith("config.default.json")));
});
