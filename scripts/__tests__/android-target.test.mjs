import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const androidTargetScript = join(repositoryRoot, "scripts/android-target.sh");

async function createFakeAdb(contents) {
  const directory = await mkdtemp(join(tmpdir(), "groceries-android-target-"));
  const adb = join(directory, "adb");
  await writeFile(adb, `#!/usr/bin/env bash
set -euo pipefail
${contents}
`);
  await chmod(adb, 0o755);
  return { adb, directory };
}

test("reports the configured device as unavailable when adb cannot query its model", async (context) => {
  const { adb, directory } = await createFakeAdb("exit 1");
  context.after(() => rm(directory, { recursive: true, force: true }));

  const result = spawnSync("bash", [androidTargetScript, "get-state"], {
    encoding: "utf8",
    env: {
      ...process.env,
      ADB: adb,
      MI_A3_SERIAL: "missing-device",
    },
  });

  assert.equal(result.status, 3);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Device missing-device is unavailable/);
});

test("validates the configured model before forwarding the requested adb command", async (context) => {
  const { adb, directory } = await createFakeAdb(`
if [[ "$*" == "-s test-device shell getprop ro.product.model" ]]; then
  printf 'Mi A3\\r\\n'
  exit 0
fi
printf '%s\\n' "$*"
`);
  context.after(() => rm(directory, { recursive: true, force: true }));

  const result = spawnSync("bash", [androidTargetScript, "get-state"], {
    encoding: "utf8",
    env: {
      ...process.env,
      ADB: adb,
      MI_A3_SERIAL: "test-device",
    },
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "-s test-device get-state\n");
});
