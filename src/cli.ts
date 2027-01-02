#!/usr/bin/env node
// Lightweight dispatcher: the Antigravity hook path must stay fast, so it
// loads only the hook runtime. Every other command lazily loads cli-main.
const args = process.argv.slice(2);
const command = args[0] ?? "";

if (command === "hook") {
  const { runHookCli } = await import("./hook-cli.js");
  await runHookCli(args.slice(1));
} else {
  await import("./cli-main.js");
}
