import {
  runAntigravityPreInvocationHook,
  runAntigravitySessionStartHook,
} from "./hooks/antigravity.js";
import { runAntigravityStopHook } from "./hooks/stop-capture.js";

const USAGE = "Usage: rivetmem hook antigravity <session-start|pre-invocation|stop>\n";

export async function runHookCli(args: string[]): Promise<void> {
  const provider = args[0] ?? "";
  const event = args[1] ?? "";
  if (provider !== "antigravity") {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }
  if (event === "session-start") {
    process.stdout.write(`${runAntigravitySessionStartHook()}\n`);
    return;
  }
  if (event === "pre-invocation") {
    process.stdout.write(`${await runAntigravityPreInvocationHook()}\n`);
    return;
  }
  if (event === "stop") {
    process.stdout.write(`${runAntigravityStopHook()}\n`);
    return;
  }
  process.stderr.write(USAGE);
  process.exitCode = 1;
}
