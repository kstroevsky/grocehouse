import { eur, type ReceiptDraft, type ReceiptLineCandidate } from "@groceries/domain";

function stock(args: {
  id: string;
  sequence: number;
  rawText: string;
  paidMinor: number;
  quantity?: number;
  unit?: "piece" | "g" | "kg" | "ml" | "l";
  packageQuantity?: number;
  packageUnit?: "g" | "kg" | "ml" | "l";
  explicitCount?: number;
  productId?: string;
}): ReceiptLineCandidate {
  const quantity = args.quantity ?? args.explicitCount ?? 1;
  const unit = args.unit ?? "piece";
  return {
    id: args.id,
    sequence: args.sequence,
    rawText: args.rawText,
    role: "stock",
    paidAmount: eur(args.paidMinor),
    acquisitionQuantity: { value: quantity, unit },
    packageQuantity: args.packageQuantity && args.packageUnit ? { value: args.packageQuantity, unit: args.packageUnit } : undefined,
    explicitCount: args.explicitCount,
    productId: args.productId ?? `fixture:${args.id}`,
    priceBasis: { kind: "line", paid: eur(args.paidMinor) },
  };
}

function moneyLine(id: string, sequence: number, rawText: string, role: "deposit" | "discount" | "bag", paidMinor: number): ReceiptLineCandidate {
  return { id, sequence, rawText, role, paidAmount: eur(paidMinor) };
}

export const edekaReceipt: ReceiptDraft = {
  id: "fixture-edeka-e-center-2026-11-15",
  storeName: "E-CENTER PLÄRRER",
  purchasedAt: "2026-11-15T08:00:00.000Z",
  currency: "EUR",
  printedTotal: eur(2015),
  parser: { provider: "verified-ground-truth", version: "v2" },
  lines: [
    stock({ id: "sprite", sequence: 1, rawText: "SPRITE ZERO 1,25L", paidMinor: 111, packageQuantity: 1.25, packageUnit: "l" }),
    moneyLine("pfand-1", 2, "PFAND", "deposit", 25),
    moneyLine("discount-1", 3, "App Preis / Rabatt", "discount", -12),
    stock({ id: "mangos", sequence: 4, rawText: "MANGOS", paidMinor: 400, explicitCount: 4 }),
    stock({ id: "plunder", sequence: 5, rawText: "TANTE F. PLUND", paidMinor: 458, explicitCount: 2 }),
    stock({ id: "fleisch", sequence: 6, rawText: "FLEISCH KG ERM.", paidMinor: 100, productId: "fixture:fleisch-unknown" }),
    stock({ id: "coca-cola", sequence: 7, rawText: "COCA-COLA 6X1,25L", paidMinor: 666, packageQuantity: 7.5, packageUnit: "l" }),
    moneyLine("pfand-2", 8, "PFAND", "deposit", 150),
    moneyLine("discount-2", 9, "App Preis / Rabatt", "discount", -72),
    stock({ id: "salt", sequence: 10, rawText: "G&G STREU.MEER", paidMinor: 89 }),
    stock({ id: "apples", sequence: 11, rawText: "AEPFEL", paidMinor: 100 }),
  ],
};

const kauflandProducts = [
  ["lipton", "Lipton Strawberry", 169], ["gonrgy-disco", "Gönrgy Disco Cr.Ze", 298, 2], ["sprite-zero", "Sprite Zero", 99],
  ["volvic", "Volvic Matcha", 169], ["gonrgy-lucky", "Gönrgy Lucky Ch.Ze", 298, 2], ["starbucks", "Star Seattle Caram", 298, 2],
  ["gonrgy-blueberry", "Gönrgy Blueberry", 298, 2], ["muellermilch", "Müllermilch Prot.", 179], ["cocolyte-passion", "Cocolyte Passions.", 139],
  ["cocolyte-limette", "Cocolyte Limette", 139], ["alpro", "Alpro Matcha Drink", 299], ["oatly", "Oatly Hafer Matcha", 329],
  ["eiersalat", "Eiersalat mit Senf", 87], ["tomaten-1", "KGold.getr.Tomaten #1", 139], ["tomaten-2", "KGold.getr.Tomaten #2", 139],
  ["tomaten-3", "KGold.getr.Tomaten #3", 139], ["grapefruit", "Grapefruit Sweetie", 99], ["grana", "KGold Grana Padano", 518, 2],
  ["romatomaten", "Romatomaten 500g", 298, 2], ["mousse", "Oetk.Mousse", 118, 2], ["orangen", "Orangen 2kg St", 119],
  ["haferdrink", "Dem.Haferdrink vg", 174], ["kiwiberries", "Kiwiberries 125g", 117], ["granatapfel", "Granataepfel St.", 297, 3],
  ["paprika", "Paprika rot spitz", 199], ["mungobohnen", "Mungobohnen 200g", 199],
] as const;

export const kauflandReceipt: ReceiptDraft = {
  id: "fixture-kaufland-2026-11-15",
  storeName: "Kaufland",
  purchasedAt: "2026-11-15T09:00:00.000Z",
  currency: "EUR",
  printedTotal: eur(5666),
  parser: { provider: "verified-ground-truth", version: "v2" },
  lines: [
    ...kauflandProducts.map(([id, label, paidMinor, explicitCount], index) => stock({
      id,
      sequence: index + 1,
      rawText: label,
      paidMinor,
      explicitCount,
      packageQuantity: id === "romatomaten" ? 500 : id === "orangen" ? 2 : id === "kiwiberries" ? 125 : id === "mungobohnen" ? 200 : undefined,
      packageUnit: id === "orangen" ? "kg" : ["romatomaten", "kiwiberries", "mungobohnen"].includes(id) ? "g" : undefined,
    })),
    moneyLine("kaufland-pfand", 27, "Pfandartikel total", "deposit", 300),
    moneyLine("kaufland-bag", 28, "Papiertasche 2 × 0.25", "bag", 50),
    moneyLine("kaufland-discount", 29, "K Card XTRA Rabatt", "discount", -40),
  ],
};

export const weightedReceipt: ReceiptDraft = {
  id: "fixture-weighted-410",
  storeName: "Synthetic Markt",
  purchasedAt: "2026-11-15T10:00:00.000Z",
  currency: "EUR",
  printedTotal: eur(410),
  parser: { provider: "fixture", version: "1" },
  lines: [
    {
      ...stock({ id: "weighted-apples", sequence: 1, rawText: "AEPFEL 0,426 kg x 3,49/kg", paidMinor: 149, quantity: 0.426, unit: "kg" }),
      priceBasis: { kind: "mass", paid: eur(149), quantity: { value: 0.426, unit: "kg" } },
    },
    stock({ id: "synthetic-product", sequence: 2, rawText: "PRODUCT", paidMinor: 249 }),
    moneyLine("synthetic-discount", 3, "RABATT", "discount", -13),
    moneyLine("synthetic-pfand", 4, "PFAND", "deposit", 25),
  ],
};

export const scenarioFixtures = {
  duplicate: { operationId: "fixture-operation-duplicate-0001", attempts: 2 },
  retryAfterLostResponse: { operationId: "fixture-operation-retry-0001", loseFirstResponse: true },
  twoLot: {
    productId: "fixture:milk-500ml",
    lots: [
      { id: "milk-lot-a", acquired: { value: 500, unit: "ml", dimension: "volume" as const } },
      { id: "milk-lot-b", acquired: { value: 500, unit: "ml", dimension: "volume" as const } },
    ],
  },
};
