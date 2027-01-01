import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { McpMemoryService } from "../src/mcp/tools.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpHarness {
  public readonly child;
  public readonly rawStdoutLines: string[] = [];
  public readonly stderrChunks: string[] = [];
  private buffer = "";
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  constructor(entryPath: string, extraEnv: NodeJS.ProcessEnv = {}) {
    this.child = spawn(process.execPath, ["--no-warnings", entryPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        DASHSCOPE_API_KEY: "",
        MEMORY_CONFIG_PATH: path.resolve("config.default.json"),
        RIVETMEM_DISABLE_ASYNC_WORKER: "1",
        ...extraEnv,
      },
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        const clean = line.replace(/\r$/, "");
        this.rawStdoutLines.push(clean);
        try {
          const parsed = JSON.parse(clean) as JsonRpcResponse;
          if (typeof parsed.id === "number" && this.pending.has(parsed.id)) {
            const waiter = this.pending.get(parsed.id)!;
            this.pending.delete(parsed.id);
            waiter.resolve(parsed);
          }
        } catch (err) {
          for (const waiter of this.pending.values()) {
            waiter.reject(
              new Error(`Non-JSON line on stdout: ${JSON.stringify(clean)} (${err})`)
            );
          }
          this.pending.clear();
        }
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
    });
  }

  public request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for MCP response to ${method} (id=${id})`));
      }, 5000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(payload);
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  public async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 1500);
      this.child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function parseToolText(res: JsonRpcResponse): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const result = res.result as {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
  };
  const text = result.content?.[0]?.text ?? "{}";
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(text) as Record<string, unknown>,
  };
}

test("Stdio MCP E2E: purity, workspace guards, 7 tools, secret block, missingIds, tailReminders last key", async () => {
  const ws = makeTempDir("local-mem-mcp-");
  const entry = path.resolve("dist/src/index.js");
  const installDir = path.resolve(".");
  const harness = new StdioMcpHarness(entry);

  try {
    // 1. Initialize without roots capability (must NOT hang)
    const initRes = await harness.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "stdio-test-client", version: "1.0.0" },
    });
    assert.ok(initRes.result);
    harness.notify("notifications/initialized");

    // 2. Verify all 7 tools listed & workspace required
    const listRes = await harness.request("tools/list");
    const tools = (listRes.result?.tools ?? []) as Array<{
      name: string;
      inputSchema: { required?: string[] };
    }>;
    const expectedTools = [
      "memory_bootstrap",
      "memory_search",
      "memory_get",
      "memory_record",
      "memory_checkpoint",
      "memory_supersede",
      "memory_status",
    ];
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [...expectedTools].sort()
    );
    for (const tool of tools) {
      assert.ok(
        tool.inputSchema.required?.includes("workspace"),
        `${tool.name} must require workspace`
      );
    }

    // 3. Workspace guard checks: omitted, home dir, install dir
    const missingWs = parseToolText(
      await harness.request("tools/call", {
        name: "memory_bootstrap",
        arguments: {},
      })
    );
    assert.equal(missingWs.isError, true);
    assert.equal(missingWs.data.code, "WORKSPACE_REQUIRED");

    const homeWs = parseToolText(
      await harness.request("tools/call", {
        name: "memory_status",
        arguments: { workspace: os.homedir() },
      })
    );
    assert.equal(homeWs.isError, true);
    assert.equal(homeWs.data.code, "UNSAFE_WORKSPACE_ROOT");

    const installWs = parseToolText(
      await harness.request("tools/call", {
        name: "memory_status",
        arguments: { workspace: installDir },
      })
    );
    assert.equal(installWs.isError, true);
    assert.equal(installWs.data.code, "UNSAFE_WORKSPACE_ROOT");

    // 4. memory_bootstrap (tailReminders MUST be last key)
    const boot1 = parseToolText(
      await harness.request("tools/call", {
        name: "memory_bootstrap",
        arguments: { workspace: ws },
      })
    );
    assert.equal(boot1.isError, false);
    assert.equal(Object.keys(boot1.data).at(-1), "tailReminders");
    assert.ok(Array.isArray(boot1.data.tailReminders) && boot1.data.tailReminders.length >= 3);

    // 5. memory_record secret-guard interception
    const fakeKey = "sk-" + "s".repeat(24);
    const leaked = parseToolText(
      await harness.request("tools/call", {
        name: "memory_record",
        arguments: {
          workspace: ws,
          type: "gotcha",
          title: "leak probe",
          content: `secret=${fakeKey}`,
        },
      })
    );
    assert.equal(leaked.isError, true);
    assert.equal(leaked.data.code, "SECRET_DETECTED");
    assert.equal(readdirSync(path.join(ws, ".memory", "entries", "gotchas")).length, 0);

    // 6. memory_record valid entry
    const rec1 = parseToolText(
      await harness.request("tools/call", {
        name: "memory_record",
        arguments: {
          workspace: ws,
          type: "decision",
          title: "stdio old decision",
          content: "Old decision body with unique token OBSOLETEALPHA.",
          tags: ["stdio"],
          scope: ["src/index.ts"],
        },
      })
    );
    assert.equal(rec1.isError, false);
    assert.equal(rec1.data.status, "active");
    assert.equal(rec1.data.organized, false);
    assert.equal(rec1.data.queued, true);
    const oldId = String(rec1.data.id);

    // 7. memory_search hits newly recorded entry
    const search1 = parseToolText(
      await harness.request("tools/call", {
        name: "memory_search",
        arguments: { workspace: ws, query: "OBSOLETEALPHA" },
      })
    );
    assert.equal(search1.isError, false);
    const items1 = search1.data.items as Array<{ id: string }>;
    assert.equal(items1[0]?.id, oldId);

    // 8. memory_get returns entry + missingIds
    const getRes = parseToolText(
      await harness.request("tools/call", {
        name: "memory_get",
        arguments: { workspace: ws, ids: [oldId, "missing-id-xyz"] },
      })
    );
    assert.equal(getRes.isError, false);
    assert.equal((getRes.data.entries as unknown[]).length, 1);
    assert.deepEqual(getRes.data.missingIds, ["missing-id-xyz"]);

    // 9. memory_supersede preserves old entry & flips default search
    const sup = parseToolText(
      await harness.request("tools/call", {
        name: "memory_supersede",
        arguments: {
          workspace: ws,
          oldId,
          newTitle: "stdio new decision",
          newContent: "New decision body with unique token CURRENTBETA.",
          reason: "Replace old with new",
        },
      })
    );
    assert.equal(sup.isError, false);
    assert.equal(sup.data.status, "superseded_chain_updated");
    const newId = String(sup.data.newId);
    assert.ok(existsSync(path.join(ws, ".memory", String(rec1.data.filePath))));

    const searchAfter = parseToolText(
      await harness.request("tools/call", {
        name: "memory_search",
        arguments: { workspace: ws, query: "OBSOLETEALPHA" },
      })
    );
    assert.equal((searchAfter.data.items as unknown[]).length, 0);

    const searchBeta = parseToolText(
      await harness.request("tools/call", {
        name: "memory_search",
        arguments: { workspace: ws, query: "CURRENTBETA" },
      })
    );
    assert.equal((searchBeta.data.items as Array<{ id: string }>)[0]?.id, newId);

    // 10. memory_checkpoint (tailReminders MUST be last key)
    const ckpt = parseToolText(
      await harness.request("tools/call", {
        name: "memory_checkpoint",
        arguments: {
          workspace: ws,
          phase: "M5-e2e",
          completed: ["7 tools verified"],
          inProgress: ["awaiting approval"],
          nextActions: ["review mcp_config diff"],
        },
      })
    );
    assert.equal(ckpt.isError, false);
    assert.equal(Object.keys(ckpt.data).at(-1), "tailReminders");

    // 11. memory_status
    const status = parseToolText(
      await harness.request("tools/call", {
        name: "memory_status",
        arguments: { workspace: ws },
      })
    );
    assert.equal(status.isError, false);
    assert.equal((status.data.runtime as { ok: boolean }).ok, true);
    assert.equal(status.data.offlineMode, true);
    assert.equal((status.data.rerankUrlCheck as { ok: boolean }).ok, true);
    assert.ok((status.data.counts as { total: number }).total >= 3);

    // 12. Verify EVERY single stdout line is strict JSON-RPC 2.0 (zero warnings/blanks/logs)
    assert.ok(harness.rawStdoutLines.length >= 12);
    for (const line of harness.rawStdoutLines) {
      assert.ok(line.length > 0, "blank line leaked to stdout");
      assert.equal(line.includes("ExperimentalWarning"), false);
      const obj = JSON.parse(line) as { jsonrpc?: string };
      assert.equal(obj.jsonrpc, "2.0");
    }
  } finally {
    await harness.close();
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("asyncInProcess micro-queue catches background errors safely without unhandledRejection", async () => {
  const ws = makeTempDir("local-mem-bgerr-");
  const captured: unknown[] = [];
  try {
    const svc = new McpMemoryService({
      env: { ...process.env, DASHSCOPE_API_KEY: "" },
      onBackgroundError: (err) => captured.push(err),
      backgroundOrganizerOverride: async () => {
        throw new Error("simulated bg worker failure");
      },
    });
    const res = await svc.callTool("memory_record", {
      workspace: ws,
      type: "gotcha",
      title: "bg error test",
      content: "ensure no crash",
    });
    assert.equal(res.queued, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(captured.length, 1);
    assert.ok(String(captured[0]).includes("simulated bg worker failure"));
  } finally {
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
