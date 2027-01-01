// Standalone Windows-safe SessionStart hook script.
// Always emits valid JSON to stdout and exits 0 (fail-open).

export function emitSessionStartHook(env: NodeJS.ProcessEnv = process.env): string {
  if (
    env.RIVETMEM_HOOK_FORCE_ERROR === "1" ||
    env.LOCAL_MEMORY_HOOK_FORCE_ERROR === "1"
  ) {
    throw new Error("Simulated hook failure");
  }

  const output = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            "[rivetmem-mcp] 新会话启动：修改任何文件前，请先调用 memory_bootstrap（传入当前项目 workspace 绝对路径；若 MCP 不可用则读取 .memory/pinned/spec.md、redlines.md、active-checkpoint.md）。",
        },
      },
    ],
  };

  return JSON.stringify(output);
}

export function runHookSessionStart(): void {
  try {
    process.stdout.write(`${emitSessionStartHook(process.env)}\n`);
  } catch {
    // Never block session start on hook failure.
    try {
      process.stdout.write("{}\n");
    } catch {
      // ignore stdout write failure
    }
  }
  process.exitCode = 0;
}

const isDirectExec =
  typeof process.argv[1] === "string" &&
  process.argv[1].endsWith("hook-session-start.js");

if (isDirectExec) {
  runHookSessionStart();
}
