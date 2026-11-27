import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  scoreReceiptExtractionCorpus,
  type ExtractionCorpusSplit,
  type ReceiptExtractionRun,
} from "./extraction.js";
import type { ReceiptCorpusManifest } from "./held-out.js";

const manifestPath = resolve(process.argv[2] ?? "fixtures/p2-corpus.manifest.json");
const runsPath = resolve(process.argv[3] ?? "fixtures/p2-extraction.runs.json");
const split = (process.argv[4] ?? "heldout") as ExtractionCorpusSplit;
if (split !== "development" && split !== "heldout") throw new Error("split must be development or heldout");

const [manifest, runs] = await Promise.all([
  readFile(manifestPath, "utf8").then((content) => JSON.parse(content) as ReceiptCorpusManifest),
  readFile(runsPath, "utf8").then((content) => JSON.parse(content) as ReceiptExtractionRun[]),
]);

console.log(JSON.stringify(scoreReceiptExtractionCorpus(manifest, runs, split), null, 2));
