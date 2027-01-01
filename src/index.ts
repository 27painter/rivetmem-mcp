#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { MCP_TOOL_DEFINITIONS, McpMemoryService } from "./mcp/tools.js";

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "..", "package.json"),
      path.resolve(here, "..", "..", "package.json"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.length > 0) {
          return pkg.version;
        }
      }
    }
  } catch {
    // Fallback below
  }
  return "1.0.0";
}

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
  process.stderr.write(`[rivetmem-mcp] unhandledRejection: ${msg}\n`);
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[rivetmem-mcp] uncaughtException: ${err.stack ?? err.message}\n`);
});

async function main(): Promise<void> {
  const server = new Server(
    {
      name: "rivetmem-mcp",
      version: readPackageVersion(),
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  const service = new McpMemoryService({
    tryListRoots: async () => {
      // Gracefully skip roots/list immediately if client did not advertise roots capability.
      const caps = server.getClientCapabilities();
      if (!caps?.roots) return [];
      const res = await server.listRoots();
      return (res.roots ?? []).map((r) => r.uri);
    },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...MCP_TOOL_DEFINITIONS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    try {
      const result = await service.callTool(toolName, request.params.arguments);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result),
          },
        ],
      };
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : "TOOL_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, code, message }),
          },
        ],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[rivetmem-mcp] fatal startup error: ${msg}\n`);
  process.exit(1);
});
