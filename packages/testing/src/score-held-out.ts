import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { scoreHeldOutCorpus, type HeldOutReceiptRun, type ReceiptCorpusManifest } from "./held-out.js";

const manifestPath = resolve(process.argv[2] ?? "fixtures/p2-corpus.manifest.json");
const runsPath = resolve(process.argv[3] ?? "fixtures/p2-corpus.runs.json");

const [manifest, runs] = await Promise.all([
  readFile(manifestPath, "utf8").then((content) => JSON.parse(content) as ReceiptCorpusManifest),
  readFile(runsPath, "utf8").then((content) => JSON.parse(content) as HeldOutReceiptRun[]),
]);

const score = scoreHeldOutCorpus(manifest, runs);
console.log(JSON.stringify(score, null, 2));
if (score.gateStatus !== "pass") process.exitCode = 1;
