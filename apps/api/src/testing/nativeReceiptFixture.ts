import { createHash } from "node:crypto";
import { canonicalNormalizedReceiptOcrJson, type AndroidReceiptObservationSubmission } from "@groceries/contracts";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const nativeReceiptBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const normalized = {
  provider: "android-mlkit-latin" as const,
  coordinateSystem: "normalized-bottom-left" as const,
  observations: [
    { text: "EDEKA", x: 0.1, y: 0.9, width: 0.2, height: 0.03, confidence: 1, page: 0 },
    { text: "MILCH", x: 0.1, y: 0.7, width: 0.2, height: 0.03, confidence: 1, page: 0 },
    { text: "1,00", x: 0.7, y: 0.7, width: 0.15, height: 0.03, confidence: 1, page: 0 },
    { text: "SUMME", x: 0.1, y: 0.1, width: 0.2, height: 0.03, confidence: 1, page: 0 },
    { text: "1,00", x: 0.7, y: 0.1, width: 0.15, height: 0.03, confidence: 1, page: 0 },
  ],
};

export function nativeReceiptSubmission(overrides: Partial<AndroidReceiptObservationSubmission> = {}): AndroidReceiptObservationSubmission {
  return {
    version: 1,
    intakeId: "native-intake-001",
    attemptId: "native-attempt-001",
    engine: "mlkit-latin-bundled",
    engineVersion: "16.0.1",
    imageContentType: "image/png",
    imageSha256: sha(nativeReceiptBytes),
    imageSizeBytes: nativeReceiptBytes.length,
    imageWidth: 1000,
    imageHeight: 1000,
    rotationDegrees: 0,
    capture: { origin: "gallery" },
    purchasedAt: "2026-12-19T08:00:00.000Z",
    purchaseDateProvenance: "user-entered-day",
    normalized,
    observationSha256: sha(canonicalNormalizedReceiptOcrJson(normalized)),
    lines: normalized.observations.map((observation, index) => ({
      id: `native-line-${index}`,
      text: observation.text,
      bounds: {
        left: observation.x * 1000, right: Math.round((observation.x + observation.width) * 1000),
        top: 970 - observation.y * 1000, bottom: 1000 - observation.y * 1000,
      },
      confidence: 1,
      elements: [],
    })),
    issues: [],
    ...overrides,
  };
}
