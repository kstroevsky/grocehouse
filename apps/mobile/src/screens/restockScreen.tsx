import { kitchenDay, needsDateCheck } from "@groceries/domain";
import { useKitchenDay } from "../inventory/useKitchenDay";
import { useEffect, useRef, useState } from "react";
import { globalGtin } from "@groceries/contracts";
import type { Unit } from "@groceries/domain";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type {
  ExternalProductCandidate,
  MinimumStockRule,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  RecurringShoppingSuggestion,
  ShoppingIntent,
} from "../api";
import { estimateShoppingCost, hasReceiptPaidEvidence, shoppingPrices, type ShoppingCost } from "../shopping/shoppingCost";
import type { ShoppingResolution } from "../shopping/shoppingActions";
import { Button, SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { BarcodeScanner } from "../ui/barcodeScanner";
import { euro, isUnresolvedProductId, paidUnitPrice, priceBasisLabel, quantity } from "../ui/displayFormatting";

function catalogCode(value?: string) {
  try {
    return value ? globalGtin(value) : undefined;
  } catch {
    return undefined;
  }
}

interface RestockEditor {
  key: string;
  productId: string;
  productName: string;
  unit: Unit;
  rule: MinimumStockRule | null;
}

interface PantryBalance {
  totals: Record<PantryItem["unit"], number>;
  unflaggedTotals: Record<PantryItem["unit"], number>;
  spoiledLots: number;
  pastExpiryLots: number;
  pendingLabels: number;
  expiringSoonLots: number;
}

function recordedPantryBalances(pantry: readonly PantryItem[], localToday: string): Map<string, PantryBalance> {
  const balances = new Map<string, PantryBalance>();
  const expirySoonLimit = kitchenDay(new Date(localToday + "T12:00:00Z"), 7);

  for (const item of pantry) {
    if (!Number.isFinite(item.remaining) || item.remaining <= 0) continue;
    const balance = balances.get(item.productId) ?? {
      totals: { piece: 0, g: 0, ml: 0 },
      unflaggedTotals: { piece: 0, g: 0, ml: 0 },
      spoiledLots: 0,
      pastExpiryLots: 0,
      pendingLabels: 0,
      expiringSoonLots: 0,
    };
    const next = balance.totals[item.unit] + item.remaining;
    if (!Number.isFinite(next) || !Number.isSafeInteger(Math.round(next * 100))) continue;
    balance.totals[item.unit] = next;
    if (item.freshnessAssessment?.assessment === "spoiled") {
      balance.spoiledLots += 1;
    } else if (item.pendingLabel) {
      balance.pendingLabels += 1;
    } else if (needsDateCheck(item, localToday)) {
      balance.pastExpiryLots += 1;
    } else {
      if (item.effectiveExpiry?.date && item.effectiveExpiry.date >= localToday && item.effectiveExpiry.date <= expirySoonLimit) {
        balance.expiringSoonLots += 1;
      }
      balance.unflaggedTotals[item.unit] += item.remaining;
    }
    balances.set(item.productId, balance);
  }
  return balances;
}

function pantryCoverage(intent: ShoppingIntent, balance?: PantryBalance): { label: string; sufficient: boolean } | null {
  // A recipe request already represents the gap after applying the recorded stock.
  if (intent.origin.kind === "recipe" || !balance || !intent.quantity || intent.quantityStatus === "incomplete") return null;

  const { value, unit } = intent.quantity;
  const baseUnit: PantryItem["unit"] = unit === "kg" ? "g" : unit === "l" ? "ml" : unit;
  const required = value * (unit === "kg" || unit === "l" ? 1000 : 1);
  if (!Number.isFinite(required) || required < 0.005 || !Number.isSafeInteger(Math.round(required * 100))) {
    return { label: "Potential coverage unknown · check shopping quantity", sufficient: false };
  }
  if (balance.totals[baseUnit] === 0) {
    return { label: "Potential coverage unknown · recorded pantry units differ from the request", sufficient: false };
  }

  const unflagged = balance.unflaggedTotals[baseUnit];
  const comparison = unflagged >= required ? "enough by quantity" : "below requested quantity";
  return {
    label: `Potential coverage · ${quantity(unflagged, baseUnit)} unflagged vs ${quantity(required, baseUnit)} requested · ${comparison}, verify freshness`,
    sufficient: intent.quantityStatus === "exact" && unflagged >= required,
  };
}

// Recipe and minimum-stock intents already express a derived shopping need.
// Comparing them again would subtract pantry stock twice.
function recordedManualGap(intent: ShoppingIntent, balance?: PantryBalance): string | null {
  if (intent.origin.kind !== "explicit_user" || intent.quantityStatus !== "exact" || !intent.quantity) return null;
  const { value, unit } = intent.quantity;
  const baseUnit: PantryItem["unit"] = unit === "kg" ? "g" : unit === "l" ? "ml" : unit;
  const required = value * (unit === "kg" || unit === "l" ? 1000 : 1);
  const requiredCenti = Math.round(required * 100);
  if (!Number.isFinite(required) || requiredCenti <= 0 || !Number.isSafeInteger(requiredCenti)) return null;

  // Mixed unflagged units leave coverage uncertain. Never present their
  // unconverted quantity as a definite recorded shortage.
  if (balance && (["piece", "g", "ml"] as const)
    .some((other) => other !== baseUnit && balance.unflaggedTotals[other] > 0)) {
    return null;
  }
  const unflaggedCenti = Math.round((balance?.unflaggedTotals[baseUnit] ?? 0) * 100);
  if (!Number.isSafeInteger(unflaggedCenti) || unflaggedCenti >= requiredCenti) return null;
  return `Recorded gap · ${quantity((requiredCenti - unflaggedCenti) / 100, baseUnit)} not covered by unflagged pantry stock · verify quantity and freshness`;
}

export function restockEditors(
  pantry: readonly PantryItem[],
  rules: readonly MinimumStockRule[],
): RestockEditor[] {
  const rulesByProduct = new Map(rules.map((rule) => [rule.productId, rule]));
  const editors: RestockEditor[] = rules.map((rule) => ({
    key: `${rule.productId}:${rule.minimum.unit}`,
    productId: rule.productId,
    productName: rule.productName,
    unit: rule.minimum.unit,
    rule,
  }));
  const seen = new Set(editors.map((editor) => editor.key));

  for (const item of pantry) {
    if (rulesByProduct.has(item.productId)) continue;
    const key = `${item.productId}:${item.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    editors.push({
      key,
      productId: item.productId,
      productName: item.displayName,
      unit: item.unit,
      rule: null,
    });
  }
  return editors.sort((left, right) => left.productName.localeCompare(right.productName) || left.key.localeCompare(right.key));
}

function positiveNumber(value: string): number | null {
  const parsed = Number(value.trim().replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

const shoppingUnits: readonly Unit[] = ["piece", "g", "kg", "ml", "l"];

function shoppingQuantity(value: string): number | null {
  const trimmed = value.trim();
  if (!/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(trimmed)) return null;
  return positiveNumber(trimmed);
}

function shoppingOriginLabel(kind: ShoppingIntent["origin"]["kind"]): string {
  if (kind === "explicit_user") return "Household addition";
  if (kind === "recipe") return "Recipe plan";
  if (kind === "minimum_stock") return "Minimum stock";
  return "Stock depletion";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isAmount(value: unknown): value is NonNullable<ShoppingIntent["quantity"]> {
  return isRecord(value) && isPositive(value.value) && shoppingUnits.some((unit) => unit === value.unit);
}

function isQuantityStatus(value: unknown): value is ShoppingIntent["quantityStatus"] {
  return value === "exact" || value === "estimated" || value === "incomplete";
}

function recipeContributionLabel(entry: unknown, intent: ShoppingIntent): string | null {
  if (!isRecord(entry) || entry.productId !== intent.productId) return null;
  const { recipe, servings, scale, ingredientPath, availability, shoppingConversion } = entry;
  if (!isRecord(recipe) || typeof recipe.id !== "string" || !recipe.id.trim()
    || !isPositive(recipe.version) || !Number.isInteger(recipe.version)
    || !isPositive(servings) || !isPositive(scale)
    || !Array.isArray(ingredientPath) || !ingredientPath.length
    || !ingredientPath.every((part) => typeof part === "string" && part.trim())
    || !isRecord(availability) || !isQuantityStatus(availability.status)) return null;

  const source = `${recipe.id} v${recipe.version} · ${servings} serving${servings === 1 ? "" : "s"} · ${scale}× · ${ingredientPath.join(" › ")}`;
  const missing = availability.missing;
  if (missing === null && shoppingConversion === null) return `${source} · Shortage unknown · incomplete`;
  if (!isAmount(missing) || !isRecord(shoppingConversion) || !isQuantityStatus(shoppingConversion.status)) return null;

  const { output, status } = shoppingConversion;
  const gap = quantity(missing.value, missing.unit);
  if (output == null && status === "incomplete") return `${source} · ${gap} · incomplete`;
  if (!isAmount(output) || output.unit !== intent.unit) return null;
  const converted = output.unit === missing.unit ? "" : ` → ${quantity(output.value, output.unit)}`;
  const uncertainty = [availability.status, status].includes("incomplete") ? " · incomplete"
    : [availability.status, status].includes("estimated") ? " · estimated" : "";
  return `${source} · ${gap}${converted}${uncertainty}`;
}

function RecipeShortages({ intent }: { intent: ShoppingIntent }) {
  const { contributions } = intent.origin;
  if (!Array.isArray(contributions) || !contributions.length) return null;
  const labels = contributions.map((entry) => recipeContributionLabel(entry, intent));
  if (labels.includes(null)) return null;
  return (
    <>
      {labels.length > 1 ? (
        <>
          <Text style={styles.strong}>Sum of separately added shortages</Text>
          <Text style={styles.note}>Recipes can share the same stock. Cooking them together may require more.</Text>
        </>
      ) : null}
      {labels.map((label, index) => <Text key={index} style={styles.note}>{label}</Text>)}
    </>
  );
}

function resolvedShoppingLabel(resolution: ShoppingIntent["resolution"]): string {
  if (resolution === "completed") return "Marked bought";
  if (resolution === "no_longer_needed") return "No longer needed";
  return "Dismissed";
}

function recurringTimingLabel(status: RecurringShoppingSuggestion["evidence"]["timingStatus"]): string {
  if (status === "due") return "Due based on purchase history";
  if (status === "upcoming") return "Upcoming based on purchase history";
  return "Needs more interval history";
}

interface UnitPrice {
  minorPerUnit: number;
  unit: "kg" | "l";
}

function normalizedUnitPrice(item: PriceHistoryItem): UnitPrice | null {
  const price = paidUnitPrice(item);
  if (!price || price.unit === "piece" || !Number.isSafeInteger(Math.round(price.minorPerUnit))) return null;
  return { minorPerUnit: price.minorPerUnit, unit: price.unit };
}

function repeatPurchaseQuantity(item: PriceHistoryItem): { value: number; unit: Unit } | null {
  if (!hasReceiptPaidEvidence(item)) return null;
  const basis = item.basis;
  if (basis.kind === "piece") {
    return Number.isSafeInteger(basis.pieces) && basis.pieces > 0
      ? { value: basis.pieces, unit: "piece" } : null;
  }
  if (basis.kind !== "mass" && basis.kind !== "volume") return null;
  const { value, unit } = basis.quantity;
  if (!Number.isFinite(value) || value <= 0) return null;
  // The quantity label shows at most two decimals. Never round a repeat order silently.
  if (!Number.isSafeInteger(Math.round(value * 100)) || Math.round(value * 100) / 100 !== value) {
    return null;
  }
  const compatible = basis.kind === "mass"
    ? (unit === "g" || unit === "kg")
    : (unit === "ml" || unit === "l");
  return compatible ? { value, unit } : null;
}

function comparablePurchaseBasis(item: PriceHistoryItem): string | null {
  const basis = item.basis;
  if (item.currency !== basis.paid.currency || basis.kind === "line") return null;
  if (basis.kind === "package") return `package:${basis.packages}`;
  if (basis.kind === "piece") return `piece:${basis.pieces}`;
  return normalizedUnitPrice(item) ? basis.kind : null;
}

function unitPriceLabel(price: UnitPrice): string {
  return `${euro(Math.round(price.minorPerUnit))}/${price.unit}`;
}

function paidPriceChangeLabel(currentMinor: number, previousMinor: number): string {
  const change = Math.round(currentMinor) - Math.round(previousMinor);
  if (change === 0) return "same price";
  return `${change > 0 ? "+" : "−"}${euro(Math.abs(change))}`;
}

function unitPriceChangeLabel(current: UnitPrice, previous: UnitPrice): string {
  const change = paidPriceChangeLabel(current.minorPerUnit, previous.minorPerUnit);
  return change === "same price" ? "same unit price" : `${change}/${current.unit}`;
}

interface RecentPurchase {
  price: PriceHistoryItem;
  productName: string;
  active: boolean;
  repeatPrice?: PriceHistoryItem;
  previousComparablePrice?: PriceHistoryItem;
}

interface ShoppingCompanion {
  productId: string;
  productName: string;
  boughtWithName: string;
  pairSessionCount: number;
  sourceSessionCount: number;
}

function shoppingCompanions(
  activeProductIds: ReadonlySet<string>,
  catalogProductIds: ReadonlySet<string>,
  recurringSuggestions: readonly RecurringShoppingSuggestion[],
): ShoppingCompanion[] {
  const companions = new Map<string, ShoppingCompanion>();
  for (const suggestion of recurringSuggestions) {
    if (!activeProductIds.has(suggestion.productId)) continue;
    for (const pair of suggestion.evidence.coPurchases) {
      if (pair.pairSessionCount < 2 || activeProductIds.has(pair.productId) || !catalogProductIds.has(pair.productId)) {
        continue;
      }
      const existing = companions.get(pair.productId);
      if (existing && (existing.pairSessionCount > pair.pairSessionCount
        || (existing.pairSessionCount === pair.pairSessionCount
          && existing.sourceSessionCount <= suggestion.evidence.shoppingSessionCount))) {
        continue;
      }
      companions.set(pair.productId, {
        productId: pair.productId,
        productName: pair.productName,
        boughtWithName: suggestion.productName,
        pairSessionCount: pair.pairSessionCount,
        sourceSessionCount: suggestion.evidence.shoppingSessionCount,
      });
    }
  }
  return [...companions.values()].sort((left, right) =>
    right.pairSessionCount - left.pairSessionCount
    || left.productName.localeCompare(right.productName)
    || left.productId.localeCompare(right.productId));
}

function RuleEditor(props: {
  editor: RestockEditor;
  busy: boolean;
  onSave(productId: string, unit: Unit, minimum: number, target?: number): void;
  onRemove(productId: string): void;
}) {
  const [minimumInput, setMinimumInput] = useState(props.editor.rule ? String(props.editor.rule.minimum.value) : "");
  const [targetInput, setTargetInput] = useState(props.editor.rule?.target ? String(props.editor.rule.target.value) : "");
  const minimum = positiveNumber(minimumInput);
  const target = targetInput.trim() ? positiveNumber(targetInput) : undefined;
  const valid = minimum !== null && target !== null && (target === undefined || target >= minimum);

  return (
    <View style={styles.card}>
      <Text style={styles.itemName}>{props.editor.productName}</Text>
      <Text style={styles.note}>Stock unit · {props.editor.unit}</Text>
      {props.editor.rule ? (
        <Text style={styles.note}>
          Current · minimum {quantity(props.editor.rule.minimum.value, props.editor.rule.minimum.unit)}
          {props.editor.rule.target ? ` · refill to ${quantity(props.editor.rule.target.value, props.editor.rule.target.unit)}` : ""}
        </Text>
      ) : null}
      <View style={styles.correctionRow}>
        <Text style={styles.note}>Minimum</Text>
        <TextInput
          accessibilityLabel={`Minimum stock for ${props.editor.productName}`}
          keyboardType="decimal-pad"
          value={minimumInput}
          onChangeText={setMinimumInput}
          editable={!props.busy}
          style={styles.correctionInput}
        />
        <Text style={styles.note}>{props.editor.unit}</Text>
      </View>
      <View style={styles.correctionRow}>
        <Text style={styles.note}>Refill to</Text>
        <TextInput
          accessibilityLabel={`Restock target for ${props.editor.productName}`}
          keyboardType="decimal-pad"
          placeholder="Optional"
          value={targetInput}
          onChangeText={setTargetInput}
          editable={!props.busy}
          style={styles.correctionInput}
        />
        <Text style={styles.note}>{props.editor.unit}</Text>
      </View>
      <Button
        label={props.editor.rule ? "Update minimum" : "Save minimum"}
        disabled={props.busy || !valid}
        onPress={() => minimum !== null && props.onSave(
          props.editor.productId,
          props.editor.unit,
          minimum,
          target === null ? undefined : target,
        )}
      />
      {props.editor.rule ? (
        <Button
          label="Remove minimum"
          secondary
          disabled={props.busy}
          onPress={() => props.onRemove(props.editor.productId)}
        />
      ) : null}
    </View>
  );
}

function ShoppingIntentCard(props: {
  intent: ShoppingIntent;
  lastPaid?: PriceHistoryItem;
  cost?: ShoppingCost;
  pantryBalance?: PantryBalance;
  currentMemberId: string;
  busy: boolean;
  onResolve(intentId: string, resolution: ShoppingResolution): void;
  onEdit(intentId: string, expectedUpdatedAt: string, quantity: { value: number; unit: Unit } | null, note: string | null): void;
}) {
  const { intent } = props;
  const lastPaidUnitPrice = props.lastPaid ? normalizedUnitPrice(props.lastPaid) : null;
  const coverage = pantryCoverage(intent, props.pantryBalance);
  const manualGap = recordedManualGap(intent, props.pantryBalance);
  const pantryQuantities = (["piece", "g", "ml"] as const)
    .filter((unit) => (props.pantryBalance?.totals[unit] ?? 0) > 0)
    .map((unit) => {
      const value = props.pantryBalance!.totals[unit];
      const rounded = Math.round(value * 100) / 100;
      return Math.abs(value - rounded) < 1e-9
        ? quantity(rounded, unit)
        : unit === "piece" ? `${value}×` : `${value} ${unit}`;
    });
  const [editing, setEditing] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(intent.updatedAt);
  const [quantityInput, setQuantityInput] = useState("");
  const [unit, setUnit] = useState<Unit>("piece");
  const [noteInput, setNoteInput] = useState("");
  const enteredQuantity = quantityInput.trim();
  const parsedQuantity = enteredQuantity ? shoppingQuantity(enteredQuantity) : undefined;
  const trimmedNote = noteInput.trim();
  const availableUnits = shoppingUnits.includes(unit) ? shoppingUnits : [unit, ...shoppingUnits];
  const valid = parsedQuantity !== null && trimmedNote.length <= 1000;
  const changed = (
    (parsedQuantity ?? null) !== (intent.quantity?.value ?? null)
    || (parsedQuantity !== undefined && unit !== intent.quantity?.unit)
    || trimmedNote !== (typeof intent.origin.note === "string" ? intent.origin.note : "")
  );

  function openEditor() {
    setExpectedUpdatedAt(intent.updatedAt);
    setQuantityInput(intent.quantity ? String(intent.quantity.value) : "");
    setUnit(intent.quantity?.unit ?? "piece");
    setNoteInput(typeof intent.origin.note === "string" ? intent.origin.note : "");
    setEditing(true);
  }

  return (
    <View style={styles.card}>
      <Text style={styles.itemName}>{intent.productName}</Text>
      <Text style={styles.strong}>
        {intent.quantity ? `Need ${quantity(intent.quantity.value, intent.quantity.unit)}` : "Quantity not set"}
      </Text>
      {pantryQuantities.length > 0 ? (
        <Text style={styles.note}>Recorded in pantry · {pantryQuantities.join(", ")}</Text>
      ) : null}
      {props.pantryBalance && props.pantryBalance.pendingLabels > 0 &&
        <Text style={styles.note}>Printed label awaiting sync · verify stock in Kitchen</Text>}
      {props.pantryBalance && (props.pantryBalance.spoiledLots > 0 || props.pantryBalance.pastExpiryLots > 0) ? (
        <Text style={styles.note}>
          Check freshness · {[
            props.pantryBalance.spoiledLots > 0
              ? `${props.pantryBalance.spoiledLots} ${props.pantryBalance.spoiledLots === 1 ? "lot" : "lots"} marked spoiled` : null,
            props.pantryBalance.pastExpiryLots > 0
              ? `${props.pantryBalance.pastExpiryLots} ${props.pantryBalance.pastExpiryLots === 1 ? "lot" : "lots"} past effective expiry` : null,
          ].filter(Boolean).join(" · ")}
        </Text>
      ) : null}
      {props.pantryBalance && props.pantryBalance.expiringSoonLots > 0 ? (
        <Text style={styles.note}>
          Expiry approaching · {props.pantryBalance.expiringSoonLots} {props.pantryBalance.expiringSoonLots === 1 ? "pantry lot" : "pantry lots"} due within 7 days · verify date and freshness
        </Text>
      ) : null}
      {coverage ? <Text style={styles.note}>{coverage.label}</Text> : null}
      {manualGap ? <Text style={styles.note}>{manualGap}</Text> : null}
      <Text style={styles.note}>Source · {shoppingOriginLabel(intent.origin.kind)}</Text>
      {intent.origin.kind === "recipe" ? <RecipeShortages intent={intent} /> : null}
      {props.cost ? (
        <Text style={styles.note}>{"minor" in props.cost
          ? `Estimated cost · ${euro(props.cost.minor)}`
          : `Excluded · ${props.cost.reason}`}</Text>
      ) : null}
      {props.lastPaid ? (
        <Text style={styles.note}>
          Last receipt-paid · {euro(props.lastPaid.paidMinor)} for {priceBasisLabel(props.lastPaid)}
          {` at ${props.lastPaid.storeName} (${props.lastPaid.observedAt.slice(0, 10)})`}
          {lastPaidUnitPrice ? ` · ${unitPriceLabel(lastPaidUnitPrice)}` : ""}
        </Text>
      ) : null}
      {intent.origin.kind === "explicit_user" ? (
        <Text style={styles.note}>{intent.createdByMemberId === props.currentMemberId
          ? "Added by you"
          : "Added by another household member"}</Text>
      ) : null}
      {intent.quantityStatus !== "exact" ? <Text style={styles.note}>Quantity status · {intent.quantityStatus}</Text> : null}
      {typeof intent.origin.note === "string" ? <Text style={styles.note}>{intent.origin.note}</Text> : null}
      <View style={[styles.correctionRow, { flexWrap: "wrap" }]}>
        <SmallButton
          label={`Mark ${intent.productName} bought`}
          text="Bought"
          disabled={props.busy}
          onPress={() => props.onResolve(intent.id, "completed")}
        />
        <SmallButton
          label={`Remove ${intent.productName} as no longer needed`}
          text="Not needed"
          disabled={props.busy}
          onPress={() => props.onResolve(intent.id, "no_longer_needed")}
        />
        <SmallButton
          label={`Dismiss ${intent.productName}`}
          text="Dismiss"
          disabled={props.busy}
          onPress={() => props.onResolve(intent.id, "dismissed")}
        />
        {intent.origin.kind === "explicit_user" ? (
          <SmallButton
            label={`Edit ${intent.productName} shopping details`}
            text={editing ? "Editing" : "Edit"}
            disabled={props.busy || editing}
            onPress={openEditor}
          />
        ) : null}
      </View>
      {editing ? (
        <View style={{ gap: 10 }}>
          <Text style={styles.strong}>Quantity (optional)</Text>
          <TextInput
            accessibilityLabel={`Edit quantity for ${intent.productName}`}
            keyboardType="decimal-pad"
            placeholder="Leave empty to clear quantity"
            value={quantityInput}
            onChangeText={setQuantityInput}
            editable={!props.busy}
            style={styles.productSearch}
          />
          <Text style={styles.note}>Unit (used when quantity is entered)</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {availableUnits.map((option) => (
              <Pressable
                key={option}
                accessibilityRole="button"
                accessibilityLabel={`Edit unit ${option} for ${intent.productName}`}
                accessibilityState={{ selected: unit === option, disabled: props.busy }}
                disabled={props.busy}
                onPress={() => setUnit(option)}
                style={[styles.choiceButton, unit === option && styles.choiceButtonSelected, { minWidth: 72, flexGrow: 1, alignItems: "center" }]}
              >
                <Text style={styles.strong}>{option}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={styles.strong}>Note (optional)</Text>
          <TextInput
            accessibilityLabel={`Edit note for ${intent.productName}`}
            placeholder="Leave empty to clear note"
            multiline
            value={noteInput}
            onChangeText={setNoteInput}
            editable={!props.busy}
            style={[styles.productSearch, { minHeight: 72, textAlignVertical: "top" }]}
          />
          {parsedQuantity === null ? <Text accessibilityRole="alert" style={styles.error}>Enter a positive quantity.</Text> : null}
          {trimmedNote.length > 1000 ? <Text accessibilityRole="alert" style={styles.error}>Note must be 1,000 characters or fewer.</Text> : null}
          <View style={[styles.correctionRow, { flexWrap: "wrap" }]}>
            <SmallButton
              label={`Save ${intent.productName} shopping details`}
              text="Save details"
              disabled={props.busy || !valid || !changed}
              onPress={() => {
                props.onEdit(intent.id, expectedUpdatedAt, parsedQuantity ? { value: parsedQuantity, unit } : null, trimmedNote || null);
                setEditing(false);
              }}
            />
            <SmallButton
              label={`Cancel editing ${intent.productName}`}
              text="Cancel"
              disabled={props.busy}
              onPress={() => setEditing(false)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function RestockScreen(props: {
  pantry: readonly PantryItem[];
  currentMemberId: string;
  products: readonly ProductOption[];
  prices: readonly PriceHistoryItem[];
  rules: readonly MinimumStockRule[];
  intents: readonly ShoppingIntent[];
  recurringSuggestions: readonly RecurringShoppingSuggestion[];
  recoveryNeeded?: boolean;
  duplicateAddFailed?: boolean;
  ready?: boolean;
  pendingChanges?: number;
  busy: boolean;
  message: string | null;
  error: string | null;
  onAddProduct(productId: string, quantity?: { value: number; unit: Unit }, note?: string): void | Promise<void>;
  onCreateProduct(displayName: string): void;
  onCreateAndAddProduct(displayName: string, quantity?: { value: number; unit: Unit }, note?: string): void;
  onFindBarcode(barcode: string): void;
  onFindAndAddBarcode(barcode: string, quantity?: { value: number; unit: Unit }, note?: string): void;
  onSearchExternalProducts(query: string): Promise<ExternalProductCandidate[]>;
  onResolve(intentId: string, resolution: ShoppingResolution): void;
  onEdit(intentId: string, expectedUpdatedAt: string, quantity: { value: number; unit: Unit } | null, note: string | null): void;
  onSave(productId: string, unit: Unit, minimum: number, target?: number): void;
  onRemove(productId: string): void;
  onRefresh(): void;
  onLoadResolved(): Promise<ShoppingIntent[]>;
  onRetryQueuedChanges?(): void;
  onKeepExistingItem?(): void;
  onBack(): void;
}) {
  const editors = restockEditors(props.pantry, props.rules);
  const shoppingScrollRef = useRef<ScrollView>(null);
  const addItemTop = useRef(0);
  const [showCost, setShowCost] = useState(false);
  const [listFilter, setListFilter] = useState("");
  const [listFilterExpanded, setListFilterExpanded] = useState(false);
  const [pantryReviewExpanded, setPantryReviewExpanded] = useState(false);
  const [listSource, setListSource] = useState<"all" | "manual" | "automatic">("all");
  const [withoutRecordedStock, setWithoutRecordedStock] = useState(false);
  const [potentialCoverageOnly, setPotentialCoverageOnly] = useState(false);
  const [recordedGapOnly, setRecordedGapOnly] = useState(false);
  const [freshnessReviewOnly, setFreshnessReviewOnly] = useState(false);
  const [expiringSoonOnly, setExpiringSoonOnly] = useState(false);
  const pantryReviewSelected = withoutRecordedStock || potentialCoverageOnly || recordedGapOnly
    || freshnessReviewOnly || expiringSoonOnly;
  const [sortAlphabetically, setSortAlphabetically] = useState(false);
  const [resolvedExpanded, setResolvedExpanded] = useState(false);
  const [resolvedItems, setResolvedItems] = useState<ShoppingIntent[] | null>(null);
  const [resolvedError, setResolvedError] = useState<string | null>(null);
  const [resolvedLoading, setResolvedLoading] = useState(false);
  const [visibleResolvedCount, setVisibleResolvedCount] = useState(5);
  const [resolvedSearch, setResolvedSearch] = useState("");
  const [resolvedResolutionFilter, setResolvedResolutionFilter] = useState<"all" | Exclude<ShoppingIntent["resolution"], null>>("all");
  const normalizedResolvedSearch = resolvedSearch.trim().toLocaleLowerCase();
  const filteredResolvedItems = resolvedItems?.filter((intent) =>
    (resolvedResolutionFilter === "all" || intent.resolution === resolvedResolutionFilter)
    && intent.productName.toLocaleLowerCase().includes(normalizedResolvedSearch));
  const resolvedRequestId = useRef(0);
  useEffect(() => () => { resolvedRequestId.current += 1; }, []);
  const repeatingProductRef = useRef<string | null>(null);
  const [repeatingProductId, setRepeatingProductId] = useState<string | null>(null);
  const [repeatError, setRepeatError] = useState<string | null>(null);
  const activeExplicitProductIds = new Set(props.intents
    .filter((intent) => intent.state === "active" && intent.origin.kind === "explicit_user")
    .map((intent) => intent.productId));

  async function addResolvedAgain(intent: ShoppingIntent): Promise<void> {
    if (props.busy || repeatingProductRef.current || activeExplicitProductIds.has(intent.productId)) return;
    repeatingProductRef.current = intent.productId;
    setRepeatingProductId(intent.productId);
    setRepeatError(null);
    try {
      await props.onAddProduct(
        intent.productId,
        intent.quantityStatus === "exact" ? intent.quantity ?? undefined : undefined,
      );
    } catch {
      setRepeatError(`Could not add ${intent.productName} again. Retry when Shopping is available.`);
    } finally {
      repeatingProductRef.current = null;
      setRepeatingProductId(null);
    }
  }
  const [productSearch, setProductSearch] = useState("");
  const [visibleProductCount, setVisibleProductCount] = useState(8);
  const [externalSearch, setExternalSearch] = useState<{ query: string; products: ExternalProductCandidate[] } | null>(null);
  const [visibleExternalCount, setVisibleExternalCount] = useState(8);
  const [visibleCompanionCount, setVisibleCompanionCount] = useState(4);
  const [visibleRecentPurchaseCount, setVisibleRecentPurchaseCount] = useState(6);
  const [externalSearching, setExternalSearching] = useState(false);
  const [externalSearchError, setExternalSearchError] = useState<string | null>(null);
  const externalSearchRequest = useRef(0);
  const externalSearchPending = useRef(false);
  useEffect(() => () => { externalSearchRequest.current += 1; }, []);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [addQuantityInput, setAddQuantityInput] = useState("");
  const [addUnit, setAddUnit] = useState<Unit>("piece");
  const [addNoteInput, setAddNoteInput] = useState("");
  async function loadResolved(): Promise<void> {
    const requestId = ++resolvedRequestId.current;
    setResolvedLoading(true);
    setResolvedError(null);
    try {
      const intents = await props.onLoadResolved();
      if (requestId !== resolvedRequestId.current) return;
      setResolvedItems(intents
        .filter((intent) => intent.state === "resolved" && intent.resolution !== null)
        .sort((left, right) => (right.resolvedAt ?? right.updatedAt).localeCompare(left.resolvedAt ?? left.updatedAt)
          || left.id.localeCompare(right.id)));
      setVisibleResolvedCount(5);
    } catch {
      if (requestId !== resolvedRequestId.current) return;
      setResolvedItems(null);
      setResolvedError("Could not load recently resolved Shopping items. Retry to check the latest history.");
    } finally {
      if (requestId === resolvedRequestId.current) setResolvedLoading(false);
    }
  }
  const enteredQuantity = addQuantityInput.trim();
  const parsedQuantity = enteredQuantity ? shoppingQuantity(enteredQuantity) : undefined;
  const invalidQuantity = parsedQuantity === null;
  const trimmedNote = addNoteInput.trim();
  const invalidNote = trimmedNote.length > 1000;
  const hasAddDetails = Boolean(enteredQuantity || addUnit !== "piece" || addNoteInput);
  const detailsVisible = detailsExpanded || hasAddDetails;
  const canAdd = !props.busy && !invalidQuantity && !invalidNote;
  const quantityToAdd = parsedQuantity ? { value: parsedQuantity, unit: addUnit } : undefined;
  const addProduct = (productId: string) => props.onAddProduct(
    productId,
    quantityToAdd,
    trimmedNote || undefined,
  );
  const newProductName = productSearch.trim().replace(/\s+/g, " ");
  const invalidateExternalSearch = () => {
    externalSearchRequest.current += 1;
    externalSearchPending.current = false;
    setVisibleExternalCount(8);
    setExternalSearch(null);
    setExternalSearching(false);
    setExternalSearchError(null);
  };
  const searchExternalProducts = async () => {
    if (externalSearchPending.current || props.busy || newProductName.length < 2 || newProductName.length > 100) return;
    externalSearchPending.current = true;
    const requestId = ++externalSearchRequest.current;
    setExternalSearching(true);
    setExternalSearch(null);
    setVisibleExternalCount(8);
    setExternalSearchError(null);
    try {
      const products = await props.onSearchExternalProducts(newProductName);
      if (requestId === externalSearchRequest.current) setExternalSearch({ query: newProductName, products });
    } catch (reason) {
      if (requestId === externalSearchRequest.current) {
        setExternalSearchError(reason instanceof Error ? reason.message : "Open Food Facts search failed.");
      }
    } finally {
      if (requestId === externalSearchRequest.current) {
        externalSearchPending.current = false;
        setExternalSearching(false);
      }
    }
  };
  const normalizedSearch = newProductName.toLocaleLowerCase();
  const isFullBarcode = /^(?:\d{8}|\d{12,14})$/.test(newProductName.replace(/[\s-]/g, ""));
  const searchCode = isFullBarcode ? catalogCode(newProductName) : undefined;
  const normalizedListFilter = listFilter.trim().toLocaleLowerCase();
  const pantryBalances = recordedPantryBalances(props.pantry, useKitchenDay());
  const filteredIntents = props.intents.filter((intent) => (
    (listSource === "all" || (intent.origin.kind === "explicit_user") === (listSource === "manual"))
    && (!withoutRecordedStock || !pantryBalances.has(intent.productId))
    && (!potentialCoverageOnly || pantryCoverage(intent, pantryBalances.get(intent.productId))?.sufficient === true)
    && (!recordedGapOnly || recordedManualGap(intent, pantryBalances.get(intent.productId)) !== null)
    && (!freshnessReviewOnly || ((pantryBalances.get(intent.productId)?.spoiledLots ?? 0) > 0
      || (pantryBalances.get(intent.productId)?.pendingLabels ?? 0) > 0
      || (pantryBalances.get(intent.productId)?.pastExpiryLots ?? 0) > 0))
    && (!expiringSoonOnly || (pantryBalances.get(intent.productId)?.expiringSoonLots ?? 0) > 0)
    && (!normalizedListFilter
      || intent.productName.toLocaleLowerCase().includes(normalizedListFilter)
      || (typeof intent.origin.note === "string" && intent.origin.note.toLocaleLowerCase().includes(normalizedListFilter)))
  ));
  const visibleIntents = sortAlphabetically
    ? [...filteredIntents].sort((left, right) => left.productName.localeCompare(right.productName) || left.id.localeCompare(right.id))
    : filteredIntents;
  const activeProductIds = new Set(props.intents.map((intent) => intent.productId));
  const productsById = new Map(props.products.map((product) => [product.id, product]));
  const companions = shoppingCompanions(
    activeProductIds,
    new Set(productsById.keys()),
    props.recurringSuggestions,
  );
  const recentPurchaseByProduct = new Map<string, RecentPurchase>();
  const recentPurchases: RecentPurchase[] = [];
  const orderedPrices = [...props.prices].sort((left, right) => (
    Date.parse(right.observedAt) - Date.parse(left.observedAt)
    || right.id.localeCompare(left.id)
  ));
  const receiptPrices = shoppingPrices(orderedPrices, productsById);
  const estimate = showCost ? estimateShoppingCost(visibleIntents, props.intents, receiptPrices) : null;
  for (const price of orderedPrices) {
    const product = productsById.get(price.productId);
    if (!product || isUnresolvedProductId(price.productId)) continue;
    const recent = recentPurchaseByProduct.get(price.productId);
    if (recent) {
      if (!recent.repeatPrice && repeatPurchaseQuantity(price)) recent.repeatPrice = price;
      const basis = comparablePurchaseBasis(recent.price);
      if (!recent.previousComparablePrice && basis !== null
        && basis === comparablePurchaseBasis(price)
        && recent.price.currency === price.currency
        && recent.price.storeName.trim().length > 0
        && recent.price.storeName.trim().toLocaleLowerCase() === price.storeName.trim().toLocaleLowerCase()
        && recent.price.rawText.trim().length > 0
        && recent.price.rawText.trim().toLocaleLowerCase() === price.rawText.trim().toLocaleLowerCase()
        && recent.price.purchaseLineId !== price.purchaseLineId
        && Date.parse(price.observedAt) < Date.parse(recent.price.observedAt)) {
        recent.previousComparablePrice = price;
      }
      continue;
    }
    const purchase: RecentPurchase = {
      price,
      productName: product.displayName,
      active: activeProductIds.has(price.productId),
      repeatPrice: repeatPurchaseQuantity(price) ? price : undefined,
    };
    recentPurchaseByProduct.set(price.productId, purchase);
    recentPurchases.push(purchase);
  }
  const matchingProducts = normalizedSearch
    ? [...props.products]
        .filter((product) => isFullBarcode
          ? !!searchCode && catalogCode(product.barcode) === searchCode
          : product.displayName.toLocaleLowerCase().includes(normalizedSearch)
            || product.barcode?.includes(newProductName))
        .sort((left, right) => left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id))
    : [];
  const visibleProducts = matchingProducts.slice(0, visibleProductCount);
  const exactProductExists = props.products.some(
    (product) => product.displayName.trim().replace(/\s+/g, " ").toLocaleLowerCase() === normalizedSearch,
  );

  if (props.recoveryNeeded || props.ready === false) {
    return (
      <View style={styles.screen}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>Shopping</Text>
          <Text style={styles.note}>{props.recoveryNeeded
            ? props.duplicateAddFailed
              ? "This product is already on the household Shopping list. Keep the existing item and dismiss the rejected addition to review the latest list."
              : props.pendingChanges && props.onRetryQueuedChanges
                ? "A shopping change is queued. Retry it here, or review its details in Kitchen."
                : "Resolve the queued shopping change in Kitchen before submitting another."
            : props.busy ? "Loading current shopping list…" : "Current shopping list is unavailable."}</Text>
          {!props.recoveryNeeded && !props.busy ? <Button label="Refresh shopping list" onPress={props.onRefresh} /> : null}
          {props.recoveryNeeded && props.duplicateAddFailed && props.onKeepExistingItem ? (
            <Button
              label="Keep existing item and continue"
              disabled={props.busy}
              onPress={props.onKeepExistingItem}
            />
          ) : null}
          {props.recoveryNeeded && !props.duplicateAddFailed && Boolean(props.pendingChanges) && props.onRetryQueuedChanges ? (
            <Button
              label={`Retry queued changes · ${props.pendingChanges}`}
              disabled={props.busy}
              onPress={props.onRetryQueuedChanges}
            />
          ) : null}
          {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
          {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
          <Button label="Back to Kitchen" secondary onPress={props.onBack} />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <ScrollView ref={shoppingScrollRef} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.headerRow}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" style={styles.title}>Shopping</Text>
            <Text style={styles.note}>Household list and restock planning</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Back to Kitchen" style={[styles.linkButton, { flexShrink: 0, marginLeft: 8 }]} onPress={props.onBack}>
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

        {props.intents.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Jump to add shopping item"
            style={styles.linkButton}
            onPress={() => shoppingScrollRef.current?.scrollTo({
              y: Math.max(0, addItemTop.current - styles.content.paddingTop),
              animated: true,
            })}
          >
            <Text style={styles.link}>Jump to add item ↓</Text>
          </Pressable>
        ) : null}

        <View style={[styles.correctionRow, { flexWrap: "wrap", alignItems: "center" }]}>
          <Text style={styles.sectionTitle}>Shopping list</Text>
          {props.intents.length > 0 ? (
            <SmallButton label={showCost ? "Hide shopping cost estimate" : "Estimate shopping cost"}
              text={showCost ? "Hide estimate" : "Estimate cost"} onPress={() => setShowCost(!showCost)} />
          ) : null}
        </View>
        {props.intents.length === 0 ? <Text style={styles.empty}>The household shopping list is empty.</Text> : null}
        {props.intents.length > 0 ? (
          <Button
            label={listFilterExpanded ? "Hide shopping list filter" : "Filter shopping list"}
            secondary
            disabled={props.busy}
            onPress={() => {
              if (listFilterExpanded) {
                setListFilter("");
                setListSource("all");
                setPantryReviewExpanded(false);
                setWithoutRecordedStock(false);
                setPotentialCoverageOnly(false);
                setRecordedGapOnly(false);
                setFreshnessReviewOnly(false);
                setExpiringSoonOnly(false);
              }
              setListFilterExpanded(!listFilterExpanded);
            }}
          />
        ) : null}
        {props.intents.length > 0 && listFilterExpanded ? (
          <>
            <TextInput
              accessibilityLabel="Filter shopping list"
              placeholder="Find an item or note in your list"
              value={listFilter}
              onChangeText={setListFilter}
              autoCorrect={false}
              editable={!props.busy}
              style={styles.productSearch}
            />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {([
                { value: "all", label: "All sources" },
                { value: "manual", label: "Household additions" },
                { value: "automatic", label: "Automatic items" },
              ] as const).map((option) => (
                <Pressable
                  key={option.value}
                  accessibilityRole="button"
                  accessibilityLabel={`Show ${option.label.toLowerCase()}`}
                  accessibilityState={{ selected: listSource === option.value, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => setListSource(option.value)}
                  style={[styles.choiceButton, listSource === option.value && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>{option.label}</Text>
                </Pressable>
              ))}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={pantryReviewExpanded ? "Hide pantry review filters" : "Show pantry review filters"}
              accessibilityState={{ expanded: pantryReviewExpanded, disabled: props.busy }}
              disabled={props.busy}
              onPress={() => setPantryReviewExpanded((expanded) => !expanded)}
              style={styles.choiceButton}
            >
              <Text style={styles.strong}>
                {pantryReviewExpanded ? "Pantry review filters ▴" : "Pantry review filters ▾"}
                {pantryReviewSelected ? " · 1 selected" : ""}
              </Text>
            </Pressable>
            {pantryReviewExpanded ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show only items without recorded pantry stock"
                  accessibilityState={{ selected: withoutRecordedStock, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => {
                    setWithoutRecordedStock((enabled) => !enabled);
                    setPotentialCoverageOnly(false);
                    setRecordedGapOnly(false);
                    setFreshnessReviewOnly(false);
                    setExpiringSoonOnly(false);
                  }}
                  style={[styles.choiceButton, withoutRecordedStock && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>Without recorded pantry stock</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show items potentially covered by pantry stock"
                  accessibilityState={{ selected: potentialCoverageOnly, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => {
                    setPotentialCoverageOnly((enabled) => !enabled);
                    setWithoutRecordedStock(false);
                    setRecordedGapOnly(false);
                    setFreshnessReviewOnly(false);
                    setExpiringSoonOnly(false);
                  }}
                  style={[styles.choiceButton, potentialCoverageOnly && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>Review possible pantry coverage</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show household shopping requests with a recorded pantry gap"
                  accessibilityState={{ selected: recordedGapOnly, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => {
                    setRecordedGapOnly((enabled) => !enabled);
                    setWithoutRecordedStock(false);
                    setPotentialCoverageOnly(false);
                    setFreshnessReviewOnly(false);
                    setExpiringSoonOnly(false);
                  }}
                  style={[styles.choiceButton, recordedGapOnly && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>Review recorded shopping gaps</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show items with spoiled or expired pantry lots"
                  accessibilityState={{ selected: freshnessReviewOnly, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => {
                    setFreshnessReviewOnly((enabled) => !enabled);
                    setWithoutRecordedStock(false);
                    setPotentialCoverageOnly(false);
                    setRecordedGapOnly(false);
                    setExpiringSoonOnly(false);
                  }}
                  style={[styles.choiceButton, freshnessReviewOnly && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>Review pantry freshness</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show items with pantry lots expiring within 7 days"
                  accessibilityState={{ selected: expiringSoonOnly, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => {
                    setExpiringSoonOnly((enabled) => !enabled);
                    setWithoutRecordedStock(false);
                    setPotentialCoverageOnly(false);
                    setRecordedGapOnly(false);
                    setFreshnessReviewOnly(false);
                  }}
                  style={[styles.choiceButton, expiringSoonOnly && styles.choiceButtonSelected]}
                >
                  <Text style={styles.strong}>Review upcoming pantry expiry</Text>
                </Pressable>
              </>
            ) : null}
          </>
        ) : null}
        {props.intents.length > 1 ? (
          <Button
            label={sortAlphabetically ? "Use shopping list order" : "Sort shopping A–Z"}
            secondary
            disabled={props.busy}
            onPress={() => setSortAlphabetically(!sortAlphabetically)}
          />
        ) : null}
        {normalizedListFilter || listSource !== "all" || withoutRecordedStock || potentialCoverageOnly || recordedGapOnly || freshnessReviewOnly || expiringSoonOnly ? (
          <>
            <Text style={styles.note}>Showing {filteredIntents.length} of {props.intents.length} shopping items</Text>
            <Button
              label="Clear shopping list filter"
              secondary
              disabled={props.busy}
              onPress={() => {
                setListFilter("");
                setListSource("all");
                setWithoutRecordedStock(false);
                setPotentialCoverageOnly(false);
                setRecordedGapOnly(false);
                setFreshnessReviewOnly(false);
                setExpiringSoonOnly(false);
              }}
            />
          </>
        ) : null}
        {(normalizedListFilter || listSource !== "all" || withoutRecordedStock || potentialCoverageOnly || recordedGapOnly || freshnessReviewOnly || expiringSoonOnly) && filteredIntents.length === 0 ? (
          <Text style={styles.empty}>No shopping items match this filter.</Text>
        ) : null}
        {estimate && estimate.lines.size > 0 ? (
          <View style={styles.card}>
            <Text accessibilityLiveRegion="polite" style={styles.strong}>{estimate.total === null
              ? "No estimate available"
              : `${estimate.priced === estimate.lines.size ? "Estimated total" : "Estimated subtotal"} · ${euro(estimate.total)}`}</Text>
            <Text style={styles.note}>{estimate.priced} of {estimate.lines.size} visible {estimate.lines.size === 1 ? "item" : "items"} priced</Text>
            <Text style={styles.note}>Uses requested quantities and the latest paid prices in loaded receipts. Store prices may differ.</Text>
          </View>
        ) : null}
        {visibleIntents.map((intent) => (
          <ShoppingIntentCard
            key={intent.id}
            intent={intent}
            lastPaid={receiptPrices.latest.get(intent.productId)}
            cost={estimate?.lines.get(intent.id)}
            pantryBalance={pantryBalances.get(intent.productId)}
            currentMemberId={props.currentMemberId}
            busy={props.busy}
            onResolve={props.onResolve}
            onEdit={props.onEdit}
          />
        ))}
        <Button label="Refresh shopping" secondary disabled={props.busy} onPress={props.onRefresh} />

        <Button
          label={resolvedExpanded ? "Hide recently resolved Shopping" : "Show recently resolved Shopping"}
          secondary
          onPress={() => {
            if (resolvedExpanded) {
              resolvedRequestId.current += 1;
              setResolvedExpanded(false);
              setResolvedLoading(false);
            } else {
              setResolvedExpanded(true);
              void loadResolved();
            }
          }}
        />
        {resolvedExpanded ? (
          <View style={styles.card}>
            <Text style={styles.strong}>Recently resolved Shopping</Text>
            <Text style={styles.note}>Shopping list decisions only. Marking bought does not record a purchase or change pantry stock.</Text>
            {resolvedLoading ? <Text style={styles.note}>Loading resolved Shopping items…</Text> : null}
            {resolvedError ? <Text style={styles.error}>{resolvedError}</Text> : null}
            {repeatError ? <Text accessibilityRole="alert" style={styles.error}>{repeatError}</Text> : null}
            {!resolvedLoading && !resolvedError && resolvedItems?.length === 0 ? (
              <Text style={styles.note}>No resolved Shopping items yet.</Text>
            ) : null}
            {!resolvedLoading && !resolvedError && (resolvedItems?.length ?? 0) > 0 ? (
              <>
                <TextInput
                  accessibilityLabel="Search resolved Shopping history"
                  placeholder="Search resolved products"
                  value={resolvedSearch}
                  onChangeText={(text) => {
                    setResolvedSearch(text);
                    setVisibleResolvedCount(5);
                  }}
                  style={styles.productSearch}
                />
                <Text style={styles.note}>Filter resolved Shopping by status</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {(["all", "completed", "no_longer_needed", "dismissed"] as const).map((filter) => {
                    const label = filter === "all" ? "All statuses" : resolvedShoppingLabel(filter);
                    return (
                      <Pressable
                        key={filter}
                        accessibilityRole="button"
                        accessibilityLabel={`Filter resolved Shopping: ${label}`}
                        accessibilityState={{ selected: resolvedResolutionFilter === filter }}
                        onPress={() => {
                          setResolvedResolutionFilter(filter);
                          setVisibleResolvedCount(5);
                        }}
                        style={[styles.choiceButton, resolvedResolutionFilter === filter && styles.choiceButtonSelected,
                          { minWidth: 130, flexGrow: 1, alignItems: "center" }]}
                      >
                        <Text style={styles.strong}>{label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
                {normalizedResolvedSearch || resolvedResolutionFilter !== "all" ? (
                  <Button label="Clear resolved Shopping filters" secondary onPress={() => {
                    setResolvedSearch("");
                    setResolvedResolutionFilter("all");
                    setVisibleResolvedCount(5);
                  }} />
                ) : null}
                <Text style={styles.note}>
                  Showing {Math.min(visibleResolvedCount, filteredResolvedItems?.length ?? 0)} of {filteredResolvedItems?.length ?? 0} matching resolved items
                </Text>
                {filteredResolvedItems?.length === 0 ? (
                  <Text style={styles.note}>No resolved Shopping items match these filters.</Text>
                ) : null}
              </>
            ) : null}
            {!resolvedLoading && !resolvedError && filteredResolvedItems?.slice(0, visibleResolvedCount).map((intent) => (
              <View key={intent.id} style={styles.card}>
                <Text style={styles.strong}>{intent.productName}</Text>
                <Text style={styles.note}>
                  {resolvedShoppingLabel(intent.resolution)} · {intent.resolvedAt?.slice(0, 10) ?? "Date unavailable"}
                  {intent.resolvedByMemberId === props.currentMemberId ? " · by you" : " · by another household member"}
                </Text>
                <Text style={styles.note}>
                  {intent.quantity ? quantity(intent.quantity.value, intent.quantity.unit) : "Quantity not set"}
                  {` · Source: ${shoppingOriginLabel(intent.origin.kind)}`}
                </Text>
                {intent.quantityStatus !== "exact" ? (
                  <Text style={styles.note}>Historical quantity was uncertain. A new request will need its quantity set.</Text>
                ) : null}
                <Button
                  label={activeExplicitProductIds.has(intent.productId)
                    ? `${intent.productName} already on Shopping`
                    : `Add ${intent.productName} to Shopping again`}
                  secondary
                  disabled={props.busy || repeatingProductId !== null || activeExplicitProductIds.has(intent.productId)}
                  onPress={() => void addResolvedAgain(intent)}
                />
              </View>
            ))}
            {!resolvedLoading && !resolvedError && (filteredResolvedItems?.length ?? 0) > visibleResolvedCount ? (
              <Button label="Show more resolved Shopping items" secondary onPress={() => setVisibleResolvedCount((count) => count + 5)} />
            ) : null}
            <Button label="Refresh resolved Shopping history" secondary disabled={resolvedLoading} onPress={() => void loadResolved()} />
          </View>
        ) : null}

        <Text
          style={styles.sectionTitle}
          onLayout={(event) => { addItemTop.current = event.nativeEvent.layout.y; }}
        >Add item</Text>
        <TextInput
          accessibilityLabel="Shopping product search"
          placeholder="Find by product name or barcode"
          value={productSearch}
          onChangeText={(text) => {
            invalidateExternalSearch();
            setProductSearch(text);
            setVisibleProductCount(8);
            setScanError(null);
          }}
          autoCorrect={false}
          editable={!props.busy}
          style={styles.productSearch}
        />
        <Button
          label="Scan product barcode"
          secondary
          disabled={props.busy}
          onPress={() => {
            setScanError(null);
            setScannerOpen(true);
          }}
        />
        {scannerOpen ? (
          <BarcodeScanner
            active
            onClose={() => setScannerOpen(false)}
            onScanned={({ value, barcodeType }) => {
              try {
                const barcode = globalGtin(value, barcodeType);
                invalidateExternalSearch();
                setProductSearch(barcode);
                setVisibleProductCount(8);
                setScanError(null);
              } catch (reason) {
                setScanError(reason instanceof Error ? reason.message : "Unable to read scanned barcode.");
              }
            }}
          />
        ) : null}
        {scanError ? <Text accessibilityRole="alert" style={styles.error}>{scanError}</Text> : null}
        {productSearch ? (
          <Button label="Clear product search" secondary disabled={props.busy} onPress={() => {
            invalidateExternalSearch();
            setProductSearch("");
            setVisibleProductCount(8);
          }} />
        ) : null}
        {!hasAddDetails ? (
          <Button
            label={detailsExpanded ? "Hide optional details" : "Set optional details"}
            secondary
            disabled={props.busy}
            onPress={() => setDetailsExpanded(!detailsExpanded)}
          />
        ) : null}
        {detailsVisible ? (
          <>
            <Text style={styles.note}>Optional details apply to each Add button below, including recurring suggestions, until changed or cleared.</Text>
            <Text style={styles.strong}>Quantity (optional)</Text>
            <TextInput
              accessibilityLabel="Shopping item quantity"
              keyboardType="decimal-pad"
              placeholder="For example 2 or 1,5"
              value={addQuantityInput}
              onChangeText={setAddQuantityInput}
              editable={!props.busy}
              style={styles.productSearch}
            />
            <Text style={styles.note}>Unit (used when quantity is entered)</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {shoppingUnits.map((unit) => (
                <Pressable
                  key={unit}
                  accessibilityRole="button"
                  accessibilityLabel={`Shopping quantity unit ${unit}`}
                  accessibilityState={{ selected: addUnit === unit, disabled: props.busy }}
                  disabled={props.busy}
                  onPress={() => setAddUnit(unit)}
                  style={[styles.choiceButton, addUnit === unit && styles.choiceButtonSelected, { minWidth: 72, flexGrow: 1, alignItems: "center" }]}
                >
                  <Text style={styles.strong}>{unit}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.strong}>Note (optional)</Text>
            <TextInput
              accessibilityLabel="Shopping item note"
              placeholder="Details for this item"
              multiline
              value={addNoteInput}
              onChangeText={setAddNoteInput}
              editable={!props.busy}
              style={[styles.productSearch, { minHeight: 72, textAlignVertical: "top" }]}
            />
            {invalidQuantity ? <Text accessibilityRole="alert" style={styles.error}>Enter a positive quantity, such as 2 or 1,5.</Text> : null}
            {invalidNote ? <Text accessibilityRole="alert" style={styles.error}>Note must be 1,000 characters or fewer.</Text> : null}
            <Button
              label="Clear item details"
              secondary
              disabled={props.busy || !hasAddDetails}
              onPress={() => {
                setAddQuantityInput("");
                setAddUnit("piece");
                setAddNoteInput("");
              }}
            />
          </>
        ) : null}
        {!normalizedSearch ? <Text style={styles.empty}>Search known household products to add one.</Text> : null}
        {normalizedSearch && matchingProducts.length === 0 ? (
          <Text style={styles.empty}>{isFullBarcode
            ? searchCode ? "No matching household barcode. Search Open Food Facts or enter a product name."
              : "Invalid or retailer-local barcode. Enter the product name instead."
            : "No matching household product."}</Text>
        ) : null}
        {searchCode && matchingProducts.length === 0 ? (
          <>
            <Button
              label={`Find and add barcode ${newProductName}`}
              disabled={!canAdd}
              onPress={() => props.onFindAndAddBarcode(newProductName, quantityToAdd, trimmedNote || undefined)}
            />
            <Button
              label={`Find product by barcode ${newProductName}`}
              secondary
              disabled={props.busy}
              onPress={() => props.onFindBarcode(newProductName)}
            />
          </>
        ) : null}
        {!isFullBarcode && newProductName.length >= 2 ? (
          <Button
            label="Search Open Food Facts by name"
            secondary
            disabled={props.busy || externalSearching || newProductName.length > 100}
            onPress={() => void searchExternalProducts()}
          />
        ) : null}
        {externalSearching ? <Text style={styles.note}>Searching Open Food Facts…</Text> : null}
        {externalSearchError ? <Text accessibilityRole="alert" style={styles.error}>{externalSearchError}</Text> : null}
        {externalSearch?.query === newProductName && externalSearch.products.length === 0 ? (
          <Text style={styles.empty}>No Open Food Facts products found. Try another name.</Text>
        ) : null}
        {normalizedSearch && !isFullBarcode && !exactProductExists && newProductName.length > 150 ? (
          <Text accessibilityRole="alert" style={styles.error}>Product name must be 150 characters or fewer.</Text>
        ) : null}
        {normalizedSearch && !isFullBarcode && !exactProductExists && newProductName.length <= 150 ? (
          <>
            <Button
              label={`Create and add ${newProductName}`}
              disabled={!canAdd}
              onPress={() => props.onCreateAndAddProduct(newProductName, quantityToAdd, trimmedNote || undefined)}
            />
            <Button
              label={`Create household product ${newProductName}`}
              secondary
              disabled={props.busy}
              onPress={() => props.onCreateProduct(newProductName)}
            />
          </>
        ) : null}
        {visibleProducts.map((product) => {
          const active = activeProductIds.has(product.id);
          return (
            <View style={styles.card} key={product.id}>
              <Text style={styles.itemName}>{product.displayName}</Text>
              {product.barcode ? <Text style={styles.note}>Barcode · {product.barcode}</Text> : null}
              <Button
                label={active ? `${product.displayName} already on shopping list` : `Add ${product.displayName}`}
                secondary
                disabled={!canAdd || active}
                onPress={() => addProduct(product.id)}
              />
            </View>
          );
        })}
        {matchingProducts.length > 8 ? (
          <Text style={styles.note}>Showing {visibleProducts.length} of {matchingProducts.length} matching household products</Text>
        ) : null}
        {matchingProducts.length > visibleProductCount ? (
          <Button
            label="Show more matching products"
            secondary
            disabled={props.busy}
            onPress={() => setVisibleProductCount((count) => count + 8)}
          />
        ) : null}

        {externalSearch?.query === newProductName && externalSearch.products.length > 0 ? (
          <Text style={styles.sectionTitle}>Open Food Facts matches</Text>
        ) : null}
        {externalSearch?.query === newProductName ? externalSearch.products.slice(0, visibleExternalCount).map((candidate) => {
          const knownProduct = props.products.find((product) => catalogCode(product.barcode) === candidate.barcode);
          const alreadyAdded = knownProduct ? activeProductIds.has(knownProduct.id) : false;
          return (
            <View style={styles.card} key={candidate.barcode}>
              <Text style={styles.itemName}>{candidate.displayName}</Text>
              <Text style={styles.note}>{[candidate.brand, candidate.quantityText].filter(Boolean).join(" · ")}</Text>
              <Text style={styles.note}>Barcode · {candidate.barcode}</Text>
              {knownProduct ? <Text style={styles.note}>In household catalog · {knownProduct.displayName}</Text> : null}
              <Button
                label={alreadyAdded
                  ? `${candidate.displayName} already on shopping list`
                  : knownProduct
                    ? `Add ${knownProduct.displayName} from household catalog`
                    : `Import and add ${candidate.displayName} (${candidate.barcode})`}
                disabled={!canAdd || alreadyAdded}
                onPress={() => knownProduct
                  ? addProduct(knownProduct.id)
                  : props.onFindAndAddBarcode(candidate.barcode, quantityToAdd, trimmedNote || undefined)}
              />
              {knownProduct ? null : (
                <Button
                  label={`Import ${candidate.displayName} (${candidate.barcode}) to household`}
                  secondary
                  disabled={props.busy}
                  onPress={() => props.onFindBarcode(candidate.barcode)}
                />
              )}
            </View>
          );
        }) : null}
        {externalSearch?.query === newProductName && externalSearch.products.length > 8 ? (
          <Text style={styles.note}>Showing {Math.min(visibleExternalCount, externalSearch.products.length)} of {externalSearch.products.length} Open Food Facts matches</Text>
        ) : null}
        {externalSearch?.query === newProductName && externalSearch.products.length > visibleExternalCount ? (
          <Button
            label="Show more Open Food Facts matches"
            secondary
            disabled={props.busy}
            onPress={() => setVisibleExternalCount((count) => count + 8)}
          />
        ) : null}

        <Text style={styles.sectionTitle}>Recent purchases</Text>
        {recentPurchases.length === 0 ? <Text style={styles.empty}>No recent purchase history to show.</Text> : null}
        {recentPurchases.slice(0, visibleRecentPurchaseCount).map((purchase) => {
          const unitPrice = normalizedUnitPrice(purchase.price);
          const previousUnitPrice = purchase.previousComparablePrice
            ? normalizedUnitPrice(purchase.previousComparablePrice) : null;
          const repeatQuantity = purchase.repeatPrice ? repeatPurchaseQuantity(purchase.repeatPrice) : null;
          const repeatSourceDate = purchase.repeatPrice?.id === purchase.price.id
            ? "" : ` from ${purchase.repeatPrice?.observedAt.slice(0, 10)}`;
          return (
            <View style={styles.card} key={purchase.price.id}>
              <Text style={styles.itemName}>{purchase.productName}</Text>
              <Text style={styles.note}>
                {purchase.price.storeName} · {purchase.price.rawText || purchase.price.displayName} · {purchase.price.observedAt.slice(0, 10)}
              </Text>
              <Text style={styles.note}>Paid · {euro(purchase.price.paidMinor)} · {priceBasisLabel(purchase.price)}</Text>
              {unitPrice ? <Text style={styles.note}>Unit price · {unitPriceLabel(unitPrice)}</Text> : null}
              {purchase.previousComparablePrice ? (
                <Text style={styles.note}>
                  Previous comparable at {purchase.price.storeName} · {euro(purchase.previousComparablePrice.paidMinor)}
                  {previousUnitPrice ? ` for ${priceBasisLabel(purchase.previousComparablePrice)}` : ""}
                  {` (${purchase.previousComparablePrice.observedAt.slice(0, 10)}) · `}
                  {unitPrice && previousUnitPrice
                    ? `${unitPriceLabel(previousUnitPrice)} · ${unitPriceChangeLabel(unitPrice, previousUnitPrice)}`
                    : paidPriceChangeLabel(purchase.price.paidMinor, purchase.previousComparablePrice.paidMinor)}
                </Text>
              ) : null}
              <Button
                label={purchase.active
                  ? `${purchase.productName} already on shopping list`
                  : `Add ${purchase.productName} from recent purchase`}
                secondary
                disabled={!canAdd || purchase.active}
                onPress={() => addProduct(purchase.price.productId)}
              />
              {repeatQuantity && !purchase.active ? (
                <Button
                  label={`Add ${purchase.productName} · repeat ${quantity(repeatQuantity.value, repeatQuantity.unit)}${repeatSourceDate}`}
                  secondary
                  disabled={props.busy || invalidNote}
                  onPress={() => props.onAddProduct(purchase.price.productId, repeatQuantity, trimmedNote || undefined)}
                />
              ) : null}
            </View>
          );
        })}
        {recentPurchases.length > visibleRecentPurchaseCount ? (
          <Button
            label="Show more recent purchases"
            secondary
            disabled={props.busy}
            onPress={() => setVisibleRecentPurchaseCount((count) => count + 6)}
          />
        ) : null}

        {companions.length > 0 ? (
          <Text style={styles.sectionTitle}>Frequently bought together</Text>
        ) : null}
        {companions.slice(0, visibleCompanionCount).map((companion) => (
          <View style={styles.card} key={companion.productId}>
            <Text style={styles.itemName}>{companion.productName}</Text>
            <Text style={styles.note}>
              Bought with {companion.boughtWithName} in {companion.pairSessionCount} of {companion.sourceSessionCount} confirmed shopping sessions
            </Text>
            <Button
              label={`Add ${companion.productName} from purchase history`}
              secondary
              disabled={!canAdd}
              onPress={() => addProduct(companion.productId)}
            />
          </View>
        ))}
        {companions.length > visibleCompanionCount ? (
          <Button
            label="Show more frequently bought together"
            secondary
            disabled={props.busy}
            onPress={() => setVisibleCompanionCount((count) => count + 4)}
          />
        ) : null}

        <Text style={styles.sectionTitle}>Recurring suggestions</Text>
        {props.recurringSuggestions.length === 0 ? <Text style={styles.empty}>No recurring purchase suggestions yet.</Text> : null}
        {props.recurringSuggestions.map((suggestion) => {
          const active = activeProductIds.has(suggestion.productId) || suggestion.activeShoppingIntentIds.length > 0;
          return (
            <View style={styles.card} key={suggestion.productId}>
              <Text style={styles.itemName}>{suggestion.productName}</Text>
              <Text style={styles.strong}>{recurringTimingLabel(suggestion.evidence.timingStatus)}</Text>
              <Text style={styles.note}>
                Evidence · {suggestion.evidence.shoppingSessionCount} confirmed shopping sessions
              </Text>
              <Text style={styles.note}>Last purchase · {suggestion.evidence.lastPurchasedAt.slice(0, 10)}</Text>
              {suggestion.evidence.typicalIntervalDays === null ? null : (
                <Text style={styles.note}>Typical interval · {suggestion.evidence.typicalIntervalDays} days</Text>
              )}
              <Button
                label={active ? `${suggestion.productName} already on shopping list` : `Add ${suggestion.productName} from recurring suggestion`}
                secondary
                disabled={!canAdd || active}
                onPress={() => addProduct(suggestion.productId)}
              />
            </View>
          );
        })}

        <Text style={styles.sectionTitle}>Minimums</Text>
        {editors.length === 0 ? <Text style={styles.empty}>Add pantry stock before setting a restock minimum.</Text> : null}
        {editors.map((editor) => (
          <RuleEditor
            key={`${editor.key}:${editor.rule ? "persisted" : "draft"}`}
            editor={editor}
            busy={props.busy}
            onSave={props.onSave}
            onRemove={props.onRemove}
          />
        ))}
      </ScrollView>
    </View>
  );
}
