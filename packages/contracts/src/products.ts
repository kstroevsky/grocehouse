import { z } from "zod";

import { unitSchema } from "./common.js";



export const externalProductSearchRequestSchema = z.object({ query: z.string().trim().min(2).max(100) });

export const externalProductImportRequestSchema = z.object({
  barcode: z.string().trim().min(1).max(32),
  barcodeType: z.literal("upc_e").optional(),
});

export type BarcodeType = "upc_e";

function isValidGtinCheckDigit(value: string): boolean {
  const digits = [...value].map(Number);
  const checkDigit = digits.pop();
  if (checkDigit === undefined) return false;
  const weightedSum = digits.reverse().reduce(
    (sum, digit, index) => sum + digit * (index % 2 === 0 ? 3 : 1),
    0,
  );
  return (10 - weightedSum % 10) % 10 === checkDigit;
}

export function normalizeGtin(rawValue: string, barcodeType?: BarcodeType): string {
  const value = rawValue.trim().replace(/[\s-]/g, "");
  if (barcodeType === "upc_e") {
    if (!/^\d{8}$/.test(value)) throw new Error("Use a valid 8-digit UPC-E barcode.");
    const numberSystem = value[0];
    if (numberSystem !== "0" && numberSystem !== "1") {
      throw new Error("UPC-E supports number system 0 or 1.");
    }

    const compressed = value.slice(1, 7);
    const first = compressed[0]!;
    const second = compressed[1]!;
    const third = compressed[2]!;
    const fourth = compressed[3]!;
    const fifth = compressed[4]!;
    const sixth = compressed[5]!;
    const upcABody = sixth <= "2"
      ? `${numberSystem}${first}${second}${sixth}0000${third}${fourth}${fifth}`
      : sixth === "3"
        ? `${numberSystem}${first}${second}${third}00000${fourth}${fifth}`
        : sixth === "4"
          ? `${numberSystem}${first}${second}${third}${fourth}00000${fifth}`
          : `${numberSystem}${first}${second}${third}${fourth}${fifth}0000${sixth}`;
    const expanded = `${upcABody}${value[7]}`;
    if (!isValidGtinCheckDigit(expanded)) throw new Error("The barcode check digit is invalid.");
    return expanded;
  }

  if (!/^\d+$/.test(value) || ![8, 12, 13, 14].includes(value.length)) {
    throw new Error("Use a valid EAN-8, UPC-A, EAN-13, or ITF-14 barcode.");
  }
  if (!isValidGtinCheckDigit(value)) throw new Error("The barcode check digit is invalid.");
  return value;
}

// Compare equivalent GTIN representations only after checking the carrier.
// Restricted-circulation numbers can be valid check-digit strings in different stores.
export function globalGtin(rawValue: string, barcodeType?: BarcodeType): string {
  const digits = normalizeGtin(rawValue, barcodeType);
  const padded = digits.padStart(14, "0");
  if (padded[0] !== "0") return digits; // A packaging indicator is significant.
  const ean = padded.slice(1);
  const short = ean.startsWith("00000") ? ean.slice(5) : undefined;
  if (/^(02|04|2)/.test(ean) || (short && /^[02]/.test(short))) {
    throw new Error("This may be a retailer-local barcode. Choose a product manually or enter its name.");
  }
  return short ?? (ean.startsWith("0") ? ean.slice(1) : ean);
}

export const createManualProductRequestSchema = z.object({
  displayName: z.string()
    .transform((value) => value.trim().replace(/\s+/g, " "))
    .pipe(z.string().min(1).max(150)),
}).strict();

export type CreateManualProductRequest = z.infer<typeof createManualProductRequestSchema>;

const manualNutrimentsSchema = z.object({
  "energy-kcal_100g": z.number().finite().nonnegative().nullable(),
  proteins_100g: z.number().finite().nonnegative().nullable(),
  fat_100g: z.number().finite().nonnegative().nullable(),
  carbohydrates_100g: z.number().finite().nonnegative().nullable(),
}).strict().refine(
  (value) => Object.values(value).some((nutrient) => nutrient !== null),
  "At least one per-100g nutrient must be supplied",
);

export const manualProductFieldRequestSchema = z.discriminatedUnion("fieldName", [
  z.object({
    fieldName: z.literal("ingredients"),
    value: z.string().trim().min(1).max(8000),
  }).strict(),
  z.object({
    fieldName: z.literal("allergens"),
    value: z.string().trim().min(1).max(2000),
  }).strict(),
  z.object({
    fieldName: z.literal("nutriments"),
    value: manualNutrimentsSchema,
  }).strict(),
]);

export type ManualProductFieldRequest = z.infer<typeof manualProductFieldRequestSchema>;

