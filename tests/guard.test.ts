import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  SecretDetectedError,
  WorkspaceError,
  assertNoSecrets,
  assertWithinBoundary,
  initMemoryWorkspace,
  resolveMemoryPaths,
  scanForSecrets,
} from "../src/core/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("initMemoryWorkspace creates dual-track layout idempotently without overwriting pinned files", () => {
  const ws = makeTempDir("local-mem-init-");
  try {
    const first = initMemoryWorkspace(ws);
    assert.ok(existsSync(first.paths.pinnedDir));
    assert.ok(existsSync(first.paths.entryTypeDirs.decision));
    assert.ok(existsSync(first.paths.entryTypeDirs.gotcha));
    assert.ok(existsSync(first.paths.entryTypeDirs.progress));
    assert.ok(existsSync(first.paths.entryTypeDirs.convention));
    assert.ok(existsSync(first.paths.rawInboxDir));
    assert.ok(existsSync(first.paths.indexDir));
    assert.ok(existsSync(first.paths.logsDir));
    assert.equal(first.createdFiles.length, 3);

    writeFileSync(first.paths.specFile, "# Custom Spec\n", "utf8");
    const second = initMemoryWorkspace(ws);
    assert.equal(second.createdDirs.length, 0);
    assert.equal(second.createdFiles.length, 0);
    assert.equal(readFileSync(first.paths.specFile, "utf8"), "# Custom Spec\n");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveMemoryPaths blocks empty, home, root, installDir, and traversal paths", () => {
  assert.throws(
    () => resolveMemoryPaths("   "),
    (err: unknown) => err instanceof WorkspaceError && err.code === "WORKSPACE_REQUIRED"
  );
  assert.throws(
    () => resolveMemoryPaths(os.homedir()),
    (err: unknown) => err instanceof WorkspaceError && err.code === "UNSAFE_WORKSPACE_ROOT"
  );
  assert.throws(
    () => resolveMemoryPaths(path.parse(os.tmpdir()).root),
    (err: unknown) => err instanceof WorkspaceError && err.code === "UNSAFE_WORKSPACE_ROOT"
  );

  const installDir = makeTempDir("local-mem-install-");
  const ws = makeTempDir("local-mem-safe-");
  const customRoot = makeTempDir("local-mem-custom-");
  try {
    assert.throws(
      () => resolveMemoryPaths(installDir, { installDir }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "UNSAFE_WORKSPACE_ROOT"
    );
    assert.throws(
      () => resolveMemoryPaths(ws, { dirName: "../escape" }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "PATH_TRAVERSAL_BLOCKED"
    );
    assert.throws(
      () => assertWithinBoundary(ws, path.join(ws, "..", "outside.md")),
      (err: unknown) => err instanceof WorkspaceError && err.code === "PATH_TRAVERSAL_BLOCKED"
    );

    const overridden = resolveMemoryPaths(ws, {
      rootPath: customRoot,
      installDir,
    });
    assert.equal(overridden.memoryRoot, path.resolve(customRoot));
  } finally {
    rmSync(installDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
    rmSync(customRoot, { recursive: true, force: true });
  }
});

test("secret-guard detects sk tokens, JSON keys, env assignments, PEM headers, JWTs, and live env values without leaking them", () => {
  const dynamicSk = "sk-" + "aB12_cD34-eF56" + "gH78";
  const dynamicEnv = "fakeEnvSecret_" + "9876543210";
  const jsonKey = `{"api_key": "${"z".repeat(16)}"}`;
  const envAssign = `DASHSCOPE_API_KEY=${"q".repeat(16)}`;
  const pem = "-----BEGIN " + "PRIVATE KEY-----";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePart1234";

  for (const sample of [dynamicSk, jsonKey, envAssign, pem, jwt]) {
    assert.ok(scanForSecrets(sample).length > 0, `expected finding for sample`);
    assert.throws(
      () => assertNoSecrets({ content: sample }),
      (err: unknown) => {
        assert.ok(err instanceof SecretDetectedError);
        assert.equal(err.code, "SECRET_DETECTED");
        assert.equal(err.message.includes(dynamicSk), false);
        assert.equal(err.message.includes("z".repeat(16)), false);
        return true;
      }
    );
  }

  assert.throws(
    () =>
      assertNoSecrets(`note: ${dynamicEnv}`, {
        envSecrets: [dynamicEnv],
      }),
    (err: unknown) => {
      assert.ok(err instanceof SecretDetectedError);
      assert.ok(err.findings.some((f) => f.rule === "env_value_match"));
      assert.equal(err.message.includes(dynamicEnv), false);
      return true;
    }
  );

  // Safe placeholders must NOT trigger false positives
  assert.equal(scanForSecrets("DASHSCOPE_API_KEY=<YOUR_KEY>").length, 0);
  assert.equal(scanForSecrets('{"api_key": "$DASHSCOPE_API_KEY"}').length, 0);
  assert.equal(
    scanForSecrets("content_hash: sha256:9f86d081884c7d659a2feaa0c55ad015").length,
    0
  );
});
