import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRepositoryBoundaries } from "../check-boundaries.mjs";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function write(root, path, contents) {
  const file = join(root, path);
  await mkdir(resolve(file, ".."), { recursive: true });
  await writeFile(file, contents);
}

async function fixtureRepository(files) {
  const root = await mkdtemp(join(tmpdir(), "groceries-boundaries-"));
  await Promise.all([
    write(root, "apps/mobile/package.json", JSON.stringify({ name: "@fixture/mobile", main: "index.ts" })),
    write(root, "apps/api/package.json", JSON.stringify({ name: "@fixture/api", exports: "./src/index.ts" })),
    write(root, "packages/shared/package.json", JSON.stringify({ name: "@fixture/shared", exports: "./src/index.ts" })),
  ]);
  for (const [path, contents] of Object.entries(files)) await write(root, path, contents);
  return root;
}

test("current repository satisfies dependency boundaries", async () => {
  assert.deepEqual(await checkRepositoryBoundaries(repositoryRoot), []);
});

test("rejects a direct mobile to API source dependency", async (context) => {
  const root = await fixtureRepository({
    "apps/mobile/index.ts": "export * from './src/app.js';\n",
    "apps/mobile/src/app.ts": "import '../../api/src/db.js';\n",
    "apps/api/src/server.ts": "export * from './db.js';\n",
    "apps/api/src/db.ts": "export const database = 'private';\n",
    "packages/shared/src/index.ts": "export const shared = true;\n",
  });
  context.after(() => rm(root, { recursive: true, force: true }));

  const violations = await checkRepositoryBoundaries(root);
  assert.equal(violations.some((violation) => violation.rule === "mobile code must not depend on API source"), true);
});

test("follows a workspace alias through a transitive forbidden dependency", async (context) => {
  const root = await fixtureRepository({
    "apps/mobile/index.ts": "export * from './src/app.js';\n",
    "apps/mobile/src/app.ts": "import { shared } from '@fixture/shared'; export const app = shared;\n",
    "apps/api/src/server.ts": "export * from './db.js';\n",
    "apps/api/src/db.ts": "export const database = 'private';\n",
    "packages/shared/src/index.ts": "export { database as shared } from '../../../apps/api/src/db.js';\n",
  });
  context.after(() => rm(root, { recursive: true, force: true }));

  const violations = await checkRepositoryBoundaries(root);
  const violation = violations.find((candidate) => candidate.rule === "mobile code must not depend on API source");
  assert.deepEqual(violation?.path, [
    "apps/mobile/index.ts",
    "apps/mobile/src/app.ts",
    "packages/shared/src/index.ts",
    "apps/api/src/db.ts",
  ]);
});

test("rejects production code that reaches test-only helpers", async (context) => {
  const root = await fixtureRepository({
    "apps/mobile/index.ts": "export const mobile = true;\n",
    "apps/api/src/server.ts": "export * from './service.js';\n",
    "apps/api/src/service.ts": "import { fake } from './testing/fake.js'; export const service = fake;\n",
    "apps/api/src/testing/fake.ts": "export const fake = true;\n",
    "packages/shared/src/index.ts": "export const shared = true;\n",
  });
  context.after(() => rm(root, { recursive: true, force: true }));

  const violations = await checkRepositoryBoundaries(root);
  assert.equal(
    violations.some((violation) => violation.rule === "production app code must not depend on test-only code"),
    true,
  );
});
