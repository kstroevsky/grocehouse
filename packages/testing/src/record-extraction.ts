import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtractionRouteIdentity, ReceiptExtractionRun } from "./extraction.js";
import {
  appendFailedReceiptExtractionRun,
  appendReceiptExtractionRun,
  type ExtractionAlignmentMode,
  type SavedReceiptExtractionCapture,
  type SavedReceiptExtractionFailure,
} from "./extraction-recording.js";
import type { ReceiptCorpusManifest } from "./held-out.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCapture(value: unknown): SavedReceiptExtractionCapture {
  if (!isRecord(value)) throw new Error("Capture must be a JSON object");
  if (typeof value.extractionRunStartedAt !== "string") throw new Error("Capture extractionRunStartedAt must be a string");
  if (typeof value.elapsedMs !== "number") throw new Error("Capture elapsedMs must be a number");
  if (!isRecord(value.draft) || !Array.isArray(value.draft.lines) || !isRecord(value.draft.parser)) {
    throw new Error("Capture draft must contain parser metadata and receipt lines");
  }
  return value as unknown as SavedReceiptExtractionCapture;
}

function parseFailure(value: unknown): SavedReceiptExtractionFailure {
  if (!isRecord(value)) throw new Error("Failure capture must be a JSON object");
  if (typeof value.extractionRunStartedAt !== "string") {
    throw new Error("Failure capture extractionRunStartedAt must be a string");
  }
  if (typeof value.elapsedMs !== "number") throw new Error("Failure capture elapsedMs must be a number");
  if (typeof value.errorText !== "string" || !value.errorText.trim()) {
    throw new Error("Failure capture errorText must be a non-empty string");
  }
  return value as unknown as SavedReceiptExtractionFailure;
}

function parseRoute(value: unknown): ExtractionRouteIdentity {
  if (!isRecord(value)) throw new Error("Route identity must be a JSON object");
  for (const field of ["routeId", "provider", "parserVersion"] as const) {
    if (typeof value[field] !== "string" || !value[field].trim()) {
      throw new Error(`Route identity ${field} must be a non-empty string`);
    }
  }
  if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim())) {
    throw new Error("Route identity model must be a non-empty string when provided");
  }
  if (value.promptVersion !== undefined && (typeof value.promptVersion !== "string" || !value.promptVersion.trim())) {
    throw new Error("Route identity promptVersion must be a non-empty string when provided");
  }
  return value as unknown as ExtractionRouteIdentity;
}

const [receiptId, captureArg, routeArg, alignmentArg, manifestArg, runsArg] = process.argv.slice(2);
if (!receiptId || !captureArg || !routeArg || !alignmentArg) {
  throw new Error(
    "Usage: pnpm p2:record-extraction <receipt-id> <capture.json> <route.json> <sequence|unaligned|failed> [manifest.json] [runs.json]",
  );
}
if (alignmentArg !== "sequence" && alignmentArg !== "unaligned" && alignmentArg !== "failed") {
  throw new Error("alignment must be sequence, unaligned, or failed");
}

const capturePath = resolve(captureArg);
const routePath = resolve(routeArg);
const manifestPath = resolve(manifestArg ?? "fixtures/p2-corpus.manifest.json");
const runsPath = resolve(runsArg ?? "fixtures/p2-extraction.runs.json");

const [captureValue, routeValue, manifest, runs] = await Promise.all([
  readFile(capturePath, "utf8").then((content) => JSON.parse(content) as unknown),
  readFile(routePath, "utf8").then((content) => JSON.parse(content) as unknown),
  readFile(manifestPath, "utf8").then((content) => JSON.parse(content) as ReceiptCorpusManifest),
  readFile(runsPath, "utf8").then((content) => JSON.parse(content) as ReceiptExtractionRun[]),
]);

const route = parseRoute(routeValue);
const updatedRuns = alignmentArg === "failed"
  ? appendFailedReceiptExtractionRun(manifest, runs, receiptId, parseFailure(captureValue), route)
  : appendReceiptExtractionRun(
      manifest,
      runs,
      receiptId,
      parseCapture(captureValue),
      route,
      alignmentArg as ExtractionAlignmentMode,
    );
await writeFile(runsPath, `${JSON.stringify(updatedRuns, null, 2)}\n`);
console.log(JSON.stringify(updatedRuns.at(-1), null, 2));
