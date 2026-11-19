import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { edekaReceipt, kauflandReceipt, scenarioFixtures, weightedReceipt } from "./receipts.js";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "../fixtures/generated");
await mkdir(out, { recursive: true });
for (const [name, value] of Object.entries({ edeka: edekaReceipt, kaufland: kauflandReceipt, weighted: weightedReceipt, scenarios: scenarioFixtures })) {
  await writeFile(resolve(out, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
}
console.log(out);
