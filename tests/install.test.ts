import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getAntigravityConfigDir,
  installAntigravityPlugin,
} from "../src/install.js";

function makeTempHome(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function snapshotTree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else {
        result[path.relative(root, full)] = readFileSync(full, "utf8");
      }
    }
  };
  visit(root);
  return result;
}

function listBackups(configDir: string): string[] {
  return readdirSync(configDir)
    .filter((name) => name.startsWith("mcp_config.json.bak."))
    .sort();
}

function listToolsThroughInstalledLauncher(launcherPath: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", launcherPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        DASHSCOPE_API_KEY: "",
        MEMORY_CONFIG_PATH: path.resolve("config.default.json"),
        RIVETMEM_DISABLE_ASYNC_WORKER: "1",
      },
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Timed out waiting for MCP tools/list through the plugin launcher"));
    }, 8000);
    let buffer = "";
    let stderr = "";
    const send = (payload: unknown): void => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          result?: { tools?: Array<{ name: string }> };
          error?: unknown;
        };
        if (msg.id === 1) {
          if (msg.error) {
            clearTimeout(timer);
            child.kill();
            reject(new Error(`MCP initialize failed: ${JSON.stringify(msg.error)}`));
            return;
          }
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          resolve((msg.result?.tools ?? []).map((tool) => tool.name).sort());
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      if (code !== 0 && code !== null) {
        clearTimeout(timer);
        reject(new Error(`MCP launcher exited with ${code}: ${stderr}`));
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "install-test", version: "1.0.0" },
      },
    });
  });
}

