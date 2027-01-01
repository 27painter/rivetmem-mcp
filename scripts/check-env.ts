import { checkRuntimeEnvironment } from "../src/config/index.js";

const result = checkRuntimeEnvironment();
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.ok) {
  process.exitCode = 1;
}
