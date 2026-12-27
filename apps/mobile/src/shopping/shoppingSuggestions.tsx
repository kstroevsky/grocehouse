import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProductOption, RecurringShoppingSuggestion } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";

function recurringTimingLabel(status: RecurringShoppingSuggestion["evidence"]["timingStatus"]): string {
  if (status === "due") return "Due based on purchase history";
  if (status === "upcoming") return "Upcoming based on purchase history";
  return "Needs more interval history";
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
  products: ReadonlyMap<string, ProductOption>,
  recurringSuggestions: readonly RecurringShoppingSuggestion[],
): ShoppingCompanion[] {
  const companions = new Map<string, ShoppingCompanion>();
  for (const suggestion of recurringSuggestions) {
    if (!activeProductIds.has(suggestion.productId)) continue;
    for (const pair of suggestion.evidence.coPurchases) {
      if (pair.pairSessionCount < 2 || activeProductIds.has(pair.productId) || !products.has(pair.productId)) {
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

const modes = [
  ["all", "All", "Show all shopping suggestions"],
  ["due", "Due only", "Show due suggestions only"],
  ["hidden", "Hide", "Hide shopping suggestions"],
] as const;

export function ShoppingSuggestions({ suggestions, activeProductIds, products, busy, canAdd, addProduct }: {
  suggestions: readonly RecurringShoppingSuggestion[];
  activeProductIds: ReadonlySet<string>;
  products: ReadonlyMap<string, ProductOption>;
  busy: boolean;
  canAdd: boolean;
  addProduct(productId: string): void;
}) {
  const [mode, setMode] = useState<typeof modes[number][0]>("all");
  const [visibleCompanionCount, setVisibleCompanionCount] = useState(4);
  const listed = (suggestion: RecurringShoppingSuggestion) =>
    activeProductIds.has(suggestion.productId) || suggestion.activeShoppingIntentIds.length > 0;
  const recurring = mode === "hidden" ? [] : mode === "all" ? suggestions
    : suggestions.filter(item => item.evidence.timingStatus === "due" && !listed(item));
  const companions = mode === "all" ? shoppingCompanions(activeProductIds, products, suggestions) : [];

  return (
    <>
      {suggestions.length > 0 || mode !== "all" ? (
        <View style={styles.card}>
          <Text style={styles.strong}>Shopping suggestions</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {modes.map(([value, title, label]) => (
              <Pressable key={value} accessibilityRole="button" accessibilityLabel={label}
                accessibilityState={{ selected: mode === value, disabled: busy }} disabled={busy}
                onPress={() => setMode(value)} style={[styles.choiceButton, mode === value && styles.choiceButtonSelected]}>
                <Text style={styles.strong}>{title}</Text>
              </Pressable>
            ))}
          </View>
          {mode === "due" ? <Text style={styles.note}>Due dates come from past purchases. Check your pantry before adding.</Text> : null}
        </View>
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
          disabled={busy}
          onPress={() => setVisibleCompanionCount((count) => count + 4)}
        />
      ) : null}

      {mode !== "hidden" ? <Text style={styles.sectionTitle}>Recurring suggestions</Text> : null}
      {mode !== "hidden" && recurring.length === 0 ? (
        <Text style={styles.empty}>{mode === "due" ? "No due suggestions outside your list." : "No recurring purchase suggestions yet."}</Text>
      ) : null}
      {recurring.map((suggestion) => {
        const active = listed(suggestion);
        return (
          <View style={styles.card} key={suggestion.productId}>
            <Text style={styles.itemName}>{suggestion.productName}</Text>
            <Text style={styles.strong}>{recurringTimingLabel(suggestion.evidence.timingStatus)}</Text>
            <Text style={styles.note}>
              Evidence · {suggestion.evidence.shoppingSessionCount} confirmed shopping sessions
            </Text>
            {suggestion.evidence.nextExpectedAt && suggestion.evidence.asOf ? (
              <Text style={styles.note}>Expected around {suggestion.evidence.nextExpectedAt.slice(0, 10)} · assessed {suggestion.evidence.asOf.slice(0, 10)} UTC</Text>
            ) : null}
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
    </>
  );
}