test("install creates the Antigravity plugin package and merged MCP config in an empty home", () => {
  const home = makeTempHome("rivetmem-install-empty-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const result = installAntigravityPlugin({ env });
    const configDir = path.join(home, ".gemini", "config");
    const pluginDir = path.join(configDir, "plugins", "rivetmem");

    assert.equal(getAntigravityConfigDir(env), configDir);
    assert.equal(result.ide, "antigravity");
    assert.equal(result.configDir, configDir);
    assert.equal(result.pluginDir, pluginDir);
    assert.equal(result.globalMcpConfigPath, path.join(configDir, "mcp_config.json"));
    assert.equal(result.nodePath, process.execPath);
    assert.equal(path.isAbsolute(result.nodePath), true);
    assert.notEqual(result.nodePath, "node");
    assert.equal(result.mcpConfigUpdated, true);
    assert.equal(result.backupPath, null);

    for (const rel of [
      ".antigravity-plugin/plugin.json",
      "assets/logo.svg",
      "mcp_config.json",
      "hooks.json",
      "rules/AGENTS.md",
      "skills/rivetmem-recall/SKILL.md",
      "bin/rivetmem-mcp.mjs",
      "bin/rivetmem-hook.mjs",
      "runtime.json",
    ]) {
      assert.equal(existsSync(path.join(pluginDir, rel)), true, `missing ${rel}`);
    }

    const pkg = readJson(path.resolve("package.json"));
    const manifest = readJson(
      path.join(pluginDir, ".antigravity-plugin", "plugin.json")
    );
    assert.equal(existsSync(path.join(pluginDir, "plugin.json")), false);
    assert.equal(
      manifest.$schema,
      "https://antigravity.google/schemas/v1/plugin.json"
    );
    assert.equal(manifest.name, "rivetmem");
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.logo, "assets/logo.svg");
    assert.ok(
      readFileSync(path.join(pluginDir, "assets/logo.svg"), "utf8").startsWith("<svg")
    );
    assert.ok(
      Array.isArray(manifest.suggestedPrompts) &&
        manifest.suggestedPrompts.length > 0
    );

    const pluginMcp = asRecord(readJson(path.join(pluginDir, "mcp_config.json")));
    const pluginServer = asRecord(asRecord(pluginMcp.mcpServers).rivetmem);
    assert.equal(pluginServer.command, process.execPath);
    assert.equal(path.isAbsolute(String(pluginServer.command)), true);
    assert.deepEqual(pluginServer.args, [
      "--no-warnings",
      "${PLUGIN_ROOT}/bin/rivetmem-mcp.mjs",
    ]);

    const globalMcp = asRecord(readJson(result.globalMcpConfigPath));
    const globalServer = asRecord(asRecord(globalMcp.mcpServers).rivetmem);
    assert.equal(globalServer.command, process.execPath);
    assert.equal(
      Array.isArray(globalServer.args) && globalServer.args.length === 2,
      true
    );
    const launcherPath = String((globalServer.args as unknown[])[1]);
    assert.equal(launcherPath, path.join(pluginDir, "bin", "rivetmem-mcp.mjs"));
    assert.equal(path.isAbsolute(launcherPath), true);

    const hooks = asRecord(asRecord(readJson(path.join(pluginDir, "hooks.json"))).rivetmem);
    assert.equal(hooks.enabled, true);
    for (const [eventName, expectedSuffix, expectedTimeout] of [
      ["SessionStart", "session-start", 5],
      ["PreInvocation", "pre-invocation", 5],
      ["Stop", "stop", 10],
    ] as const) {
      const handlers = hooks[eventName];
      assert.ok(Array.isArray(handlers) && handlers.length === 1);
      const handler = asRecord(handlers[0]);
      assert.equal(handler.type, "command");
      assert.equal(
        handler.command,
        `"${process.execPath}" ./bin/rivetmem-hook.mjs ${expectedSuffix}`
      );
      assert.equal(handler.timeout, expectedTimeout);
    }
    const sourceHooks = asRecord(
      asRecord(readJson(path.resolve("antigravity-plugin/hooks.json"))).rivetmem
    );
    const sourceSession = asRecord(
      (sourceHooks.SessionStart as unknown[])[0]
    );
    assert.match(
      String(sourceSession.command),
      /^node \.\/bin\/rivetmem-hook\.mjs session-start$/
    );

    const runtime = readJson(path.join(pluginDir, "runtime.json"));
    assert.equal(runtime.entry, path.resolve("dist/src/index.js"));
    assert.equal(runtime.cli, path.resolve("dist/src/cli.js"));
    assert.equal(existsSync(String(runtime.entry)), true);
    assert.equal(existsSync(String(runtime.cli)), true);

    assert.ok(result.verifyCommands.some((cmd) => cmd === "agy plugin list"));
    assert.ok(
      result.verifyCommands.some((cmd) => cmd.includes("plugin validate"))
    );

    // The installed hook bridge is fail-open even before the B-batch hook
    // subcommands exist.
    const hookRun = spawnSync(
      process.execPath,
      [path.join(pluginDir, "bin", "rivetmem-hook.mjs"), "session-start"],
      { input: "{}", encoding: "utf8" }
    );
    assert.equal(hookRun.status, 0);
    const hookJson: unknown = JSON.parse(hookRun.stdout.trim());
    assert.equal(typeof hookJson, "object");
    assert.notEqual(hookJson, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install preserves existing MCP entries, replaces stale rivetmem, backs up, and is idempotent", () => {
  const home = makeTempHome("rivetmem-install-merge-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const configDir = path.join(home, ".gemini", "config");
    const mcpPath = path.join(configDir, "mcp_config.json");
    mkdirSync(configDir, { recursive: true });

    const original = {
      mcpServers: {
        rea: {
          command: "C:\\rea\\node.exe",
          args: ["rea.mjs", "mcp"],
          env: { GHIDRA_INSTALL_DIR: "D:/ghidra" },
          timeoutSeconds: 450,
        },
        rivetmem: {
          command: "D:/tools/legacy-node/node.exe",
          args: [
            "--no-warnings",
            "C:/npm-global/node_modules/rivetmem-mcp/dist/src/index.js",
          ],
        },
        other: { command: "node", args: ["other.js"] },
      },
      extraTopLevel: { keep: true },
    };
    const originalRaw = `${JSON.stringify(original, null, 2)}\n`;
    writeFileSync(mcpPath, originalRaw, "utf8");

    const fixedNow = () => new Date(2027, 0, 2, 0, 0, 0, 0);
    const first = installAntigravityPlugin({ env, now: fixedNow });
    assert.equal(first.mcpConfigUpdated, true);
    assert.ok(first.backupPath);
    assert.equal(
      first.backupPath,
      path.join(configDir, "mcp_config.json.bak.20270102000000")
    );
    assert.equal(existsSync(first.backupPath), true);
    assert.equal(readFileSync(first.backupPath, "utf8"), originalRaw);

    const merged = readJson(mcpPath);
    const servers = asRecord(merged.mcpServers);
    assert.deepEqual(servers.rea, original.mcpServers.rea);
    assert.deepEqual(servers.other, original.mcpServers.other);
    assert.deepEqual(merged.extraTopLevel, original.extraTopLevel);
    const installedServer = asRecord(servers.rivetmem);
    assert.equal(installedServer.command, process.execPath);
    assert.equal(
      (installedServer.args as unknown[])[1],
      path.join(first.pluginDir, "bin", "rivetmem-mcp.mjs")
    );
    assert.equal(
      JSON.stringify(servers.rivetmem).includes("npm-global"),
      false
    );

    const pluginSnapshot = snapshotTree(first.pluginDir);
    const mergedRaw = readFileSync(mcpPath, "utf8");
    const backupsAfterFirst = listBackups(configDir);
    assert.equal(backupsAfterFirst.length, 1);

    const second = installAntigravityPlugin({ env, now: fixedNow });
    assert.equal(second.mcpConfigUpdated, false);
    assert.equal(second.backupPath, null);
    assert.equal(readFileSync(mcpPath, "utf8"), mergedRaw);
    assert.deepEqual(snapshotTree(second.pluginDir), pluginSnapshot);
    assert.deepEqual(listBackups(configDir), backupsAfterFirst);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install adds mcpServers to an existing config without clobbering unrelated top-level keys", () => {
  const home = makeTempHome("rivetmem-install-toplevel-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const configDir = path.join(home, ".gemini", "config");
    const mcpPath = path.join(configDir, "mcp_config.json");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      mcpPath,
      `${JSON.stringify({ ui: { theme: "dark" } }, null, 2)}\n`,
      "utf8"
    );

    const result = installAntigravityPlugin({
      env,
      now: () => new Date(2027, 0, 2, 1, 2, 3, 0),
    });
    assert.equal(result.mcpConfigUpdated, true);
    assert.ok(result.backupPath);
    const merged = readJson(mcpPath);
    assert.deepEqual(merged.ui, { theme: "dark" });
    const server = asRecord(asRecord(merged.mcpServers).rivetmem);
    assert.equal(server.command, process.execPath);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install rejects malformed existing MCP config without touching config or plugin dir", () => {
  const home = makeTempHome("rivetmem-install-malformed-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const configDir = path.join(home, ".gemini", "config");
    const pluginsDir = path.join(configDir, "plugins");
    const pluginDir = path.join(pluginsDir, "rivetmem");
    const mcpPath = path.join(configDir, "mcp_config.json");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(mcpPath, "{not-json", "utf8");
    writeFileSync(path.join(pluginDir, "user-marker.txt"), "keep-me", "utf8");
    writeFileSync(path.join(pluginDir, "hooks.json"), '{"old":true}\n', "utf8");
    const pluginBefore = snapshotTree(pluginDir);

    assert.throws(
      () => installAntigravityPlugin({ env }),
      /not valid JSON/i
    );
    assert.equal(readFileSync(mcpPath, "utf8"), "{not-json");
    assert.deepEqual(listBackups(configDir), []);
    assert.deepEqual(snapshotTree(pluginDir), pluginBefore);
    assert.deepEqual(readdirSync(pluginsDir).sort(), ["rivetmem"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install accepts a UTF-8 BOM in existing MCP config and preserves entries", () => {
  const home = makeTempHome("rivetmem-install-bom-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const configDir = path.join(home, ".gemini", "config");
    const mcpPath = path.join(configDir, "mcp_config.json");
    mkdirSync(configDir, { recursive: true });
    const originalRaw = `\uFEFF${JSON.stringify(
      { mcpServers: { rea: { command: "C:\\rea\\node.exe", args: ["mcp"] } } },
      null,
      2
    )}\n`;
    writeFileSync(mcpPath, originalRaw, "utf8");

    const result = installAntigravityPlugin({
      env,
      now: () => new Date(2027, 0, 2, 2, 3, 4, 0),
    });
    assert.equal(result.mcpConfigUpdated, true);
    assert.ok(result.backupPath);
    assert.equal(readFileSync(result.backupPath, "utf8"), originalRaw);
    const rawAfter = readFileSync(mcpPath, "utf8");
    assert.equal(rawAfter.startsWith("\uFEFF"), false);
    const merged = readJson(mcpPath);
    const servers = asRecord(merged.mcpServers);
    assert.deepEqual(servers.rea, { command: "C:\\rea\\node.exe", args: ["mcp"] });
    assert.ok(asRecord(servers.rivetmem));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install rejects unsupported Node versions before creating config directories", () => {
  const home = makeTempHome("rivetmem-install-nodever-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    assert.throws(
      () => installAntigravityPlugin({ env, nodeVersion: "22.23.0" }),
      /Node\.js >= 24\.19\.0/
    );
    assert.equal(existsSync(path.join(home, ".gemini")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installed plugin launcher starts the MCP stdio server and lists all 7 tools", async () => {
  const home = makeTempHome("rivetmem-install-mcp-");
  try {
    const env = { USERPROFILE: home, HOME: home };
    const result = installAntigravityPlugin({ env });
    const tools = await listToolsThroughInstalledLauncher(
      path.join(result.pluginDir, "bin", "rivetmem-mcp.mjs")
    );
    assert.deepEqual(tools, [
      "memory_bootstrap",
      "memory_checkpoint",
      "memory_get",
      "memory_record",
      "memory_search",
      "memory_status",
      "memory_supersede",
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI install --ide antigravity works in an isolated home and prints verify commands", () => {
  const home = makeTempHome("rivetmem-install-cli-");
  try {
    const cliEntry = path.resolve("dist/src/cli.js");
    const env = { ...process.env, USERPROFILE: home, HOME: home };
    const run = spawnSync(
      process.execPath,
      ["--no-warnings", cliEntry, "install", "--ide", "antigravity"],
      { encoding: "utf8", env }
    );
    assert.equal(run.status, 0, run.stderr);
    const output = JSON.parse(run.stdout) as {
      command: string;
      ok: boolean;
      pluginDir: string;
      globalMcpConfigPath: string;
      verifyCommands: string[];
    };
    assert.equal(output.command, "install");
    assert.equal(output.ok, true);
    assert.equal(
      output.pluginDir,
      path.join(home, ".gemini", "config", "plugins", "rivetmem")
    );
    assert.equal(existsSync(output.globalMcpConfigPath), true);
    assert.ok(statSync(output.pluginDir).isDirectory());
    assert.ok(Array.isArray(output.verifyCommands));
    assert.ok(output.verifyCommands.includes("agy plugin list"));

    const inline = spawnSync(
      process.execPath,
      ["--no-warnings", cliEntry, "install", "--ide=antigravity"],
      { encoding: "utf8", env }
    );
    assert.equal(inline.status, 0, inline.stderr);
    const inlineOutput = JSON.parse(inline.stdout) as {
      ok: boolean;
      mcpConfigUpdated: boolean;
    };
    assert.equal(inlineOutput.ok, true);
    assert.equal(inlineOutput.mcpConfigUpdated, false);

    const bad = spawnSync(
      process.execPath,
      ["--no-warnings", cliEntry, "install"],
      { encoding: "utf8", env }
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Usage: rivetmem install --ide antigravity/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
