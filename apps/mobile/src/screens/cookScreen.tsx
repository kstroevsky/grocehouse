import { useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import type { PantryItem, PreparedDishSummary, RecipeCookInput, RecipePreview, RecipeSummary } from "../api";
import { Button, SmallButton } from "../ui/appControls";
import { quantity } from "../ui/displayFormatting";
import { styles } from "../ui/appStyles";

export interface CookRecipeDraft {
  name: string;
  servings: number;
  productId: string;
  quantity: number;
  unit: PantryItem["unit"];
}

interface CookScreenProps {
  pantry: PantryItem[];
  recipes: RecipeSummary[];
  preparedDishes: PreparedDishSummary[];
  preview: RecipePreview | null;
  selectedRecipeId: string | null;
  busy: boolean;
  message: string | null;
  error: string | null;
  onSaveRecipe(recipe: CookRecipeDraft): void;
  onPreviewRecipe(recipe: RecipeSummary): void;
  onCookRecipe(preview: RecipePreview, inputs: RecipeCookInput[]): void;
  onEatPreparedDish(dish: PreparedDishSummary, quantity: number): void;
  onClosePreparedDish(dish: PreparedDishSummary): void;
  onBack(): void;
}

const EPSILON = 1e-9;

function positiveNumber(value: string): number | null {
  const parsed = Number(value.replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function deriveCookInputs(preview: RecipePreview, pantry: PantryItem[]): RecipeCookInput[] | null {
  if (preview.availability.issues.length > 0) return null;
  const pantryByLot = new Map(pantry.map((item) => [item.lotId, item]));
  const deductionsByLot = new Map<string, number>();
  const inputs: RecipeCookInput[] = [];

  for (const demand of preview.availability.demands) {
    if (demand.missing === null || demand.missing.value > EPSILON) return null;
    let needed = demand.required.value;

    for (const candidate of demand.candidateLots) {
      if (needed <= EPSILON) break;
      const pantryItem = pantryByLot.get(candidate.lotId);
      const converted = candidate.conversion.output;
      if (!pantryItem || !converted || converted.value <= EPSILON || candidate.remaining.value <= EPSILON) continue;
      if (pantryItem.unit !== candidate.remaining.unit || converted.unit !== demand.required.unit) return null;

      const allocatedOutput = Math.min(needed, converted.value);
      const inputQuantity = allocatedOutput * candidate.remaining.value / converted.value;
      const lotDeduction = (deductionsByLot.get(candidate.lotId) ?? 0) + inputQuantity;
      if (lotDeduction - pantryItem.remaining > EPSILON) return null;
      deductionsByLot.set(candidate.lotId, lotDeduction);
      inputs.push({
        ingredientPath: [...demand.ingredientPath],
        lotId: candidate.lotId,
        expectedRemaining: pantryItem.remaining,
        quantity: inputQuantity,
        unit: pantryItem.unit,
      });
      needed -= allocatedOutput;
    }

    if (needed > EPSILON) return null;
  }

  return inputs.length > 0 ? inputs : null;
}

export function CookScreen(props: CookScreenProps) {
  const pantryProducts = [...new Map(props.pantry.map((item) => [item.productId, item])).values()];
  const [recipeName, setRecipeName] = useState("Pantry recipe");
  const [servingsInput, setServingsInput] = useState("1");
  const [quantityInput, setQuantityInput] = useState("1");
  const [selectedProductId, setSelectedProductId] = useState("");
  const [mealQuantityInputs, setMealQuantityInputs] = useState<Record<string, string>>({});
  const selectedProduct = pantryProducts.find((item) => item.productId === selectedProductId) ?? pantryProducts[0];
  const servings = positiveNumber(servingsInput);
  const ingredientQuantity = positiveNumber(quantityInput);
  const canSave = Boolean(recipeName.trim() && servings && ingredientQuantity && selectedProduct);
  const pantryNameByProduct = new Map(pantryProducts.map((item) => [item.productId, item.displayName]));
  const pantryByLot = new Map(props.pantry.map((item) => [item.lotId, item]));
  const cookInputs = props.preview ? deriveCookInputs(props.preview, props.pantry) : null;
  const activePreparedDishes = props.preparedDishes.filter((dish) => dish.active);

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Cook</Text>
        <Text style={styles.subtitle}>Save a recipe and preview it against current pantry stock.</Text>

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

        <Text style={styles.sectionTitle}>Active dishes</Text>
        {activePreparedDishes.length === 0 ? <Text style={styles.empty}>No active prepared dishes.</Text> : null}
        {activePreparedDishes.map((dish) => {
          const mealQuantity = positiveNumber(mealQuantityInputs[dish.preparationId] ?? "");
          const canRecordMeal = mealQuantity !== null && mealQuantity - dish.remaining <= EPSILON;
          return (
            <View style={styles.card} key={dish.preparationId}>
              <Text style={styles.strong}>{dish.outputProductName}</Text>
              <Text style={styles.note}>
                Prepared {quantity(dish.outputQuantity, dish.unit)} · {quantity(dish.remaining, dish.unit)} remaining
              </Text>
              <Text style={styles.note}>Recipe · {dish.recipeName}</Text>
              <View style={styles.correctionRow}>
                <TextInput
                  accessibilityLabel={`Eaten amount for ${dish.outputProductName}`}
                  style={styles.correctionInput}
                  value={mealQuantityInputs[dish.preparationId] ?? ""}
                  onChangeText={(value) => setMealQuantityInputs((current) => ({
                    ...current,
                    [dish.preparationId]: value,
                  }))}
                  editable={!props.busy}
                  keyboardType="decimal-pad"
                  placeholder="Amount"
                />
                <Text style={styles.label}>{dish.unit}</Text>
                <SmallButton
                  label={`Record eaten amount for ${dish.outputProductName}`}
                  text="Record eaten"
                  disabled={props.busy || !canRecordMeal}
                  onPress={() => {
                    if (mealQuantity !== null) props.onEatPreparedDish(dish, mealQuantity);
                  }}
                />
                <SmallButton
                  label={`Close ${dish.outputProductName} and discard remainder`}
                  text="Close remainder"
                  disabled={props.busy}
                  onPress={() => props.onClosePreparedDish(dish)}
                />
              </View>
              {mealQuantity !== null && mealQuantity - dish.remaining > EPSILON ? (
                <Text style={styles.warningText}>Eaten amount cannot exceed the remaining dish.</Text>
              ) : null}
            </View>
          );
        })}

        <Text style={styles.sectionTitle}>Saved recipes</Text>
        {props.recipes.length === 0 ? <Text style={styles.empty}>No saved recipes yet.</Text> : null}
        {props.recipes.map((recipe) => (
          <Button
            key={`${recipe.id}@${recipe.version}`}
            label={`${props.selectedRecipeId === recipe.id ? "Previewing" : "Preview"} ${recipe.name}`}
            secondary
            disabled={props.busy}
            onPress={() => props.onPreviewRecipe(recipe)}
          />
        ))}

        {props.preview ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>{props.preview.recipe.name}</Text>
            <Text style={styles.note}>
              {props.preview.servings} serving{props.preview.servings === 1 ? "" : "s"} · {props.preview.availability.status}
            </Text>
            {props.preview.availability.issues.map((issue, index) => (
              <Text style={styles.warningText} key={`${issue.kind}:${issue.ingredientPath.join("/")}:${index}`}>
                Unresolved recipe evidence · {issue.kind.replace(/_/g, " ")} · {issue.ingredientPath.join(" / ") || "recipe root"}
              </Text>
            ))}
            {props.preview.availability.demands.map((demand) => {
              const displayName = pantryNameByProduct.get(demand.productId) ?? demand.productId;
              const missing = demand.missing === null
                ? "Missing amount unresolved"
                : demand.missing.value > 0
                  ? `Missing ${quantity(demand.missing.value, demand.missing.unit)}`
                  : "Enough stock";
              return (
                <View style={styles.card} key={demand.ingredientPath.join("/")}>
                  <Text style={styles.strong}>{displayName}</Text>
                  <Text style={styles.note}>
                    Required {quantity(demand.required.value, demand.required.unit)} · available {quantity(demand.available.value, demand.available.unit)}
                  </Text>
                  <Text style={demand.missing === null ? styles.warningText : styles.note}>{missing}</Text>
                  {demand.conversionGapLotIds.length > 0 ? (
                    <Text style={styles.warningText}>Conversion evidence missing for {demand.conversionGapLotIds.length} lot{demand.conversionGapLotIds.length === 1 ? "" : "s"}.</Text>
                  ) : null}
                </View>
              );
            })}
            {cookInputs ? (
              <View style={styles.card}>
                <Text style={styles.strong}>Review ingredient use</Text>
                {cookInputs.map((input) => {
                  const pantryItem = pantryByLot.get(input.lotId);
                  return (
                    <Text style={styles.note} key={`${input.ingredientPath.join("/")}:${input.lotId}`}>
                      Use {quantity(input.quantity, input.unit)} from {pantryItem?.displayName ?? input.lotId}
                    </Text>
                  );
                })}
                <Text style={styles.note}>Prepared yield {quantity(props.preview.servings, "piece")}</Text>
                <Button
                  label={`Cook ${props.preview.recipe.name}`}
                  disabled={props.busy}
                  onPress={() => props.onCookRecipe(props.preview!, cookInputs)}
                />
              </View>
            ) : (
              <Text style={styles.warningText}>Cooking needs complete recipe evidence and enough convertible stock.</Text>
            )}
          </View>
        ) : null}

        <Text style={styles.sectionTitle}>Save a pantry recipe</Text>
        {pantryProducts.length === 0 ? (
          <Text style={styles.empty}>Add pantry stock before saving a recipe.</Text>
        ) : (
          <>
            <TextInput
              accessibilityLabel="Recipe name"
              style={styles.productSearch}
              value={recipeName}
              onChangeText={setRecipeName}
              editable={!props.busy}
              placeholder="Recipe name"
            />
            <View style={styles.correctionRow}>
              <Text style={styles.label}>Servings</Text>
              <TextInput
                accessibilityLabel="Recipe servings"
                style={styles.correctionInput}
                value={servingsInput}
                onChangeText={setServingsInput}
                editable={!props.busy}
                keyboardType="decimal-pad"
              />
              <Text style={styles.label}>Amount</Text>
              <TextInput
                accessibilityLabel="Recipe ingredient amount"
                style={styles.correctionInput}
                value={quantityInput}
                onChangeText={setQuantityInput}
                editable={!props.busy}
                keyboardType="decimal-pad"
              />
            </View>
            <Text style={styles.note}>
              Selected ingredient · {selectedProduct?.displayName} · {selectedProduct?.unit}
            </Text>
            <View style={styles.identityList}>
              {pantryProducts.map((item) => (
                <SmallButton
                  key={item.productId}
                  label={`Use ${item.displayName} as recipe ingredient`}
                  text={item.displayName}
                  disabled={props.busy}
                  onPress={() => setSelectedProductId(item.productId)}
                />
              ))}
            </View>
            <Button
              label="Save recipe and preview"
              disabled={props.busy || !canSave}
              onPress={() => {
                if (!selectedProduct || servings === null || ingredientQuantity === null) return;
                props.onSaveRecipe({
                  name: recipeName.trim(),
                  servings,
                  productId: selectedProduct.productId,
                  quantity: ingredientQuantity,
                  unit: selectedProduct.unit,
                });
              }}
            />
          </>
        )}

        <Button label="Back to Kitchen" secondary disabled={props.busy} onPress={props.onBack} />
      </ScrollView>
    </View>
  );
}
