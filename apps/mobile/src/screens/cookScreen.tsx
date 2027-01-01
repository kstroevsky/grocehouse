import { PrintedLabel, labelNames, type SavePrintedLabel } from "./printedLabel";
import { dateReview } from "@groceries/domain";
import { useKitchenDay } from "../inventory/useKitchenDay";
import { eligiblePriorUseMovements, reviewStock } from "./cookAdvice";
export { deriveCookInputs, eligiblePriorUseMovements } from "./cookAdvice";
import { useEffect, useRef, useState } from "react";
import { LotReviewControls, type LotReviewActions } from "./lotReviewControls";
import { Modal, ScrollView, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import type {
  RecipeBatchIngredientOverride,
  RecipeBatchSelection,
  RecipeDefinition,
  RecipeProductIngredient,
  RecipeProductSubstitution,
  Unit,
} from "@groceries/domain";
import type {
  HouseholdMember,
  MovementItem,
  PantryItem,
  PreparedDishDetail,
  PreparedDishSummary,
  RecipeCookInput,
  RecipePreview,
  RecipeSummary,
} from "../api";
import { Button, SmallButton } from "../ui/appControls";
import { quantity } from "../ui/displayFormatting";
import { styles } from "../ui/appStyles";

export interface CookRecipeDraft {
  name: string;
  servings: number;
  editing?: { id: string; version: number };
  creatingId?: string;
  ingredients: Array<{
    kind?: "product";
    id?: string;
    productId: string;
    quantity: number;
    unit: Unit;
    substitutions?: Array<{
      id?: string;
      productId: string;
      quantity: number;
      unit: Unit;
      status?: RecipeProductSubstitution["status"];
      provenance?: RecipeProductSubstitution["provenance"];
    }>;
  } | {
    kind: "recipe";
    id?: string;
    recipeId: string;
    recipeVersion: number;
    servings: number;
  }>;
}

interface RecipeFormIngredient {
  key: number;
  id?: string;
  kind?: "recipe";
  recipeId?: string;
  recipeVersionInput?: string;
  recipeServingsInput?: string;
  productId: string;
  quantityInput: string;
  unit?: Unit;
  substitutions: Array<{
    key: number;
    id?: string;
    productId: string;
    quantityInput: string;
    unit?: Unit;
    status?: RecipeProductSubstitution["status"];
    provenance?: RecipeProductSubstitution["provenance"];
  }>;
}

export interface PreparedDishMealDraft {
  memberId?: string;
  eventAt?: string;
}

interface CookScreenProps {
  pantry: PantryItem[];
  movements: MovementItem[];
  olderRecordedUseAvailable?: boolean;
  olderRecordedUseLoading?: boolean;
  olderRecordedUseError?: string | null;
  olderRecordedUseCount?: number;
  onLoadOlderRecordedUse?(): void;
  recipes: RecipeSummary[];
  recipeSuggestions?: RecipePreview[];
  pantryPending?: boolean;
  lotReview?: LotReviewActions & { onSavePrintedExpiry?: SavePrintedLabel };
  focusLotId?: string;
  focusProductId?: string;
  checkingRecipes?: boolean;
  failedRecipeIds?: string[];
  onClearFocus?(): void;
  preparedDishes: PreparedDishSummary[];
  completedDishesHasMore?: boolean;
  completedDishesLoading?: boolean;
  completedDishesError?: string | null;
  completedDishesSearch?: string;
  onSearchCompletedDishes?(query: string): void;
  onLoadMoreCompletedDishes?(): Promise<boolean>;
  preparedDishHistory?: {
    preparationId: string;
    detail: PreparedDishDetail | null;
    loading: boolean;
    error: string | null;
  } | null;
  preparationRecoveryNeeded?: boolean;
  shoppingRecoveryNeeded?: boolean;
  householdMembers?: HouseholdMember[];
  currentMemberId?: string;
  preview: RecipePreview | null;
  recipeDefinition?: RecipeDefinition | null;
  nestedRecipeDefinitions?: RecipeDefinition[];
  selectedRecipeId: string | null;
  busy: boolean;
  message: string | null;
  error: string | null;
  onSaveRecipe(recipe: CookRecipeDraft): Promise<boolean> | void;
  onLoadRecipeForEdit?(recipe: RecipeSummary): Promise<RecipeDefinition>;
  onLoadRecipeVersions?(recipeId: string): Promise<RecipeSummary[]>;
  onPreviewRecipe(recipe: RecipeSummary, overrides?: RecipeBatchIngredientOverride[]): void;
  onAddMissingToShopping(
    preview: RecipePreview,
    overrides?: RecipeBatchIngredientOverride[],
  ): void;
  onCookRecipe(
    preview: RecipePreview,
    inputs: RecipeCookInput[],
    overrides?: RecipeBatchIngredientOverride[],
  ): void;
  onReviewedIngredientAmountsChange?(): void;
  onEatPreparedDish(dish: PreparedDishSummary, quantity: number, meal: PreparedDishMealDraft): void;
  onClosePreparedDish(dish: PreparedDishSummary): void;
  onFreezePreparedDish(dish: PreparedDishSummary): void;
  onRelocatePreparedDishLot?(lot: PantryItem, location: string | null): void;
  onViewPreparedDishHistory?(dish: PreparedDishSummary): void;
  onRefreshCook?(overrides?: RecipeBatchIngredientOverride[]): void;
  onBack(): void;
}

function PreparedDishHistoryView({
  dish,
  history,
  memberName,
  busy,
  onView,
}: {
  dish: PreparedDishSummary;
  history: CookScreenProps["preparedDishHistory"];
  memberName: (memberId: string) => string;
  busy: boolean;
  onView?: (dish: PreparedDishSummary) => void;
}) {
  const selectedHistory = history?.preparationId === dish.preparationId ? history : null;
  function historyName(id: string) {
    const former = selectedHistory?.detail?.formerMembers?.find(member => member.memberId === id);
    return former ? `${former.displayName} (former member)` : memberName(id);
  }

  return (
    <View>
      <SmallButton
        label={`${selectedHistory?.error ? "Retry" : selectedHistory ? "Hide" : "View"} meal history for ${dish.outputProductName} prepared ${dish.preparedAt}`}
        text={selectedHistory?.error ? "Retry meal history" : selectedHistory ? "Hide meal history" : "View meal history"}
        disabled={busy || !onView}
        onPress={() => onView?.(dish)}
      />
      {selectedHistory?.loading ? <Text style={styles.note}>Loading meal history…</Text> : null}
      {selectedHistory?.error ? <Text accessibilityRole="alert" style={styles.warningText}>
        Could not load meal history · {selectedHistory.error}
      </Text> : null}
      {selectedHistory?.detail ? (
        <View>
          <Text style={styles.strong}>Recorded meals</Text>
          {selectedHistory.detail.meals.length === 0 ? (
            <Text style={styles.note}>No meals recorded for this dish.</Text>
          ) : null}
          {selectedHistory.detail.meals.map((meal) => (
            <Text key={meal.mealId} style={styles.note}>
              {quantity(meal.quantity, meal.unit)} · {historyName(meal.memberId)} · {new Date(meal.eatenAt).toLocaleString()}
              {meal.recordedByMemberId !== meal.memberId
                ? ` · recorded by ${historyName(meal.recordedByMemberId)}` : ""}
              {meal.reversed ? " · reversed" : ""}
            </Text>
          ))}
          {selectedHistory.detail.closures.map((closure) => (
            <Text key={closure.closureId} style={styles.note}>
              Discarded {quantity(closure.discardedQuantity, closure.unit)} · {new Date(closure.closedAt).toLocaleString()} · {historyName(closure.closedByMemberId)}
              {closure.reversed ? " · reversed" : ""}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const EPSILON = 1e-9;

function recipeSuggestionMetrics(preview: RecipePreview, advice?: ReturnType<typeof reviewStock>): [number, number, number] {
  let unresolved = preview.availability.issues.length > 0;
  let missingIngredientCount = 0;
  let missingFraction = 0;

  for (const demand of preview.availability.demands) {
    if (demand.missing === null) {
      unresolved = true;
      continue;
    }
    if (demand.missing.value <= EPSILON) continue;
    missingIngredientCount += 1;
    missingFraction += demand.required.value > EPSILON
      ? demand.missing.value / demand.required.value
      : 1;
  }

  const group = unresolved || advice?.check ? 2 : missingIngredientCount > 0 ? 3
    : advice?.prioritized.length ? 0 : 1;
  return [group, missingIngredientCount, missingFraction];
}

export function rankRecipeSuggestions(previews: readonly RecipePreview[], reviews?: Map<RecipePreview, ReturnType<typeof reviewStock>>): RecipePreview[] {
  return [...previews].sort((left, right) => {
    const leftMetrics = recipeSuggestionMetrics(left, reviews?.get(left));
    const rightMetrics = recipeSuggestionMetrics(right, reviews?.get(right));
    return leftMetrics[0] - rightMetrics[0]
      || leftMetrics[1] - rightMetrics[1]
      || leftMetrics[2] - rightMetrics[2]
      || left.recipe.name.localeCompare(right.recipe.name)
      || left.recipe.id.localeCompare(right.recipe.id);
  });
}

function ingredientPathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function recipeDefinitionKey(recipe: Pick<RecipeDefinition, "id" | "version">): string {
  return `${recipe.id}\0${recipe.version}`;
}

function positiveNumber(value: string): number | null {
  const parsed = Number(value.replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function normalizedEventAt(value: string): string | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function CookScreen(props: CookScreenProps) {
  // Keep the reviewed balance for the correction precondition, even if a sync arrives while editing.
  const [lotCheck, setLotCheck] = useState<{
    item: PantryItem;
    note: string;
    amount?: string;
    attempted?: boolean;
  } | null>(null);
  const cookScroll = useRef<ScrollView>(null);
  const reviewTop = useRef(0);
  const currentMemberId = props.currentMemberId ?? "";
  const householdMembers = props.householdMembers ?? [];
  const pantryProducts = [...new Map(props.pantry.map((item) => [item.productId, item])).values()];
  const [recipeName, setRecipeName] = useState("Pantry recipe");
  const [servingsInput, setServingsInput] = useState("1");
  const [recipeIngredients, setRecipeIngredients] = useState<RecipeFormIngredient[]>([
    { key: 1, productId: "", quantityInput: "1", substitutions: [] },
  ]);
  const [nextRecipeIngredientKey, setNextRecipeIngredientKey] = useState(2);
  const [nextRecipeSubstitutionKey, setNextRecipeSubstitutionKey] = useState(1);
  const [editingRecipe, setEditingRecipe] = useState<{
    id: string;
    version: number;
    name: string;
    restoringVersion?: number;
  } | null>(null);
  const [copyingRecipe, setCopyingRecipe] = useState<{ id: string; name: string } | null>(null);
  const [recipeHistorySelection, setRecipeHistorySelection] = useState<{
    recipeId: string;
    versionInput: string;
    loading: boolean;
    versions: RecipeSummary[] | null;
    error: string | null;
  } | null>(null);
  const [loadingRecipeEdit, setLoadingRecipeEdit] = useState(false);
  const [recipeEditError, setRecipeEditError] = useState<string | null>(null);
  const [ingredientVersionHistory, setIngredientVersionHistory] = useState<{
    ingredientKey: number;
    recipeId: string;
    loading: boolean;
    versions: RecipeSummary[];
    error: string | null;
  } | null>(null);
  const [savedRecipeSearch, setSavedRecipeSearch] = useState("");
  const recipeEditRequestId = useRef(0);
  const recipeHistoryRequestId = useRef(0);
  const ingredientVersionRequestId = useRef(0);
  useEffect(() => () => {
    recipeEditRequestId.current += 1;
    recipeHistoryRequestId.current += 1;
    ingredientVersionRequestId.current += 1;
  }, []);
  const formBusy = props.busy || loadingRecipeEdit;

  function closeRecipeHistory(): void {
    recipeHistoryRequestId.current += 1;
    setRecipeHistorySelection(null);
  }

  async function showRecipeHistory(recipe: RecipeSummary, versionInput = String(recipe.version - 1)): Promise<void> {
    const requestId = ++recipeHistoryRequestId.current;
    const fetchVersions = props.onLoadRecipeVersions;
    setRecipeHistorySelection({ recipeId: recipe.id, versionInput, loading: Boolean(fetchVersions), versions: null, error: null });
    if (!fetchVersions) return;
    try {
      const versions = (await fetchVersions(recipe.id))
        .filter((version) => version.id === recipe.id && Number.isSafeInteger(version.version)
          && version.version > 0 && version.version < recipe.version)
        .sort((a, b) => b.version - a.version);
      if (requestId !== recipeHistoryRequestId.current) return;
      setRecipeHistorySelection((current) => current?.recipeId === recipe.id ? {
        ...current,
        versionInput: current.versionInput === String(recipe.version - 1) && versions.length > 0
          ? String(versions[0].version) : current.versionInput,
        loading: false,
        versions,
        error: null,
      } : current);
    } catch (reason) {
      if (requestId !== recipeHistoryRequestId.current) return;
      setRecipeHistorySelection((current) => current?.recipeId === recipe.id ? {
        ...current, loading: false, versions: null,
        error: reason instanceof Error ? reason.message : String(reason),
      } : current);
    }
  }

  function clearIngredientVersionHistory(): void {
    ingredientVersionRequestId.current += 1;
    setIngredientVersionHistory(null);
  }

  async function showIngredientVersions(ingredient: RecipeFormIngredient): Promise<void> {
    if (!ingredient.recipeId || !props.onLoadRecipeVersions) return;
    const requestId = ++ingredientVersionRequestId.current;
    const recipeId = ingredient.recipeId;
    setIngredientVersionHistory({ ingredientKey: ingredient.key, recipeId, loading: true, versions: [], error: null });
    try {
      const versions = await props.onLoadRecipeVersions(recipeId);
      if (requestId === ingredientVersionRequestId.current) {
        setIngredientVersionHistory({ ingredientKey: ingredient.key, recipeId, loading: false, versions, error: null });
      }
    } catch (reason) {
      if (requestId === ingredientVersionRequestId.current) {
        setIngredientVersionHistory({
          ingredientKey: ingredient.key, recipeId, loading: false, versions: [],
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    }
  }

  function resetRecipeForm(): void {
    recipeEditRequestId.current += 1;
    clearIngredientVersionHistory();
    closeRecipeHistory();
    setLoadingRecipeEdit(false);
    setRecipeEditError(null);
    setEditingRecipe(null);
    setCopyingRecipe(null);
    setRecipeName("Pantry recipe");
    setServingsInput("1");
    setRecipeIngredients([{ key: 1, productId: "", quantityInput: "1", substitutions: [] }]);
    setNextRecipeIngredientKey(2);
    setNextRecipeSubstitutionKey(1);
  }

  async function beginRecipeEdit(recipe: RecipeSummary, copy = false, historicalVersion?: number): Promise<void> {
    if (!props.onLoadRecipeForEdit) return;
    closeRecipeHistory();
    clearIngredientVersionHistory();
    const requestId = ++recipeEditRequestId.current;
    setLoadingRecipeEdit(true);
    setRecipeEditError(null);
    try {
      const requestedVersion = historicalVersion ?? recipe.version;
      const definition = await props.onLoadRecipeForEdit({ ...recipe, version: requestedVersion });
      if (requestId !== recipeEditRequestId.current) return;
      if (definition.id !== recipe.id || definition.version !== requestedVersion) {
        throw new Error("The requested recipe version changed. Refresh Cook and try again.");
      }
      const ingredients: RecipeFormIngredient[] = definition.ingredients.map((ingredient, index) => {
        if (ingredient.kind === "recipe") return {
          key: index + 1,
          id: copy ? undefined : ingredient.id,
          kind: "recipe",
          recipeId: ingredient.recipeId,
          recipeVersionInput: String(ingredient.recipeVersion),
          recipeServingsInput: String(ingredient.servings),
          productId: "",
          quantityInput: "1",
          substitutions: [],
        };
        return {
          key: index + 1,
          id: copy ? undefined : ingredient.id,
          productId: ingredient.productId,
          quantityInput: String(ingredient.quantity.value),
          unit: ingredient.quantity.unit,
          substitutions: (ingredient.substitutions ?? []).map((substitution, substitutionIndex) => ({
            key: index * 1000 + substitutionIndex + 1,
            id: copy ? undefined : substitution.id,
            productId: substitution.productId,
            quantityInput: String(substitution.quantity.value),
            unit: substitution.quantity.unit,
            status: substitution.status,
            provenance: substitution.provenance,
          })),
        };
      });
      setEditingRecipe(copy ? null : {
        id: definition.id,
        version: recipe.version,
        name: recipe.name,
        ...(historicalVersion !== undefined ? { restoringVersion: historicalVersion } : {}),
      });
      setCopyingRecipe(copy ? {
        id: `mobile:recipe-copy:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        name: definition.name,
      } : null);
      setRecipeName(copy ? `${definition.name} (copy)` : definition.name);
      setServingsInput(String(definition.servings));
      setRecipeIngredients(ingredients);
      setNextRecipeIngredientKey(ingredients.length + 1);
      setNextRecipeSubstitutionKey(ingredients.reduce((max, ingredient) =>
        Math.max(max, ...ingredient.substitutions.map((substitution) => substitution.key)), 0) + 1);
    } catch (reason) {
      if (requestId === recipeEditRequestId.current) {
        setRecipeEditError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (requestId === recipeEditRequestId.current) setLoadingRecipeEdit(false);
    }
  }
  const [mealQuantityInputs, setMealQuantityInputs] = useState<Record<string, string>>({});
  const [mealPercentageInputs, setMealPercentageInputs] = useState<Record<string, string>>({});
  const [mealMemberInputs, setMealMemberInputs] = useState<Record<string, string>>({});
  const [mealEventAtInputs, setMealEventAtInputs] = useState<Record<string, string>>({});
  const [mealPortionBasisInputs, setMealPortionBasisInputs] = useState<Record<string, "original" | "remaining">>({});
  const [activeDishSearch, setActiveDishSearch] = useState("");
  const [activeDishStorage, setActiveDishStorage] = useState<{ location: string | null } | null>(null);
  const [oldestDishesFirst, setOldestDishesFirst] = useState(false);
  const [activeDishLocationInputs, setActiveDishLocationInputs] = useState<Record<string, string>>({});
  const [completedDishesVisible, setCompletedDishesVisible] = useState(5);
  const [completedDishesSearchInput, setCompletedDishesSearchInput] = useState(props.completedDishesSearch ?? "");
  const [reviewedIngredientAmounts, setReviewedIngredientAmounts] = useState<{
    preview: RecipePreview | null;
    byPath: Record<string, string>;
    selectionByPath: Record<string, RecipeBatchSelection | undefined>;
    appliedOverrides?: RecipeBatchIngredientOverride[];
  }>(() => ({ preview: null, byPath: {}, selectionByPath: {} }));
  const [reviewedServings, setReviewedServings] = useState<{
    preview: RecipePreview | null;
    input: string;
  }>(() => ({ preview: null, input: "" }));
  const [linkedMovementSelection, setLinkedMovementSelection] = useState<{
    preview: RecipePreview | null;
    byPath: Record<string, string>;
  }>(() => ({ preview: props.preview, byPath: {} }));
  const linkedMovementByPath = linkedMovementSelection.preview === props.preview
    ? linkedMovementSelection.byPath
    : {};
  const servings = positiveNumber(servingsInput);
  const recipeIngredientDrafts = recipeIngredients.map((ingredient) => {
    if (ingredient.kind === "recipe") {
      const recipeVersion = Number(ingredient.recipeVersionInput?.trim());
      const recipeServings = positiveNumber(ingredient.recipeServingsInput ?? "");
      return ingredient.recipeId
        && /^[1-9]\d*$/.test(ingredient.recipeVersionInput?.trim() ?? "")
        && Number.isSafeInteger(recipeVersion)
        && recipeVersion > 0
        && recipeServings !== null
        ? {
            ...(ingredient.id ? { id: ingredient.id } : {}),
            kind: "recipe" as const,
            recipeId: ingredient.recipeId,
            recipeVersion,
            servings: recipeServings,
          }
        : null;
    }
    const product = pantryProducts.find((item) => item.productId === ingredient.productId)
      ?? (!ingredient.productId ? pantryProducts[0] : undefined);
    const productId = product?.productId ?? (editingRecipe || copyingRecipe ? ingredient.productId : "");
    const unit = ingredient.unit ?? product?.unit;
    const amount = positiveNumber(ingredient.quantityInput);
    const substitutions = ingredient.substitutions.map((substitution) => {
      const substitutionProduct = pantryProducts.find((item) => item.productId === substitution.productId);
      const substitutionProductId = substitutionProduct?.productId ?? (editingRecipe || copyingRecipe ? substitution.productId : "");
      const substitutionUnit = substitution.unit ?? substitutionProduct?.unit;
      const substitutionAmount = positiveNumber(substitution.quantityInput);
      return substitutionProductId
        && substitutionUnit
        && substitutionProductId !== productId
        && substitutionAmount !== null
        ? {
          ...(substitution.id ? { id: substitution.id } : {}),
          productId: substitutionProductId,
          quantity: substitutionAmount,
          unit: substitutionUnit,
          ...(substitution.status && substitution.provenance
            ? { status: substitution.status, provenance: substitution.provenance }
            : {}),
          }
        : null;
    });
    return productId && unit && amount !== null && substitutions.every((substitution) => substitution !== null)
      ? {
          ...(ingredient.id ? { id: ingredient.id } : {}),
          productId,
          quantity: amount,
          unit,
          ...(substitutions.length > 0
            ? {
                substitutions: substitutions.filter(
                  (substitution): substitution is NonNullable<typeof substitution> => substitution !== null,
                ),
              }
            : {}),
        }
      : null;
  });
  const canSave = Boolean(
    recipeName.trim() &&
    servings &&
    recipeIngredientDrafts.length > 0 &&
    recipeIngredientDrafts.every((ingredient) => ingredient !== null),
  );
  const pantryNameByProduct = new Map(pantryProducts.map((item) => [item.productId, item.displayName]));
  const pantryByLot = new Map(props.pantry.map((item) => [item.lotId, item]));
  const movementById = new Map(props.movements.map((movement) => [movement.id, movement]));
  const today = useKitchenDay();
  const suggestions = props.recipeSuggestions ?? [];
  const now = Date.now();
  const reviews = new Map(suggestions.map(item =>
    [item, reviewStock(item, props.pantry, [], {}, now, props.pantryPending)] as const));
  const focus = props.focusLotId ? pantryByLot.get(props.focusLotId)
    : props.pantry.find(item => item.productId === props.focusProductId);
  const focused = focus ? suggestions.filter(item => reviews.get(item)?.inputs?.some(input =>
    "lotId" in input && (props.focusLotId ? input.lotId === props.focusLotId
      : pantryByLot.get(input.lotId)?.productId === props.focusProductId))) : [];
  const alternativeOnly = props.focusLotId && !focused.length && suggestions.some(item =>
    item.availability.demands.some(demand => demand.candidateLots.some(candidate =>
      candidate.lotId === props.focusLotId && !candidate.checkDate && candidate.conversion.output)));
  const recipeSuggestions = rankRecipeSuggestions(focused.length ? focused : suggestions, reviews);
  const recipeSearchQuery = savedRecipeSearch.trim().toLocaleLowerCase();
  const availableSavedRecipes = props.recipes.filter((recipe) => recipe.id !== editingRecipe?.id);
  const matchingRecipes = props.recipes.filter((recipe) =>
    recipe.name.toLocaleLowerCase().includes(recipeSearchQuery));
  const matchingRecipeSuggestions = recipeSuggestions.filter((suggestion) =>
    suggestion.recipe.name.toLocaleLowerCase().includes(recipeSearchQuery));
  const selectedRecipeDefinition = props.recipeDefinition
    && props.preview
    && props.recipeDefinition.id === props.preview.recipe.id
    && props.recipeDefinition.version === props.preview.recipe.version
    ? props.recipeDefinition
    : null;
  const recipeDefinitionByKey = new Map<string, RecipeDefinition>();
  if (selectedRecipeDefinition) recipeDefinitionByKey.set(recipeDefinitionKey(selectedRecipeDefinition), selectedRecipeDefinition);
  for (const definition of props.nestedRecipeDefinitions ?? []) {
    recipeDefinitionByKey.set(recipeDefinitionKey(definition), definition);
  }
  const productIngredientByPath = new Map<string, RecipeProductIngredient>();
  const indexProductIngredients = (
    definition: RecipeDefinition,
    parentPath: string[],
    stack: ReadonlySet<string>,
  ): void => {
    for (const ingredient of definition.ingredients) {
      const currentPath = [...parentPath, ingredient.id];
      if (ingredient.kind === "product") {
        productIngredientByPath.set(ingredientPathKey(currentPath), ingredient);
        continue;
      }
      const nestedKey = `${ingredient.recipeId}\0${ingredient.recipeVersion}`;
      const nestedDefinition = recipeDefinitionByKey.get(nestedKey);
      if (!nestedDefinition || stack.has(nestedKey)) continue;
      indexProductIngredients(nestedDefinition, currentPath, new Set([...stack, nestedKey]));
    }
  };
  if (selectedRecipeDefinition) {
    indexProductIngredients(
      selectedRecipeDefinition,
      [],
      new Set([recipeDefinitionKey(selectedRecipeDefinition)]),
    );
  }
  const reviewedAmountByPath = reviewedIngredientAmounts.preview === props.preview
    ? reviewedIngredientAmounts.byPath
    : {};
  const appliedSelectionByPath = Object.fromEntries(
    (reviewedIngredientAmounts.appliedOverrides ?? [])
      .filter((override) => override.selection !== undefined)
      .map((override) => [ingredientPathKey(override.ingredientPath), override.selection]),
  ) as Record<string, RecipeBatchSelection | undefined>;
  const reviewedSelectionByPath = reviewedIngredientAmounts.preview === props.preview
    ? reviewedIngredientAmounts.selectionByPath
    : appliedSelectionByPath;
  const reviewedServingsInput = props.preview
    ? reviewedServings.preview === props.preview
      ? reviewedServings.input
      : String(props.preview.servings)
    : "";
  const reviewedServingCount = positiveNumber(reviewedServingsInput);
  const reviewedServingsDirty = props.preview
    ? reviewedServingCount === null || Math.abs(reviewedServingCount - props.preview.servings) > EPSILON
    : false;
  const reviewedDemandAmounts = props.preview?.availability.demands.map((demand) => {
    const pathKey = ingredientPathKey(demand.ingredientPath);
    const input = reviewedAmountByPath[pathKey] ?? String(demand.required.value);
    return { demand, pathKey, input, value: positiveNumber(input) };
  }) ?? [];
  const reviewedAmountsValid = reviewedDemandAmounts.every(({ value }) => value !== null);
  const reviewedAmountsDirty = reviewedDemandAmounts.some(({ demand, value }) =>
    value === null || Math.abs(value - demand.required.value) > EPSILON
  );
  const reviewedSelectionsDirty = props.preview?.availability.demands.some((demand) => {
    const pathKey = ingredientPathKey(demand.ingredientPath);
    const reviewed = reviewedSelectionByPath[pathKey];
    const applied = appliedSelectionByPath[pathKey];
    return JSON.stringify(reviewed ?? null) !== JSON.stringify(applied ?? null);
  }) ?? false;
  const reviewedPreviewDirty = reviewedAmountsDirty || reviewedSelectionsDirty;
  const reviewedOverrides = props.preview && reviewedIngredientAmounts.appliedOverrides
    && reviewedIngredientAmounts.appliedOverrides.every((override) => {
      const demand = props.preview?.availability.demands.find(
        (candidate) => ingredientPathKey(candidate.ingredientPath) === ingredientPathKey(override.ingredientPath),
      );
      const ingredient = productIngredientByPath.get(ingredientPathKey(override.ingredientPath));
      const selection = override.selection;
      const substitution = selection?.kind === "substitution"
        ? ingredient?.substitutions?.find((candidate) => candidate.id === selection.substitutionId)
        : null;
      return Boolean(
        demand &&
        (!override.quantity || (
          override.quantity.unit === demand.required.unit &&
          Math.abs(override.quantity.value - demand.required.value) <= EPSILON
        )) &&
        (!selection || (
          selection.kind === "substitution" &&
          substitution &&
          demand.productId === substitution.productId
        )),
      );
    })
    ? reviewedIngredientAmounts.appliedOverrides
    : undefined;
  function showRecipe(recipe: RecipeSummary) {
    setReviewedIngredientAmounts({ preview: null, byPath: {}, selectionByPath: {} });
    props.onReviewedIngredientAmountsChange?.();
    props.onPreviewRecipe(recipe);
    // Keep the selected review above incoming cards. Only a deliberate selection moves the scroll.
    cookScroll.current?.scrollTo({ y: Math.max(0, reviewTop.current - 48), animated: true });
  }

  const finishLotCheck = () => {
    if (props.busy) return;
    setLotCheck(null);
    if (lotCheck?.attempted) {
      setLinkedMovementSelection({ preview: null, byPath: {} });
      props.onRefreshCook?.(reviewedOverrides);
    }
  };
  const review = props.preview
    ? reviewStock(props.preview, props.pantry, props.movements, linkedMovementByPath, Date.now(), props.pantryPending)
    : null;
  const cookInputs = review?.inputs;
  const hasShoppingRequirements = Object.keys(linkedMovementByPath).length === 0 && !review?.refreshRequired && props.preview?.availability.demands.some(
    (demand) => demand.missing === null || demand.missing.value > EPSILON,
  );
  const pantryLotsById = new Map(props.pantry.map((lot) => [lot.lotId, lot]));
  const activePreparedDishes = props.preparedDishes.filter((dish) => dish.active).map((dish) => {
    const outputLot = pantryLotsById.get(dish.outputLotId);
    return outputLot ? { ...dish, location: outputLot.location ?? undefined } : dish;
  });
  if (focus) activePreparedDishes.sort((a, b) => Number(b.outputLotId === focus.lotId) - Number(a.outputLotId === focus.lotId));
  const activeDishLocations = [...new Set(activePreparedDishes.map((dish) => dish.location ?? null))]
    .sort((left, right) => (left ?? "\uffff").localeCompare(right ?? "\uffff"));
  const activeDishQuery = activeDishSearch.trim().toLocaleLowerCase();
  const filteredActiveDishes = activePreparedDishes.filter((dish) => (
    (activeDishStorage === null || (dish.location ?? null) === activeDishStorage.location)
    && (activeDishQuery.length === 0 || dish.outputProductName.toLocaleLowerCase().includes(activeDishQuery)
      || dish.recipeName.toLocaleLowerCase().includes(activeDishQuery))
  ));
  const visibleActiveDishes = oldestDishesFirst
    ? [...filteredActiveDishes].sort((left, right) =>
      left.preparedAt.localeCompare(right.preparedAt) || left.preparationId.localeCompare(right.preparationId))
    : filteredActiveDishes;
  const activeDishFiltersApplied = activeDishQuery.length > 0 || activeDishStorage !== null || oldestDishesFirst;
  const completedPreparedDishes = props.preparedDishes.filter((dish) => !dish.active);
  const memberName = (memberId: string): string =>
    householdMembers.find((member) => member.memberId === memberId)?.displayName
    ?? (memberId === currentMemberId ? "You" : memberId);

  if (props.preparationRecoveryNeeded) {
    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>Cook</Text>
          <Text style={styles.subtitle}>Resolve the queued cooking or prepared-dish change in Kitchen before submitting another.</Text>
          {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
          <Button label="Back to Kitchen" secondary disabled={props.busy} onPress={props.onBack} />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView ref={cookScroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {lotCheck && props.lotReview && (
          <Modal visible onRequestClose={finishLotCheck}>
            <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
              <Text accessibilityRole="header" style={styles.title}>Check in Kitchen</Text>
              <Text style={styles.itemName}>{lotCheck.item.displayName} · {lotCheck.item.location ?? "No location"}</Text>
              <Text style={styles.note}>Recorded {quantity(lotCheck.item.remaining, lotCheck.item.unit)}</Text>
              {!lotCheck.attempted && lotCheck.item.printedExpiry && props.lotReview.onSavePrintedExpiry && (
                <PrintedLabel item={lotCheck.item} today={today} busy={props.busy}
                  onSave={(item, date, type) => {
                    setLotCheck({ ...lotCheck, attempted: true });
                    props.lotReview!.onSavePrintedExpiry!(item, date, type);
                  }} />
              )}
              {!lotCheck.attempted ? (
                <LotReviewControls
                  pastUseBy={dateReview(lotCheck.item, today) === "past_use_by"}
                  item={lotCheck.item} busy={props.busy}
                  amount={lotCheck.amount} note={lotCheck.note}
                  onAmountChange={amount => setLotCheck({ ...lotCheck, amount })}
                  onNoteChange={note => setLotCheck({ ...lotCheck, note })}
                  onApplyCorrection={(item, amount) => {
                    setLotCheck({ ...lotCheck, attempted: true });
                    props.lotReview!.onApplyCorrection(item, amount);
                  }}
                  onAssessFreshness={(item, assessment, note) => {
                    setLotCheck({ ...lotCheck, attempted: true });
                    props.lotReview!.onAssessFreshness(item, assessment, note);
                  }}
                />
              ) : (
                <Text style={styles.note}>
                  {props.busy ? "Saving Kitchen change…" : props.error ?? props.message ?? "Refresh the recipe to check current stock."}
                </Text>
              )}
              <Button label={lotCheck.attempted ? "Return and refresh recipe" : "Cancel and return to recipe"}
                disabled={props.busy} onPress={finishLotCheck} />
            </ScrollView>
          </Modal>
        )}
        <Text accessibilityRole="header" style={styles.title}>Cook</Text>
        <Text style={styles.subtitle}>Save a recipe and preview it against current pantry stock.</Text>
        {props.onRefreshCook ? (
          <Button label="Refresh dishes" secondary disabled={props.busy} onPress={() => {
            setCompletedDishesVisible(5);
            props.onRefreshCook?.(reviewedOverrides);
          }} />
        ) : null}

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

        <Text style={styles.sectionTitle}>Active dishes</Text>
        {activePreparedDishes.length === 0 ? <Text style={styles.empty}>No active prepared dishes.</Text> : null}
        {activePreparedDishes.length > 0 ? (
          <View style={styles.card}>
            <TextInput
              accessibilityLabel="Search active dishes"
              placeholder="Search dish or recipe"
              value={activeDishSearch}
              onChangeText={setActiveDishSearch}
              maxLength={100}
              style={styles.productSearch}
            />
            {activeDishLocations.length > 1 ? (
              <>
                <Text style={styles.note}>Stored in</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <SmallButton
                    label="Show active dishes from all storage locations"
                    text={activeDishStorage === null ? "All locations ✓" : "All locations"}
                    onPress={() => setActiveDishStorage(null)}
                  />
                  {activeDishLocations.map((location) => (
                    <SmallButton
                      key={location ?? "unassigned"}
                      label={location === null ? "Show active dishes with unassigned storage" : `Show active dishes stored in ${location}`}
                      text={`${location ?? "Unassigned"}${activeDishStorage !== null && activeDishStorage.location === location ? " ✓" : ""}`}
                      onPress={() => setActiveDishStorage({ location })}
                    />
                  ))}
                </View>
              </>
            ) : null}
            {activePreparedDishes.length > 1 ? (
              <SmallButton
                label="Sort active dishes by oldest preparation first"
                text={oldestDishesFirst ? "Oldest first ✓" : "Oldest first"}
                onPress={() => setOldestDishesFirst((previous) => !previous)}
              />
            ) : null}
            <Text style={styles.note}>
              Showing {visibleActiveDishes.length} of {activePreparedDishes.length} active dishes
            </Text>
            {activeDishFiltersApplied ? (
              <SmallButton
                label="Clear active dish filters"
                text="Clear active dish filters"
                onPress={() => {
                  setActiveDishSearch("");
                  setActiveDishStorage(null);
                  setOldestDishesFirst(false);
                }}
              />
            ) : null}
            {visibleActiveDishes.length === 0 ? (
              <Text style={styles.empty}>No active dishes match these filters.</Text>
            ) : null}
          </View>
        ) : null}
        {visibleActiveDishes.map((dish) => {
          const outputLot = pantryLotsById.get(dish.outputLotId);
          const locationInput = activeDishLocationInputs[dish.preparationId];
          const nextLocation = locationInput === undefined
            ? (dish.location ?? null)
            : (locationInput.trim() || null);
          const mealQuantity = positiveNumber(mealQuantityInputs[dish.preparationId] ?? "");
          const mealPercentage = positiveNumber(mealPercentageInputs[dish.preparationId] ?? "");
          const selectedMealMemberId = mealMemberInputs[dish.preparationId] ?? currentMemberId;
          const mealEventAt = normalizedEventAt(mealEventAtInputs[dish.preparationId] ?? "");
          const portionBasis = mealPortionBasisInputs[dish.preparationId];
          const meal = mealEventAt === null ? null : {
            ...(selectedMealMemberId && selectedMealMemberId !== currentMemberId
              ? { memberId: selectedMealMemberId }
              : {}),
            ...(mealEventAt ? { eventAt: mealEventAt } : {}),
          };
          const halfQuantity = portionBasis === "original"
            ? dish.outputQuantity / 2
            : portionBasis === "remaining"
              ? dish.remaining / 2
              : null;
          const halfExceedsRemaining = halfQuantity !== null
            && halfQuantity - dish.remaining > EPSILON;
          const percentageValid = mealPercentage !== null && mealPercentage <= 100;
          const percentageQuantity = portionBasis === "original" && percentageValid
            ? dish.outputQuantity * mealPercentage / 100
            : portionBasis === "remaining" && percentageValid
              ? dish.remaining * mealPercentage / 100
              : null;
          const percentageExceedsRemaining = percentageQuantity !== null
            && percentageQuantity - dish.remaining > EPSILON;
          const canRecordMeal = mealQuantity !== null
            && mealQuantity - dish.remaining <= EPSILON
            && meal !== null;
          const canEatOnePortion = dish.unit === "piece"
            && dish.remaining + EPSILON >= 1
            && meal !== null;
          const canEatHalf = halfQuantity !== null
            && halfQuantity > EPSILON
            && !halfExceedsRemaining
            && meal !== null;
          const canRecordPercentage = percentageQuantity !== null
            && percentageQuantity > EPSILON
            && !percentageExceedsRemaining
            && meal !== null;
          const canEatAll = dish.remaining > EPSILON && meal !== null;
          return (
            <View style={styles.card} key={dish.preparationId}>
              <Text style={styles.strong}>{dish.outputProductName}</Text>
              <Text style={styles.note}>
                Prepared {quantity(dish.outputQuantity, dish.unit)} · {quantity(dish.remaining, dish.unit)} remaining
              </Text>
              <Text style={styles.note}>Recipe · {dish.recipeName}</Text>
              <Text style={styles.note}>Stored · {dish.location ?? "unspecified"}</Text>
              {outputLot?.freshnessAssessment && <Text style={styles.note}>
                Recorded check · {outputLot.freshnessAssessment.assessment.replace("_", " ")}
              </Text>}
              {outputLot?.effectiveExpiry && <Text style={styles.note}>Check date · {outputLot.effectiveExpiry.date}</Text>}
              {outputLot && dateReview(outputLot, today) === "past_use_by" &&
                <Text style={styles.warningText}>Use-by date passed. Do not eat. Record only what was already eaten.</Text>}
              {outputLot && props.onRelocatePreparedDishLot ? (
                <View style={styles.correctionRow}>
                  <TextInput
                    accessibilityLabel={`Move remaining ${dish.outputProductName} prepared ${dish.preparedAt} to location`}
                    placeholder="Fridge, pantry, or another location"
                    maxLength={200}
                    value={locationInput ?? (dish.location ?? "")}
                    onChangeText={(text) => setActiveDishLocationInputs((current) => ({
                      ...current, [dish.preparationId]: text,
                    }))}
                    style={styles.correctionInput}
                  />
                  <SmallButton
                    label={`Move remaining ${dish.outputProductName} prepared ${dish.preparedAt} to selected location`}
                    text="Move remainder"
                    disabled={props.busy || outputLot.remaining <= 0 || nextLocation === (dish.location ?? null)}
                    onPress={() => props.onRelocatePreparedDishLot?.(outputLot, nextLocation)}
                  />
                </View>
              ) : null}
              {dish.eaten > EPSILON ? (
                <Text style={styles.note}>Previously eaten · {quantity(dish.eaten, dish.unit)}</Text>
              ) : null}
              <PreparedDishHistoryView
                dish={dish}
                history={props.preparedDishHistory}
                memberName={memberName}
                busy={props.busy}
                onView={props.onViewPreparedDishHistory}
              />
              <SmallButton
                label={`Freeze remaining ${dish.outputProductName}`}
                text={dish.location === "freezer" ? "Frozen" : "Freeze remainder"}
                disabled={props.busy || dish.location === "freezer"}
                onPress={() => props.onFreezePreparedDish(dish)}
              />
              <View style={styles.correctionRow}>
                <SmallButton
                  label={`Ate one portion of ${dish.outputProductName}`}
                  text="Ate one portion"
                  disabled={props.busy || !canEatOnePortion}
                  onPress={() => {
                    if (meal) props.onEatPreparedDish(dish, 1, meal);
                  }}
                />
                <SmallButton
                  label={`Ate all of ${dish.outputProductName}`}
                  text="Ate all"
                  disabled={props.busy || !canEatAll}
                  onPress={() => {
                    if (meal) props.onEatPreparedDish(dish, dish.remaining, meal);
                  }}
                />
              </View>
              <View style={styles.correctionRow}>
                <SmallButton
                  label={`Use original prepared amount as portion basis for ${dish.outputProductName}`}
                  text={portionBasis === "original" ? "Original ✓" : "Original"}
                  disabled={props.busy}
                  onPress={() => setMealPortionBasisInputs((current) => ({
                    ...current,
                    [dish.preparationId]: "original",
                  }))}
                />
                <SmallButton
                  label={`Use current remaining amount as portion basis for ${dish.outputProductName}`}
                  text={portionBasis === "remaining" ? "Remaining ✓" : "Remaining"}
                  disabled={props.busy}
                  onPress={() => setMealPortionBasisInputs((current) => ({
                    ...current,
                    [dish.preparationId]: "remaining",
                  }))}
                />
                <SmallButton
                  label={`Ate half of ${dish.outputProductName}`}
                  text="Ate half"
                  disabled={props.busy || !canEatHalf}
                  onPress={() => {
                    if (halfQuantity !== null && !halfExceedsRemaining && meal) {
                      props.onEatPreparedDish(dish, halfQuantity, meal);
                    }
                  }}
                />
              </View>
              {portionBasis === undefined ? (
                <Text style={styles.note}>Choose Original or Remaining before recording half or a percentage.</Text>
              ) : halfExceedsRemaining ? (
                <Text style={styles.warningText}>Half of original prepared amount exceeds the remaining dish.</Text>
              ) : (
                <Text style={styles.note}>
                  {portionBasis === "original" ? "Half of original prepared amount" : "Half of current remainder"}
                  {` · ${quantity(halfQuantity ?? 0, dish.unit)}`}
                </Text>
              )}
              <View style={styles.correctionRow}>
                <TextInput
                  accessibilityLabel={`Eaten percentage for ${dish.outputProductName}`}
                  style={styles.correctionInput}
                  value={mealPercentageInputs[dish.preparationId] ?? ""}
                  onChangeText={(value) => setMealPercentageInputs((current) => ({
                    ...current,
                    [dish.preparationId]: value,
                  }))}
                  editable={!props.busy}
                  keyboardType="decimal-pad"
                  placeholder="Percent"
                />
                <Text style={styles.label}>%</Text>
                <SmallButton
                  label={`Record eaten percentage for ${dish.outputProductName}`}
                  text="Record %"
                  disabled={props.busy || !canRecordPercentage}
                  onPress={() => {
                    if (percentageQuantity !== null && !percentageExceedsRemaining && meal) {
                      props.onEatPreparedDish(dish, percentageQuantity, meal);
                    }
                  }}
                />
              </View>
              {mealPercentage !== null && mealPercentage > 100 ? (
                <Text style={styles.warningText}>Percentage must be 100 or less.</Text>
              ) : percentageExceedsRemaining ? (
                <Text style={styles.warningText}>Percentage of original prepared amount exceeds the remaining dish.</Text>
              ) : percentageQuantity !== null ? (
                <Text style={styles.note}>
                  {`${mealPercentage}% of ${portionBasis === "original" ? "original prepared amount" : "current remainder"}`}
                  {` · ${quantity(percentageQuantity, dish.unit)}`}
                </Text>
              ) : null}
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
                    if (mealQuantity !== null && meal) {
                      props.onEatPreparedDish(dish, mealQuantity, meal);
                    }
                  }}
                />
              </View>
              <SmallButton
                label={`Close ${dish.outputProductName} and discard remainder`}
                text="Close remainder"
                disabled={props.busy}
                onPress={() => props.onClosePreparedDish(dish)}
              />
              <TextInput
                accessibilityLabel={`Eating time for ${dish.outputProductName}`}
                style={styles.productSearch}
                value={mealEventAtInputs[dish.preparationId] ?? ""}
                onChangeText={(value) => setMealEventAtInputs((current) => ({
                  ...current,
                  [dish.preparationId]: value,
                }))}
                editable={!props.busy}
                placeholder="Optional date/time"
              />
              <Text style={styles.note}>Meal member</Text>
              <View style={styles.identityList}>
                {householdMembers.map((member) => {
                  const selected = member.memberId === selectedMealMemberId;
                  return (
                    <SmallButton
                      key={member.memberId}
                      label={`Assign ${dish.outputProductName} meal to ${member.displayName}`}
                      text={selected ? `${member.displayName} ✓` : member.displayName}
                      disabled={props.busy}
                      onPress={() => setMealMemberInputs((current) => ({
                        ...current,
                        [dish.preparationId]: member.memberId,
                      }))}
                    />
                  );
                })}
              </View>
              {mealQuantity !== null && mealQuantity - dish.remaining > EPSILON ? (
                <Text style={styles.warningText}>Eaten amount cannot exceed the remaining dish.</Text>
              ) : null}
              {mealEventAt === null ? (
                <Text style={styles.warningText}>Eating time must be a valid date and time.</Text>
              ) : null}
            </View>
          );
        })}

        <Text style={styles.sectionTitle}>Completed dishes</Text>
        {props.onSearchCompletedDishes ? (
          <View>
            <TextInput
              accessibilityLabel="Search completed dishes"
              placeholder="Dish or recipe name"
              value={completedDishesSearchInput}
              onChangeText={setCompletedDishesSearchInput}
              maxLength={100}
              returnKeyType="search"
              onSubmitEditing={() => {
                setCompletedDishesVisible(5);
                props.onSearchCompletedDishes?.(completedDishesSearchInput);
              }}
              style={[styles.correctionInput, { width: "100%" }]}
            />
            <SmallButton
              label="Search dishes"
              text="Search dishes"
              disabled={props.busy}
              onPress={() => {
                setCompletedDishesVisible(5);
                props.onSearchCompletedDishes?.(completedDishesSearchInput);
              }}
            />
            {props.completedDishesSearch ? (
              <View>
                <Text style={styles.note}>Showing matches for {props.completedDishesSearch}</Text>
                <SmallButton
                  label="Clear search"
                  text="Clear search"
                  disabled={props.busy}
                  onPress={() => {
                    setCompletedDishesSearchInput("");
                    setCompletedDishesVisible(5);
                    props.onSearchCompletedDishes?.("");
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {completedPreparedDishes.length === 0 && !props.completedDishesError && !props.completedDishesLoading ? (
          <Text style={styles.empty}>{props.completedDishesSearch ? "No matching completed dishes." : "No completed dishes yet."}</Text>
        ) : null}
        {completedPreparedDishes.slice(0, completedDishesVisible).map((dish) => {
          return (
            <View style={styles.card} key={dish.preparationId}>
              <Text style={styles.strong}>{dish.outputProductName}</Text>
              <Text style={styles.note}>
                Prepared {new Date(dish.preparedAt).toLocaleString()} · {quantity(dish.outputQuantity, dish.unit)}
              </Text>
              <Text style={styles.note}>Eaten · {quantity(dish.eaten, dish.unit)}</Text>
              <Text style={styles.note}>
                {dish.explicitlyClosed ? "Closed with remainder discarded" : "No remaining prepared stock"}
              </Text>
              <PreparedDishHistoryView
                dish={dish}
                history={props.preparedDishHistory}
                memberName={memberName}
                busy={props.busy}
                onView={props.onViewPreparedDishHistory}
              />
            </View>
          );
        })}
        {props.completedDishesLoading ? <Text style={styles.note}>Loading completed dishes…</Text> : null}
        {props.completedDishesError ? (
          <Text accessibilityRole="alert" style={styles.warningText}>
            Could not load completed dishes · {props.completedDishesError}
          </Text>
        ) : null}
        {completedPreparedDishes.length > completedDishesVisible || props.completedDishesHasMore || props.completedDishesError ? (
          <SmallButton
            label={props.completedDishesError ? "Retry completed dishes" : "Show more completed dishes"}
            text={props.completedDishesError
              ? "Retry completed dishes"
              : completedPreparedDishes.length > completedDishesVisible
                ? `Show more completed dishes (${completedPreparedDishes.length - completedDishesVisible} remaining)`
                : "Show more completed dishes"}
            disabled={props.busy || props.completedDishesLoading ||
              (completedPreparedDishes.length <= completedDishesVisible && !props.onLoadMoreCompletedDishes)}
            onPress={() => {
              if (completedPreparedDishes.length > completedDishesVisible) {
                setCompletedDishesVisible((count) => count + 5);
              } else {
                void props.onLoadMoreCompletedDishes?.().then((loaded) => {
                  if (loaded) setCompletedDishesVisible((count) => count + 5);
                });
              }
            }}
          />
        ) : null}

        <Text style={styles.sectionTitle} onLayout={event => { reviewTop.current = event.nativeEvent.layout.y; }}>
          What can I cook?
        </Text>
        {focus && (
          <View>
            <Text style={styles.note}>{props.busy || props.checkingRecipes ? `Looking for recipes with ${focus.displayName}`
              : focused.length ? `Uses ${focus.displayName}${props.focusLotId ? " from this lot" : ""}`
              : `No proposed draw for ${focus.displayName}. ${alternativeOnly ? "This lot is an alternative only. " : ""}Showing all recipes. You can create one below.`}</Text>
            <SmallButton label="Show all recipes" text="Clear selection" onPress={() => props.onClearFocus?.()} />
          </View>
        )}
        {props.checkingRecipes ? <Text style={styles.note}>Checking saved recipes…</Text>
          : props.recipes.length === 0 ? <Text style={styles.empty}>No saved recipes yet.</Text> : null}
        {props.recipes.length > 0 ? (
          <TextInput
            accessibilityLabel="Search saved recipes"
            style={styles.productSearch}
            value={savedRecipeSearch}
            onChangeText={setSavedRecipeSearch}
            placeholder="Search saved recipes"
          />
        ) : null}
        {recipeSearchQuery ? (
          <SmallButton label="Clear recipe search" text="Clear recipe search" onPress={() => setSavedRecipeSearch("")} />
        ) : null}
        {recipeSearchQuery && matchingRecipes.length === 0 && matchingRecipeSuggestions.length === 0 ? (
          <Text style={styles.empty}>No saved recipes match this search.</Text>
        ) : null}
        {props.preview ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>{props.preview.recipe.name}</Text>
            <Text style={styles.note}>
              {props.preview.servings} serving{props.preview.servings === 1 ? "" : "s"} · {props.preview.availability.status}
            </Text>
            <View style={styles.correctionRow}>
              <Text style={styles.label}>Servings to cook</Text>
              <TextInput
                accessibilityLabel="Servings to cook"
                style={styles.correctionInput}
                value={reviewedServingsInput}
                onChangeText={(value) => {
                  setReviewedServings({ preview: props.preview, input: value });
                  setLinkedMovementSelection({ preview: props.preview, byPath: {} });
                  props.onReviewedIngredientAmountsChange?.();
                }}
                editable={!props.busy}
                keyboardType="decimal-pad"
              />
            </View>
            {props.preview.availability.issues.map((issue, index) => (
              <Text style={styles.warningText} key={`${issue.kind}:${issue.ingredientPath.join("/")}:${index}`}>
                Unresolved recipe evidence · {issue.kind.replace(/_/g, " ")} · {issue.ingredientPath.join(" / ") || "recipe root"}
              </Text>
            ))}
            {props.preview.availability.demands.map((demand, index) => {
              const displayName = pantryNameByProduct.get(demand.productId) ?? demand.productId;
              const pathKey = ingredientPathKey(demand.ingredientPath);
              const recipeIngredient = productIngredientByPath.get(pathKey);
              const selectedIngredientChoice = reviewedSelectionByPath[pathKey];
              const reviewedAmount = reviewedDemandAmounts.find((entry) => entry.pathKey === pathKey)!;
              const selectedLinkedMovementId = linkedMovementByPath[pathKey];
              const priorUseMovements = eligiblePriorUseMovements(demand, props.movements);
              const missing = review!.details[index];
              return (
                <View style={styles.card} key={demand.ingredientPath.join("/")}>
                  <Text style={styles.strong}>{displayName}</Text>
                  <Text style={styles.note}>
                    Required {quantity(demand.required.value, demand.required.unit)}
                    {!review?.refreshRequired && !Object.keys(linkedMovementByPath).length
                      ? ` · available ${quantity(demand.available.value, demand.available.unit)}` : ""}
                  </Text>
                  <View style={styles.correctionRow}>
                    <Text style={styles.label}>Actual amount used</Text>
                    <TextInput
                      accessibilityLabel={`Actual amount used for ${displayName} (${demand.ingredientPath.join(" / ")})`}
                      style={styles.correctionInput}
                      value={reviewedAmount.input}
                      onChangeText={(value) => {
                        const nextByPath = Object.fromEntries(
                          reviewedDemandAmounts.map((entry) => [entry.pathKey, entry.input]),
                        );
                        nextByPath[pathKey] = value;
                        setReviewedIngredientAmounts((current) => ({
                          preview: props.preview,
                          byPath: nextByPath,
                          selectionByPath: reviewedSelectionByPath,
                          appliedOverrides: current.appliedOverrides,
                        }));
                        setLinkedMovementSelection({ preview: props.preview, byPath: {} });
                        props.onReviewedIngredientAmountsChange?.();
                      }}
                      editable={!props.busy}
                      keyboardType="decimal-pad"
                    />
                    <Text style={styles.label}>{demand.required.unit}</Text>
                  </View>
                  <Text style={missing !== "Enough stock" ? styles.warningText : styles.note}>{missing}</Text>
                  {review?.checkedLots[index]?.map((note, i) => <Text style={styles.note} key={i}>{note}</Text>)}
                  {props.lotReview && props.onRefreshCook && demand.candidateLots.map(({ lotId }) => {
                    const item = pantryByLot.get(lotId);
                    if (!item || item.productId !== demand.productId) return null;
                    const detail = [item.location ?? "No location", quantity(item.remaining, item.unit),
                      item.openedAt && "opened", item.effectiveExpiry?.date].filter(Boolean).join(" · ");
                    return <SmallButton key={lotId}
                      label={`Check ${item.displayName} in Kitchen · ${detail}`}
                      text={`Check in Kitchen · ${detail}`}
                      disabled={props.busy || props.pantryPending || reviewedPreviewDirty || reviewedServingsDirty}
                      onPress={() => setLotCheck({ item, note: "" })}
                    />;
                  })}
                  {review?.estimates[index]?.map((conversion, i) => (
                    <Text style={styles.warningText} key={i}>Estimated stock conversion · {conversion}</Text>
                  ))}
                  {demand.ingredientStatus === "estimated" ? (
                    <Text style={styles.warningText}>Estimated quantity conversion is used for this ingredient.</Text>
                  ) : null}
                  {demand.conversionGapLotIds.length > 0 ? (
                    <Text style={styles.warningText}>Conversion evidence missing for {demand.conversionGapLotIds.length} lot{demand.conversionGapLotIds.length === 1 ? "" : "s"}.</Text>
                  ) : null}
                  {(recipeIngredient?.substitutions?.length ?? 0) > 0 ? (
                    <>
                      <Text style={styles.note}>Ingredient choice</Text>
                      <View style={styles.identityList}>
                        <SmallButton
                          label={`Original · ${pantryNameByProduct.get(recipeIngredient!.productId) ?? recipeIngredient!.productId}${selectedIngredientChoice ? "" : " ✓"}`}
                          text={`Original · ${pantryNameByProduct.get(recipeIngredient!.productId) ?? recipeIngredient!.productId}${selectedIngredientChoice ? "" : " ✓"}`}
                          disabled={props.busy}
                          onPress={() => {
                            const nextSelections = { ...reviewedSelectionByPath };
                            delete nextSelections[pathKey];
                            setReviewedIngredientAmounts((current) => ({
                              preview: props.preview,
                              byPath: Object.fromEntries(reviewedDemandAmounts.map((entry) => [
                                entry.pathKey,
                                entry.pathKey === pathKey ? String(entry.demand.required.value) : entry.input,
                              ])),
                              selectionByPath: nextSelections,
                              appliedOverrides: current.appliedOverrides,
                            }));
                            setLinkedMovementSelection({ preview: props.preview, byPath: {} });
                            props.onReviewedIngredientAmountsChange?.();
                          }}
                        />
                        {recipeIngredient!.substitutions!.map((substitution) => {
                          const selected = selectedIngredientChoice?.kind === "substitution"
                            && selectedIngredientChoice.substitutionId === substitution.id;
                          const substituteName = pantryNameByProduct.get(substitution.productId) ?? substitution.productId;
                          return (
                            <View key={substitution.id}>
                              <Text style={styles.note}>
                                Saved amount · {quantity(substitution.quantity.value, substitution.quantity.unit)}
                                {" · "}{substitution.provenance.kind.replace(/_/g, " ")}
                                {substitution.provenance.reference ? ` · ${substitution.provenance.reference}` : ""}
                                {substitution.provenance.note ? ` · ${substitution.provenance.note}` : ""}
                              </Text>
                              <SmallButton
                                label={`Substitute · ${substituteName} · ${substitution.status}${selected ? " ✓" : ""}`}
                                text={`Substitute · ${substituteName} · ${substitution.status}${selected ? " ✓" : ""}`}
                                disabled={props.busy}
                                onPress={() => {
                                  const nextSelections = {
                                    ...reviewedSelectionByPath,
                                    [pathKey]: { kind: "substitution" as const, substitutionId: substitution.id },
                                  };
                                  setReviewedIngredientAmounts((current) => ({
                                    preview: props.preview,
                                    byPath: Object.fromEntries(reviewedDemandAmounts.map((entry) => [
                                      entry.pathKey,
                                      entry.pathKey === pathKey ? String(entry.demand.required.value) : entry.input,
                                    ])),
                                    selectionByPath: nextSelections,
                                    appliedOverrides: current.appliedOverrides,
                                  }));
                                  setLinkedMovementSelection({ preview: props.preview, byPath: {} });
                                  props.onReviewedIngredientAmountsChange?.();
                                }}
                              />
                            </View>
                          );
                        })}
                      </View>
                    </>
                  ) : null}
                  {priorUseMovements.length > 0 ? (
                    <>
                      <Text style={styles.note}>Prior recorded use</Text>
                      <View style={styles.identityList}>
                        {priorUseMovements.map((movement) => {
                          const selected = selectedLinkedMovementId === movement.id;
                          const selectedForAnotherDemand = Object.entries(linkedMovementByPath).some(
                            ([otherPath, movementId]) => otherPath !== pathKey && movementId === movement.id,
                          );
                          return (
                            <SmallButton
                              key={movement.id}
                              label={`${selected ? "Unlink" : "Link"} prior use of ${quantity(movement.quantity, movement.unit)} ${movement.displayName} from ${movement.occurredAt}`}
                              text={`${selected ? "Linked" : "Link"} ${quantity(movement.quantity, movement.unit)} · ${new Date(movement.occurredAt).toLocaleString()}`}
                              disabled={props.busy || selectedForAnotherDemand}
                              onPress={() => setLinkedMovementSelection((current) => {
                                const currentByPath = current.preview === props.preview ? current.byPath : {};
                                const next = Object.fromEntries(
                                  Object.entries(currentByPath).filter(([, movementId]) => movementId !== movement.id),
                                );
                                if (!selected) next[pathKey] = movement.id;
                                return { preview: props.preview, byPath: next };
                              })}
                            />
                          );
                        })}
                      </View>
                    </>
                  ) : null}
                </View>
              );
            })}
            {props.olderRecordedUseCount ? (
              <Text style={styles.note}>{props.olderRecordedUseCount} older history movement{props.olderRecordedUseCount === 1 ? "" : "s"} loaded for ingredient selection.</Text>
            ) : null}
            {props.olderRecordedUseError ? (
              <Text style={styles.error}>Could not load older recorded use: {props.olderRecordedUseError}</Text>
            ) : null}
            {props.olderRecordedUseLoading ? <Text style={styles.note}>Loading older recorded use…</Text> : null}
            {props.olderRecordedUseAvailable && props.onLoadOlderRecordedUse ? (
              <Button
                label="Load older recorded use"
                secondary
                disabled={props.busy || props.olderRecordedUseLoading}
                onPress={props.onLoadOlderRecordedUse}
              />
            ) : null}
            {reviewedPreviewDirty || reviewedServingsDirty ? (
              <Button
                label={reviewedServingsDirty
                  ? reviewedPreviewDirty
                    ? "Update recipe preview"
                    : "Update preview for servings"
                  : reviewedSelectionsDirty
                    ? "Update preview with ingredient choices"
                    : "Update preview with reviewed amounts"}
                secondary
                disabled={props.busy || !reviewedAmountsValid || reviewedServingCount === null}
                onPress={() => {
                  if (!props.preview || !reviewedAmountsValid || reviewedServingCount === null) return;
                  const appliedOverrideByPath = new Map(
                    (reviewedIngredientAmounts.appliedOverrides ?? [])
                      .map((override) => [ingredientPathKey(override.ingredientPath), override]),
                  );
                  const overrides = reviewedDemandAmounts.flatMap(({ demand, pathKey, value }) => {
                    const current = appliedOverrideByPath.get(pathKey);
                    const selection = reviewedSelectionByPath[pathKey];
                    const selectionChanged = JSON.stringify(selection ?? null)
                      !== JSON.stringify(current?.selection ?? null);
                    const quantityChanged = value === null || Math.abs(value - demand.required.value) > EPSILON;
                    const quantityOverride = selectionChanged
                      ? undefined
                      : quantityChanged
                        ? { value: value!, unit: demand.required.unit }
                        : reviewedServingsDirty
                          ? undefined
                          : current?.quantity;
                    if (!selection && !quantityOverride) return [];
                    return [{
                      ingredientPath: [...demand.ingredientPath],
                      ...(selection ? { selection } : {}),
                      ...(quantityOverride ? { quantity: quantityOverride } : {}),
                    }];
                  });
                  setReviewedIngredientAmounts({
                    preview: props.preview,
                    byPath: Object.fromEntries(reviewedDemandAmounts.map(({ pathKey, input }) => [pathKey, input])),
                    selectionByPath: reviewedSelectionByPath,
                    ...(overrides.length > 0 ? { appliedOverrides: overrides } : {}),
                  });
                  props.onPreviewRecipe(
                    { ...props.preview.recipe, servings: reviewedServingCount },
                    overrides,
                  );
                }}
              />
            ) : null}
            {reviewedServingCount === null ? (
              <Text style={styles.warningText}>Servings must be a positive number.</Text>
            ) : null}
            {!reviewedAmountsValid ? (
              <Text style={styles.warningText}>Actual ingredient amounts must be positive numbers.</Text>
            ) : null}
            {props.shoppingRecoveryNeeded ? (
              <Text style={styles.warningText}>Resolve the queued shopping change in Kitchen before adding ingredients.</Text>
            ) : null}
            {hasShoppingRequirements ? (
              <Button
                label="Add missing to Shopping"
                secondary
                disabled={props.shoppingRecoveryNeeded || props.busy || reviewedPreviewDirty || reviewedServingsDirty || !reviewedAmountsValid}
                onPress={() => reviewedOverrides
                  ? props.onAddMissingToShopping(props.preview!, reviewedOverrides)
                  : props.onAddMissingToShopping(props.preview!)}
              />
            ) : null}
            {cookInputs ? (
              <View style={styles.card}>
                <Text style={styles.strong}>{reviewedPreviewDirty || reviewedServingsDirty
                  ? "Previous ingredient use · update preview" : "Review ingredient use"}</Text>
                {cookInputs.map((input) => {
                  if ("linkedMovementId" in input) {
                    const movement = movementById.get(input.linkedMovementId);
                    return (
                      <Text style={styles.note} key={`${input.ingredientPath.join("/")}:${input.linkedMovementId}`}>
                        Already used {movement ? quantity(movement.quantity, movement.unit) : "recorded amount"} from {movement?.displayName ?? input.linkedMovementId} · linked prior record
                      </Text>
                    );
                  }
                  const pantryItem = pantryByLot.get(input.lotId);
                  return (
                    <Text style={styles.note} key={`${input.ingredientPath.join("/")}:${input.lotId}`}>
                      Use {quantity(input.quantity, input.unit)} from {pantryItem?.displayName ?? input.lotId}
                      {pantryItem?.location ? ` · ${pantryItem.location}` : ""}
                      {pantryItem?.openedAt ? " · opened" : ""}
                      {pantryItem?.printedExpiry ? ` · ${pantryItem.printedExpiry.labelType ? labelNames[pantryItem.printedExpiry.labelType] : "printed"} ${pantryItem.printedExpiry.date} (${pantryItem.printedExpiry.source})` : ""}
                      {pantryItem?.effectiveExpiry?.basis.includes("opened_shelf_life")
                        ? ` · opening estimate ${pantryItem.effectiveExpiry.date}` : ""}
                      {pantryItem?.freshnessAssessment?.assessment === "use_soon" ? " · use soon" : ""}
                    </Text>
                  );
                })}
                <Text style={styles.note}>Prepared yield {quantity(props.preview.servings, "piece")}</Text>
                <Button
                  label={`Cook ${props.preview.recipe.name}`}
                  disabled={props.busy || reviewedPreviewDirty || reviewedServingsDirty || !reviewedAmountsValid}
                  onPress={() => reviewedOverrides
                    ? props.onCookRecipe(props.preview!, cookInputs, reviewedOverrides)
                    : props.onCookRecipe(props.preview!, cookInputs)}
                />
              </View>
            ) : props.pantryPending ? (
              <Button label="Review queued changes in Kitchen" secondary disabled={props.busy} onPress={props.onBack} />
            ) : (
              <Text style={styles.warningText}>Cooking needs complete recipe evidence and enough convertible stock.</Text>
            )}
          </View>
        ) : null}


        {matchingRecipeSuggestions.map((suggestion) => {
          const advice = reviews.get(suggestion)!;
          const recipe = {
            ...suggestion.recipe,
            servings: suggestion.servings,
          };
          return (
            <View style={styles.card} key={`${recipe.id}@${recipe.version}`}>
              <Text style={styles.strong}>{recipe.name}</Text>
              {advice.inputs && advice.prioritized.length > 0 &&
                <Text style={styles.note}>Uses {advice.prioritized.join(", ")} marked use soon</Text>}
              <Text style={advice.check ? styles.warningText : styles.note}>{advice.summary}</Text>
              <Button
                label={`${props.selectedRecipeId === recipe.id ? "Previewing" : "Preview"} ${recipe.name}`}
                secondary
                disabled={props.busy}
                onPress={() => showRecipe(recipe)}
              />
            </View>
          );
        })}

        {matchingRecipes.filter(recipe => props.failedRecipeIds?.includes(recipe.id)
          || (!props.failedRecipeIds && !matchingRecipeSuggestions.length)).map(recipe => (
          <View key={recipe.id}>
            {!props.busy && props.failedRecipeIds?.includes(recipe.id) &&
              <Text style={styles.warningText}>Preview unavailable for {recipe.name}. Try again.</Text>}
            <Button
              label={`${props.selectedRecipeId === recipe.id ? "Previewing" : "Preview"} ${recipe.name}`}
              secondary
              disabled={props.busy}
              onPress={() => showRecipe(recipe)}
            />
          </View>
        ))}
        {props.onLoadRecipeForEdit ? matchingRecipes.filter(recipe =>
          !focused.length || focused.some(item => item.recipe.id === recipe.id)).map((recipe) => (
          <View key={`edit-${recipe.id}`}>
            <SmallButton
              label={`Edit recipe ${recipe.name}`}
              text={`Edit ${recipe.name} · version ${recipe.version}`}
              disabled={formBusy}
              onPress={() => { void beginRecipeEdit(recipe); }}
            />
            <SmallButton
              label={`Copy recipe ${recipe.name}`}
              text={`Make a copy of ${recipe.name}`}
              disabled={formBusy}
              onPress={() => { void beginRecipeEdit(recipe, true); }}
            />
            {recipe.version > 1 ? (
              <>
                <SmallButton
                  label={`Browse versions of ${recipe.name}`}
                  text={recipeHistorySelection?.recipeId === recipe.id ? "Hide earlier versions" : "Restore an earlier version"}
                  disabled={formBusy}
                  onPress={() => recipeHistorySelection?.recipeId === recipe.id
                    ? closeRecipeHistory()
                    : void showRecipeHistory(recipe)}
                />
                {recipeHistorySelection?.recipeId === recipe.id ? (
                  <View style={styles.card}>
                    <Text style={styles.note}>
                      Latest version {recipe.version}. Choose an earlier version from 1 to {recipe.version - 1}.
                      Saving it creates version {recipe.version + 1}.
                    </Text>
                    {recipeHistorySelection.loading ? (
                      <Text style={styles.note}>Loading earlier recipe versions…</Text>
                    ) : null}
                    {recipeHistorySelection.error ? (
                      <>
                        <Text style={styles.warningText}>Could not load earlier versions. {recipeHistorySelection.error}</Text>
                        <SmallButton
                          label={`Retry earlier versions of ${recipe.name}`}
                          text="Retry version list"
                          disabled={formBusy}
                          onPress={() => { void showRecipeHistory(recipe, recipeHistorySelection.versionInput); }}
                        />
                      </>
                    ) : null}
                    {recipeHistorySelection.versions ? (
                      recipeHistorySelection.versions.length > 0 ? (
                        <View style={styles.identityList}>
                          {recipeHistorySelection.versions.map((version) => (
                            <SmallButton
                              key={version.version}
                              label={`Restore version ${version.version} of ${recipe.name}`}
                              text={`Version ${version.version} · ${version.name} · ${version.servings} servings${String(version.version) === recipeHistorySelection.versionInput ? " ✓" : ""}`}
                              disabled={formBusy}
                              onPress={() => setRecipeHistorySelection((current) => current?.recipeId === recipe.id
                                ? { ...current, versionInput: String(version.version) } : current)}
                            />
                          ))}
                        </View>
                      ) : <Text style={styles.warningText}>No earlier saved versions are available.</Text>
                    ) : null}
                    <TextInput
                      accessibilityLabel={`Earlier version of ${recipe.name}`}
                      style={styles.correctionInput}
                      value={recipeHistorySelection.versionInput}
                      keyboardType="number-pad"
                      editable={!formBusy}
                      onChangeText={(versionInput) => setRecipeHistorySelection((current) => current?.recipeId === recipe.id
                        ? { ...current, versionInput } : current)}
                    />
                    {recipeHistorySelection.versions && recipeHistorySelection.versionInput.trim()
                      && !recipeHistorySelection.versions.some((version) => String(version.version) === recipeHistorySelection.versionInput.trim()) ? (
                        <Text style={styles.warningText}>That earlier version is absent from the saved version list.</Text>
                      ) : null}
                    <SmallButton
                      label={`Load earlier version of ${recipe.name}`}
                      text="Load earlier version to edit"
                      disabled={formBusy || recipeHistorySelection.loading
                        || !/^[1-9]\d*$/.test(recipeHistorySelection.versionInput.trim())
                        || !Number.isSafeInteger(Number(recipeHistorySelection.versionInput.trim()))
                        || Number(recipeHistorySelection.versionInput.trim()) >= recipe.version
                        || (recipeHistorySelection.versions !== null && !recipeHistorySelection.versions.some(
                          (version) => String(version.version) === recipeHistorySelection.versionInput.trim()))}
                      onPress={() => {
                        const historicalVersion = Number(recipeHistorySelection.versionInput.trim());
                        void beginRecipeEdit(recipe, false, historicalVersion);
                      }}
                    />
                  </View>
                ) : null}
              </>
            ) : null}
          </View>
        )) : null}
        <Text style={styles.sectionTitle}>{editingRecipe
          ? editingRecipe.restoringVersion !== undefined
            ? `Restore ${editingRecipe.name} · version ${editingRecipe.restoringVersion} into version ${editingRecipe.version + 1}`
            : `Edit ${editingRecipe.name} · version ${editingRecipe.version}`
          : copyingRecipe ? `Copy ${copyingRecipe.name} as a new recipe` : "Save a pantry recipe"}</Text>
        {editingRecipe?.restoringVersion !== undefined ? (
          <Text style={styles.note}>Review or change the earlier recipe before saving. Existing versions remain available.</Text>
        ) : null}
        {loadingRecipeEdit ? <Text style={styles.note}>Loading saved recipe…</Text> : null}
        {recipeEditError ? <Text style={styles.warningText}>{recipeEditError}</Text> : null}
        {editingRecipe || copyingRecipe || loadingRecipeEdit ? (
          <Button label="Cancel recipe editing" secondary disabled={props.busy} onPress={resetRecipeForm} />
        ) : null}
        {pantryProducts.length === 0 && availableSavedRecipes.length === 0 && !editingRecipe && !copyingRecipe ? (
          <Text style={styles.empty}>Add pantry stock before saving a recipe.</Text>
        ) : (
          <>
            {pantryProducts.length === 0 ? (
              <Text style={styles.note}>No stocked products are available. You can keep existing ingredients or use a saved recipe.</Text>
            ) : null}
            <TextInput
              accessibilityLabel="Recipe name"
              style={styles.productSearch}
              value={recipeName}
              onChangeText={setRecipeName}
              editable={!formBusy}
              placeholder="Recipe name"
            />
            <View style={styles.correctionRow}>
              <Text style={styles.label}>Servings</Text>
              <TextInput
                accessibilityLabel="Recipe servings"
                style={styles.correctionInput}
                value={servingsInput}
                onChangeText={setServingsInput}
                editable={!formBusy}
                keyboardType="decimal-pad"
              />
            </View>
            {recipeIngredients.map((ingredient, index) => {
              if (ingredient.kind === "recipe") {
                const referencedRecipe = props.recipes.find((recipe) => recipe.id === ingredient.recipeId);
                const versionHistory = ingredientVersionHistory?.ingredientKey === ingredient.key
                  && ingredientVersionHistory.recipeId === ingredient.recipeId
                  ? ingredientVersionHistory : null;
                return (
                  <View style={styles.card} key={ingredient.key}>
                    <Text style={styles.strong}>Ingredient {index + 1} · saved recipe</Text>
                    <Text style={styles.note}>Selected · {referencedRecipe?.name ?? ingredient.recipeId} · pinned version {ingredient.recipeVersionInput}</Text>
                    <View style={styles.correctionRow}>
                      <Text style={styles.label}>Version</Text>
                      <TextInput
                        accessibilityLabel={`Recipe ingredient ${index + 1} saved recipe version`}
                        style={styles.correctionInput}
                        value={ingredient.recipeVersionInput ?? ""}
                        onChangeText={(recipeVersionInput) => setRecipeIngredients((current) => current.map((entry) =>
                          entry.key === ingredient.key ? { ...entry, recipeVersionInput } : entry
                        ))}
                        editable={!formBusy}
                        keyboardType="number-pad"
                      />
                    </View>
                    {props.onLoadRecipeVersions && ingredient.recipeId ? (
                      <SmallButton
                        label={`Show saved versions for ingredient ${index + 1}`}
                        text={versionHistory?.loading ? "Loading versions…" : "Show available versions"}
                        disabled={formBusy || versionHistory?.loading}
                        onPress={() => void showIngredientVersions(ingredient)}
                      />
                    ) : null}
                    {versionHistory?.error ? <Text style={styles.warningText}>{versionHistory.error}</Text> : null}
                    {versionHistory && !versionHistory.loading && !versionHistory.error ? (
                      <>
                        {versionHistory.versions.length === 0 ? (
                          <Text style={styles.warningText}>No saved versions are available.</Text>
                        ) : (
                          <View style={styles.identityList}>
                            {versionHistory.versions.map((version) => (
                              <SmallButton
                                key={version.version}
                                label={`Use saved recipe version ${version.version} for ingredient ${index + 1}`}
                                text={`Version ${version.version} · ${version.name} · ${version.servings} servings${String(version.version) === ingredient.recipeVersionInput ? " ✓" : ""}`}
                                disabled={formBusy}
                                onPress={() => setRecipeIngredients((current) => current.map((entry) =>
                                  entry.key === ingredient.key ? { ...entry, recipeVersionInput: String(version.version) } : entry
                                ))}
                              />
                            ))}
                          </View>
                        )}
                        {ingredient.recipeVersionInput && !versionHistory.versions.some((version) =>
                          String(version.version) === ingredient.recipeVersionInput
                        ) ? (
                          <Text style={styles.warningText}>The pinned version is absent from the saved version list. Choose an available version or check the number.</Text>
                        ) : null}
                      </>
                    ) : null}
                    <View style={styles.correctionRow}>
                      <Text style={styles.label}>Servings from saved recipe</Text>
                      <TextInput
                        accessibilityLabel={`Recipe ingredient ${index + 1} saved recipe servings`}
                        style={styles.correctionInput}
                        value={ingredient.recipeServingsInput ?? ""}
                        onChangeText={(recipeServingsInput) => setRecipeIngredients((current) => current.map((entry) =>
                          entry.key === ingredient.key ? { ...entry, recipeServingsInput } : entry
                        ))}
                        editable={!formBusy}
                        keyboardType="decimal-pad"
                      />
                    </View>
                    <Text style={styles.note}>The selected version stays fixed even when the saved recipe changes later.</Text>
                    <View style={styles.identityList}>
                      {availableSavedRecipes.map((recipe) => (
                        <SmallButton
                          key={recipe.id}
                          label={`Use saved recipe ${recipe.name} as ingredient ${index + 1}`}
                          text={recipe.id === ingredient.recipeId ? `${recipe.name} ✓` : recipe.name}
                          disabled={formBusy}
                          onPress={() => {
                            clearIngredientVersionHistory();
                            setRecipeIngredients((current) => current.map((entry) =>
                              entry.key === ingredient.key
                                ? { ...entry, recipeId: recipe.id, recipeVersionInput: String(recipe.version), recipeServingsInput: String(recipe.servings) }
                                : entry
                            ));
                          }}
                        />
                      ))}
                    </View>
                    <SmallButton
                      label={`Remove recipe ingredient ${index + 1}`}
                      text="Remove ingredient"
                      disabled={formBusy}
                      onPress={() => {
                        clearIngredientVersionHistory();
                        setRecipeIngredients((current) => current.filter((entry) => entry.key !== ingredient.key));
                      }}
                    />
                  </View>
                );
              }
              const selectedProduct = pantryProducts.find((item) => item.productId === ingredient.productId)
                ?? (!ingredient.productId ? pantryProducts[0] : undefined);
              const substitutionProductIds = new Set(ingredient.substitutions.map((substitution) => substitution.productId));
              const availableSubstitution = pantryProducts.find((item) =>
                item.productId !== selectedProduct?.productId && !substitutionProductIds.has(item.productId)
              );
              return (
                <View style={styles.card} key={ingredient.key}>
                  <Text style={styles.strong}>Ingredient {index + 1}</Text>
                  <View style={styles.correctionRow}>
                    <Text style={styles.label}>Amount</Text>
                    <TextInput
                      accessibilityLabel={`Recipe ingredient ${index + 1} amount`}
                      style={styles.correctionInput}
                      value={ingredient.quantityInput}
                      onChangeText={(value) => setRecipeIngredients((current) => current.map((entry) =>
                        entry.key === ingredient.key ? { ...entry, quantityInput: value } : entry
                      ))}
                      editable={!formBusy}
                      keyboardType="decimal-pad"
                    />
                    <Text style={styles.label}>{ingredient.unit ?? selectedProduct?.unit}</Text>
                  </View>
                  <Text style={styles.note}>Selected · {selectedProduct?.displayName ?? (ingredient.productId || "Choose a product")}</Text>
                  {ingredient.productId && !selectedProduct ? (
                    <Text style={styles.warningText}>This ingredient is absent from current pantry stock. Keep it or choose a stocked product.</Text>
                  ) : null}
                  <View style={styles.identityList}>
                    {pantryProducts.map((item) => (
                      <SmallButton
                        key={item.productId}
                        label={`Use ${item.displayName} as recipe ingredient ${index + 1}`}
                        text={item.productId === selectedProduct?.productId ? `${item.displayName} ✓` : item.displayName}
                        disabled={formBusy}
                        onPress={() => setRecipeIngredients((current) => current.map((entry) =>
                          entry.key === ingredient.key
                            ? {
                                ...entry,
                                productId: item.productId,
                                unit: item.unit,
                                substitutions: entry.substitutions.filter(
                                  (substitution) => substitution.productId !== item.productId,
                                ),
                              }
                            : entry
                        ))}
                      />
                    ))}
                  </View>
                  {ingredient.substitutions.map((substitution, substitutionIndex) => {
                    const substitutionProduct = pantryProducts.find(
                      (item) => item.productId === substitution.productId,
                    );
                    return (
                      <View key={substitution.key}>
                        <Text style={styles.note}>Substitution {substitutionIndex + 1}</Text>
                        <View style={styles.correctionRow}>
                          <Text style={styles.label}>Amount</Text>
                          <TextInput
                            accessibilityLabel={`Recipe ingredient ${index + 1} substitution ${substitutionIndex + 1} amount`}
                            style={styles.correctionInput}
                            value={substitution.quantityInput}
                            onChangeText={(value) => setRecipeIngredients((current) => current.map((entry) =>
                              entry.key === ingredient.key
                                ? {
                                    ...entry,
                                    substitutions: entry.substitutions.map((candidate) =>
                                      candidate.key === substitution.key
                                        ? {
                                            ...candidate,
                                            quantityInput: value,
                                            ...(candidate.id ? { status: "estimated" as const, provenance: { kind: "recipe_author" as const } } : {}),
                                          }
                                        : candidate
                                    ),
                                  }
                                : entry
                            ))}
                            editable={!formBusy}
                            keyboardType="decimal-pad"
                          />
                          <Text style={styles.label}>{substitution.unit ?? substitutionProduct?.unit}</Text>
                        </View>
                        <Text style={styles.note}>Selected · {substitutionProduct?.displayName ?? substitution.productId}</Text>
                        {!substitutionProduct ? (
                          <Text style={styles.warningText}>This substitution is absent from current pantry stock. Keep it or choose a stocked product.</Text>
                        ) : null}
                        <View style={styles.identityList}>
                          {pantryProducts
                            .filter((item) => item.productId !== selectedProduct?.productId)
                            .map((item) => (
                              <SmallButton
                                key={item.productId}
                                label={`Use ${item.displayName} as substitution ${substitutionIndex + 1} for recipe ingredient ${index + 1}`}
                                text={item.productId === substitution.productId ? `${item.displayName} ✓` : item.displayName}
                                disabled={
                                  props.busy
                                  || (
                                    item.productId !== substitution.productId
                                    && substitutionProductIds.has(item.productId)
                                  )
                                }
                                onPress={() => setRecipeIngredients((current) => current.map((entry) =>
                                  entry.key === ingredient.key
                                    ? {
                                        ...entry,
                                        substitutions: entry.substitutions.map((candidate) =>
                                          candidate.key === substitution.key
                                            ? {
                                                ...candidate,
                                                productId: item.productId,
                                                unit: item.unit,
                                                ...(candidate.id ? { status: "estimated" as const, provenance: { kind: "recipe_author" as const } } : {}),
                                              }
                                            : candidate
                                        ),
                                      }
                                    : entry
                                ))}
                              />
                            ))}
                        </View>
                        <SmallButton
                          label={`Remove substitution ${substitutionIndex + 1} from recipe ingredient ${index + 1}`}
                          text="Remove substitution"
                          disabled={formBusy}
                          onPress={() => setRecipeIngredients((current) => current.map((entry) =>
                            entry.key === ingredient.key
                              ? {
                                  ...entry,
                                  substitutions: entry.substitutions.filter(
                                    (candidate) => candidate.key !== substitution.key,
                                  ),
                                }
                              : entry
                          ))}
                        />
                      </View>
                    );
                  })}
                  <SmallButton
                    label={`Add substitution for recipe ingredient ${index + 1}`}
                    text="Add substitution"
                    disabled={props.busy || !availableSubstitution}
                    onPress={() => {
                      if (!availableSubstitution) return;
                      const key = nextRecipeSubstitutionKey;
                      setNextRecipeSubstitutionKey(key + 1);
                      setRecipeIngredients((current) => current.map((entry) =>
                        entry.key === ingredient.key
                          ? {
                              ...entry,
                              substitutions: [...entry.substitutions, {
                                key,
                                productId: availableSubstitution.productId,
                                quantityInput: "1",
                              }],
                            }
                          : entry
                      ));
                    }}
                  />
                  {recipeIngredients.length > 1 || availableSavedRecipes.length > 0 ? (
                    <SmallButton
                      label={`Remove recipe ingredient ${index + 1}`}
                      text="Remove ingredient"
                      disabled={formBusy}
                      onPress={() => setRecipeIngredients((current) => current.filter((entry) => entry.key !== ingredient.key))}
                    />
                  ) : null}
                </View>
              );
            })}
            <Button
              label="Add recipe ingredient"
              secondary
              disabled={formBusy}
              onPress={() => {
                const key = nextRecipeIngredientKey;
                setNextRecipeIngredientKey(key + 1);
                setRecipeIngredients((current) => [
                  ...current,
                  { key, productId: "", quantityInput: "1", substitutions: [] },
                ]);
              }}
            />
            {availableSavedRecipes.length > 0 ? (
              <Button
                label="Add saved recipe ingredient"
                secondary
                disabled={formBusy}
                onPress={() => {
                  const key = nextRecipeIngredientKey;
                  const recipe = availableSavedRecipes[0];
                  setNextRecipeIngredientKey(key + 1);
                  setRecipeIngredients((current) => [...current, {
                    key,
                    kind: "recipe",
                    recipeId: recipe.id,
                    recipeVersionInput: String(recipe.version),
                    recipeServingsInput: String(recipe.servings),
                    productId: "",
                    quantityInput: "1",
                    substitutions: [],
                  }]);
                }}
              />
            ) : null}
            <Button
              label="Save recipe and preview"
              disabled={formBusy || !canSave}
              onPress={() => {
                if (servings === null || recipeIngredientDrafts.some((ingredient) => ingredient === null)) return;
                const requestId = recipeEditRequestId.current;
                const result = props.onSaveRecipe({
                  name: recipeName.trim(),
                  servings,
                  ...(editingRecipe ? { editing: { id: editingRecipe.id, version: editingRecipe.version } } : {}),
                  ...(copyingRecipe ? { creatingId: copyingRecipe.id } : {}),
                  ingredients: recipeIngredientDrafts.filter((ingredient): ingredient is NonNullable<typeof ingredient> => ingredient !== null),
                });
                if (result) void result.then((saved) => {
                  if (saved && requestId === recipeEditRequestId.current && (editingRecipe || copyingRecipe)) resetRecipeForm();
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
