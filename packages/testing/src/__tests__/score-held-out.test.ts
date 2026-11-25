import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("held-out scorer exits nonzero while the quality gate is open", () => {
  const directory = mkdtempSync(join(tmpdir(), "groceries-held-out-score-"));
  const manifestPath = join(directory, "manifest.json");
  const runsPath = join(directory, "runs.json");
  const scriptPath = fileURLToPath(new URL("../score-held-out.ts", import.meta.url));

  try {
    writeFileSync(manifestPath, JSON.stringify({ version: 1, receipts: [] }));
    writeFileSync(runsPath, "[]");

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", scriptPath, manifestPath, runsPath],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 1, result.stderr);
    const score = JSON.parse(result.stdout) as { gateStatus?: unknown; reasons?: unknown };
    assert.equal(score.gateStatus, "open");
    assert.ok(Array.isArray(score.reasons));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