const manualGuard = {
  operationId: z.string().min(8).max(200),
  eventAt: z.string().datetime(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
};
const nutrientEdit = z.union([z.number().finite().nonnegative(), z.literal("unknown"), z.literal("clear")]);
export const manualProductFieldCommandSchema = z.discriminatedUnion("fieldName", [
  z.object({ ...manualGuard, fieldName: z.literal("ingredients"), value: z.string().trim().min(1).max(8000).nullable() }).strict(),
  z.object({ ...manualGuard, fieldName: z.literal("allergens"), value: z.string().trim().min(1).max(2000).nullable() }).strict(),
  z.object({
    ...manualGuard, fieldName: z.literal("nutriments"),
    value: z.object({
      "energy-kcal_100g": nutrientEdit.optional(),
      proteins_100g: nutrientEdit.optional(),
      fat_100g: nutrientEdit.optional(),
      carbohydrates_100g: nutrientEdit.optional(),
    }).strict().refine(value => Object.values(value).some(v => v !== undefined), "Choose a nutrient to change"),
  }).strict(),
]);

export type ManualProductFieldCommand = z.infer<typeof manualProductFieldCommandSchema>;
export type ManualProductFieldEdit = {
  [K in ManualProductFieldCommand["fieldName"]]: Omit<Extract<ManualProductFieldCommand, { fieldName: K }>, "eventAt" | "operationId">
}[ManualProductFieldCommand["fieldName"]];

export const usdaSearchRequestSchema = z.object({ query: z.string().trim().min(2).max(100) });

export const usdaMapRequestSchema = z.object({ fdcId: z.number().int().positive() });

export const conversionProvenanceSchema = z.object({
  kind: z.string().trim().min(1).max(100),
  reference: z.string().trim().min(1).max(500).optional(),
  note: z.string().trim().min(1).max(1000).optional(),
});

export const productConversionEdgeRequestSchema = z.object({
  id: z.string().trim().min(1).max(200),
  fromUnit: unitSchema,
  toUnit: unitSchema,
  factor: z.number().positive().finite().optional(),
  status: z.enum(["exact", "estimated", "incomplete"]),
  provenance: conversionProvenanceSchema,
}).superRefine((edge, context) => {
  if (edge.fromUnit === edge.toUnit) {
    context.addIssue({ code: "custom", message: "Conversion edge units must differ", path: ["toUnit"] });
  }
  if (edge.status === "incomplete" && edge.factor !== undefined) {
    context.addIssue({ code: "custom", message: "Incomplete conversion edges cannot define a factor", path: ["factor"] });
  }
  if (edge.status !== "incomplete" && edge.factor === undefined) {
    context.addIssue({ code: "custom", message: "Complete conversion edges require a factor", path: ["factor"] });
  }
});

export type ProductConversionEdgeRequest = z.infer<typeof productConversionEdgeRequestSchema>;

export const productUnitPreferencesRequestSchema = z.object({
  preferredUseUnit: unitSchema.nullable(),
  preferredShoppingUnit: unitSchema.nullable(),
});

export type ProductUnitPreferencesRequest = z.infer<typeof productUnitPreferencesRequestSchema>;

// Current product decisions. Prepared dishes retain the evidence from cooking.
export const productNutritionSchema = z.object({
  basisUnit: z.enum(["g", "ml"]).nullable(),
  components: z.array(z.object({
    key: z.enum(["energyKcal", "proteinG", "fatG", "carbohydrateG"]),
    unit: z.enum(["kcal", "g"]),
    per100: z.number().finite().nonnegative().nullable(),
    decision: z.enum(["accepted", "override", "unknown", "missing", "conflict", "unverified_basis"]),
    sourceIds: z.array(z.string()),
  })).length(4),
  sources: z.array(z.object({
    enrichmentFieldId: z.string(),
    provider: z.string(),
    providerRecordId: z.string().nullable(),
    fetchedAt: z.string(),
    confidence: z.number().nullable(),
    userOverride: z.boolean(),
    basis: z.object({ quantity: z.number().positive(), unit: z.enum(["g", "ml"]) }).nullable(),
  })),
}).refine(({ components, sources, basisUnit }) => {
  const references = new Map(sources.map(source => [source.enrichmentFieldId, source]));
  return new Set(components.map(n => n.key)).size === 4 && components.every(n => {
    const usable = n.decision === "accepted" || n.decision === "override";
    return (n.key === "energyKcal" ? n.unit === "kcal" : n.unit === "g")
      && usable === (n.per100 !== null)
      && (!usable || (basisUnit !== null && n.sourceIds.length > 0))
      && n.sourceIds.every(id => references.get(id)?.basis?.unit === basisUnit);
  });
}, "Each nutrient needs a consistent decision, unit and source basis");
export type ProductNutrition = z.infer<typeof productNutritionSchema>;
