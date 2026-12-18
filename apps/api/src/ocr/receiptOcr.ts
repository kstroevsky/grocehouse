import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { normalizedReceiptOcrResultSchema } from "@groceries/contracts";
import {
  buildReceiptDraftFromOcrResult,
  RECEIPT_OCR_PARSER_VERSION,
} from "@groceries/domain";
import type { ReceiptDraft } from "@groceries/domain";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const visionScript = resolve(here, "vision_ocr.swift");
const visionEdgeTolerance = 0.005;

export const receiptOcrIdentity = {
  provider: "vision-macos",
  parserVersion: RECEIPT_OCR_PARSER_VERSION,
} as const;

function clampVisionObservationBounds(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const observation = { ...value as Record<string, unknown> };

  for (const [originKey, extentKey] of [["x", "width"], ["y", "height"]] as const) {
    const origin = observation[originKey];
    const extent = observation[extentKey];
    if (typeof origin !== "number" || !Number.isFinite(origin)
      || typeof extent !== "number" || !Number.isFinite(extent)) continue;

    if (origin < 0 && origin >= -visionEdgeTolerance && extent + origin >= 0) {
      observation[originKey] = 0;
      observation[extentKey] = extent + origin;
    }

    const boundedOrigin = observation[originKey] as number;
    const boundedExtent = observation[extentKey] as number;
    const edge = boundedOrigin + boundedExtent;
    if (edge > 1 && edge <= 1 + visionEdgeTolerance) {
      observation[extentKey] = 1 - boundedOrigin;
    }
  }

  return observation;
}

export function buildReceiptDraftFromVisionResult(result: unknown, draftId: string): ReceiptDraft {
  const providerResult = typeof result === "object" && result !== null && !Array.isArray(result)
    ? result as Record<string, unknown>
    : {};
  const normalizedResult = normalizedReceiptOcrResultSchema.parse({
    ...providerResult,
    observations: Array.isArray(providerResult.observations)
      ? providerResult.observations.map(clampVisionObservationBounds)
      : providerResult.observations,
    provider: receiptOcrIdentity.provider,
    coordinateSystem: "normalized-bottom-left",
  });
  return buildReceiptDraftFromOcrResult(normalizedResult, draftId);
}

export async function extractReceiptFromImage(image: Buffer, draftId: string): Promise<ReceiptDraft> {
  if (process.platform !== "darwin") {
    throw new Error("The current pilot OCR provider requires the macOS backend");
  }
  const directory = await mkdtemp(join(tmpdir(), "groceries-receipt-ocr-"));
  const imagePath = join(directory, "receipt-image");
  try {
    await writeFile(imagePath, image);
    const { stdout } = await execFileAsync("swift", [visionScript, imagePath], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
    });
    return buildReceiptDraftFromVisionResult(JSON.parse(stdout) as unknown, draftId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
