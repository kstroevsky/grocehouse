import { productNutritionSchema, quantitySchema, type ProductNutrition } from "@groceries/contracts";
import { normalizeQuantity, packageDeclarations } from "@groceries/domain";
import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import type { ManualProductFieldRequest, ProductDetail, UsdaFoodCandidate } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { formatProductValue } from "../ui/displayFormatting";

type ManualNutriments = Extract<ManualProductFieldRequest, { fieldName: "nutriments" }>['value'];

const PRODUCT_FACT_LABELS: Record<string, string> = {
  product_name: "Product name",
  brand: "Brand",
  quantity_text: "Package quantity",
  package_quantity: "Parsed package quantity",
  pack_count: "Pack count",
  ingredients: "Ingredients",
  allergens: "Allergens",
  nutriments: "Nutrition",
};

const nutrientLabels = { energyKcal: "Energy", proteinG: "Protein", fatG: "Fat", carbohydrateG: "Carbohydrates" };

function canonicalFactValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonicalFactValue).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalFactValue(record[key])}`).join(",")}}`;
}

function usableFactValue(detail: ProductDetail, fieldName: string): unknown {
  const fields = detail.fields.filter((field) => !field.stale && field.fieldName === fieldName && field.provider !== "keenable" && field.provider !== "usda_fooddata_central");
  const override = fields.find((field) => field.userOverride);
  if (override) return override.value;

  const values = fields
    .map((field) => field.value)
    .filter((value) => value !== null && value !== undefined);
  if (values.length === 0) return undefined;
  const firstValue = canonicalFactValue(values[0]);
  return values.every((value) => canonicalFactValue(value) === firstValue) ? values[0] : undefined;
}

function hasUsableFact(detail: ProductDetail, fieldNames: readonly string[]): boolean {
  return fieldNames.some((fieldName) => usableFactValue(detail, fieldName) !== undefined);
}

function NutritionDecisions({ panel }: { panel: ProductNutrition }) {
  if (!panel.sources.length) return null;
  if (!panel.basisUnit) return <Text style={styles.note}>Check the reference amount and units on the nutrition label.</Text>;
  return (
    <View style={styles.card}>
      <Text style={styles.strong}>Values used per 100 {panel.basisUnit}</Text>
      {panel.components.map(component => {
        const providers = panel.sources.filter(source => component.sourceIds.includes(source.enrichmentFieldId))
          .map(source => source.provider);
        const reason = component.decision === "conflict" ? "Sources disagree"
          : component.decision === "unknown" ? "Marked unknown" : "Unknown";
        const value = component.per100 === null ? reason : `${component.per100} ${component.unit}`;
        return <Text style={styles.note} key={component.key}>
          {nutrientLabels[component.key]} · {value}{providers.length ? ` · ${[...new Set(providers)].join(", ")}` : ""}
        </Text>;
      })}
    </View>
  );
}

function PackageNotes({ label }: { label: string }) {
  const { net, drained, servings, review } = packageDeclarations(label);
  if (review) return <Text style={styles.note}>Check the package label before using this quantity.</Text>;
  return (
    <>
      {net?.each ? <Text style={styles.note}>{net.count} items × {net.each.value} {net.each.unit}</Text> : null}
      {net ? <Text style={styles.note}>Net content · {net.total.value} {net.total.unit}</Text> : null}
      {drained ? <Text style={styles.note}>Drained weight · {drained.value} {drained.unit}</Text> : null}
      {servings ? <Text style={styles.note}>Declared servings · {servings}</Text> : null}
    </>
  );
}

function productFactCoverage(detail: ProductDetail, nutrition?: ProductNutrition): Array<{ label: string; status: string }> {
  const known = nutrition?.components.filter(component => component.per100 !== null).length ?? 0;
  const coverage = [
    { label: "Ingredients", status: hasUsableFact(detail, ["ingredients"]) ? "Known" : "Unknown" },
    { label: "Allergens", status: hasUsableFact(detail, ["allergens"]) ? "Known" : "Unknown" },
    { label: nutrition?.basisUnit ? `Nutrition per 100 ${nutrition.basisUnit}` : "Nutrition coverage",
      status: known === 0 ? "Unknown" : known === 4 ? "Known" : `Partial · ${known}/4 core fields` },
  ];
  if (detail.product.kind === "packaged") {
    const label = usableFactValue(detail, "quantity_text");
    const pack = typeof label === "string" ? packageDeclarations(label).net : undefined;
    const saved = quantitySchema.safeParse(usableFactValue(detail, "package_quantity"));
    const amount = saved.success ? normalizeQuantity(saved.data) : undefined;
    const total = pack && normalizeQuantity(pack.total);
    const count = usableFactValue(detail, "pack_count");
    const checkAmount = amount && typeof label === "string" && (!total || total.unit !== amount.unit
      || total.value.toPrecision(12) !== amount.value.toPrecision(12));
    const checkCount = pack?.count && count !== undefined && count !== pack.count;
    coverage.unshift(
      { label: "Package quantity", status: checkAmount ? "Check label" : total || amount ? "Known" : "Unknown" },
      { label: "Pack count", status: checkCount ? "Check label" : pack?.count || count !== undefined ? "Known" : "Unknown" },
    );
  }
  return coverage;
}

function manualOverrideValue(detail: ProductDetail, fieldName: string): unknown {
  return detail.fields.find((field) => field.fieldName === fieldName && field.provider === "manual" && field.userOverride)?.value;
}

function manualTextValue(detail: ProductDetail, fieldName: "ingredients" | "allergens"): string {
  const value = manualOverrideValue(detail, fieldName);
  return typeof value === "string" ? value : "";
}

function manualNutrimentsValue(detail: ProductDetail): ManualNutriments {
  const value = manualOverrideValue(detail, "nutriments");
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const nutrient = (key: keyof ManualNutriments) => {
    const candidate = record[key];
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : null;
  };
  return {
    "energy-kcal_100g": nutrient("energy-kcal_100g"),
    proteins_100g: nutrient("proteins_100g"),
    fat_100g: nutrient("fat_100g"),
    carbohydrates_100g: nutrient("carbohydrates_100g"),
  };
}

function parseOptionalNonnegativeNumber(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed.replace(",", "."));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function manualNutrimentsFromInputs(inputs: {
  energy: string;
  proteins: string;
  fat: string;
  carbohydrates: string;
}): ManualNutriments | undefined {
  const energy = parseOptionalNonnegativeNumber(inputs.energy);
  const proteins = parseOptionalNonnegativeNumber(inputs.proteins);
  const fat = parseOptionalNonnegativeNumber(inputs.fat);
  const carbohydrates = parseOptionalNonnegativeNumber(inputs.carbohydrates);
  if (energy === undefined || proteins === undefined || fat === undefined || carbohydrates === undefined) return undefined;
  if (energy === null && proteins === null && fat === null && carbohydrates === null) return undefined;
  return {
    "energy-kcal_100g": energy,
    proteins_100g: proteins,
    fat_100g: fat,
    carbohydrates_100g: carbohydrates,
  };
}

export function ProductDetailScreen(props: {
  detail: ProductDetail;
  busy: boolean;
  usdaQuery: string;
  usdaCandidates: UsdaFoodCandidate[];
  message: string | null;
  error: string | null;
  onRefreshPrices: () => void;
  onRefreshWebFacts: () => void;
  onSaveManualField: (field: ManualProductFieldRequest) => void;
  onUsdaQueryChange: (value: string) => void;
  onSearchGenericFood: () => void;
  onSelectGenericFood: (candidate: UsdaFoodCandidate) => void;
  onBack: () => void;
}) {
  const product = props.detail.product;
  const sources = props.detail.fields.filter(field => field.provider !== "keenable");
  const reference = sources.find(field => field.provider === "usda_fooddata_central" && field.fieldName === "usda_description");
  const savedProductFacts = sources.filter(field => !field.stale && field.provider !== "usda_fooddata_central" && PRODUCT_FACT_LABELS[field.fieldName]);
  const nutrition = productNutritionSchema.safeParse(props.detail.nutrition).data;
  const factCoverage = productFactCoverage(props.detail, nutrition);
  const initialNutriments = manualNutrimentsValue(props.detail);
  const [ingredients, setIngredients] = useState(() => manualTextValue(props.detail, "ingredients"));
  const [allergens, setAllergens] = useState(() => manualTextValue(props.detail, "allergens"));
  const [energy, setEnergy] = useState(() => initialNutriments["energy-kcal_100g"]?.toString() ?? "");
  const [proteins, setProteins] = useState(() => initialNutriments.proteins_100g?.toString() ?? "");
  const [fat, setFat] = useState(() => initialNutriments.fat_100g?.toString() ?? "");
  const [carbohydrates, setCarbohydrates] = useState(() => initialNutriments.carbohydrates_100g?.toString() ?? "");
  const nutriments = manualNutrimentsFromInputs({ energy, proteins, fat, carbohydrates });

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Product details</Text>
        <View style={styles.card}>
          <Text style={styles.strong}>{product.displayName}</Text>
          <Text style={styles.note}>{product.kind === "generic" ? "Generic food" : "Packaged product"}</Text>
          <Text style={styles.note}>GTIN · {product.barcode ?? "No verified barcode"}</Text>
          {product.kind === "packaged" ? (
            <>
              <Button
                label={props.busy ? "Refreshing web facts…" : "Refresh web product facts"}
                secondary
                disabled={props.busy || !product.barcode}
                onPress={props.onRefreshWebFacts}
              />
              <Button
                label={props.busy ? "Refreshing prices…" : "Refresh public prices"}
                secondary
                disabled={props.busy || !product.barcode}
                onPress={props.onRefreshPrices}
              />
            </>
          ) : (
            <View style={styles.productPicker}>
              <Text style={styles.sectionTitle}>USDA FoodData Central</Text>
              <Text style={styles.note}>This household reference does not change pantry or recipe nutrition.</Text>
              {typeof reference?.value === "string" ? <Text style={styles.strong}>Saved reference · {reference.value}</Text> : null}
              <TextInput
                accessibilityLabel="Search USDA generic foods"
                placeholder="Search a generic food"
                value={props.usdaQuery}
                onChangeText={props.onUsdaQueryChange}
                style={styles.productSearch}
              />
              <Button label="Search USDA foods" secondary disabled={props.busy} onPress={props.onSearchGenericFood} />
              {props.usdaCandidates.map((candidate) => (
                <View style={styles.identityCard} key={candidate.fdcId}>
                  <Text style={styles.strong}>{candidate.description}</Text>
                  <Text style={styles.note}>{candidate.dataType}{candidate.foodCategory ? ` · ${candidate.foodCategory}` : ""}</Text>
                  <Button
                    label="Save as household reference"
                    disabled={props.busy}
                    onPress={() => props.onSelectGenericFood(candidate)}
                  />
                </View>
              ))}
            </View>
          )}
        </View>

        <Text style={styles.sectionTitle}>Product fact coverage</Text>
        <View style={styles.card}>
          {factCoverage.map((fact) => (
            <Text key={fact.label} style={styles.note}>{fact.label} · {fact.status}</Text>
          ))}
          <Text style={styles.note}>Unknown means no usable saved evidence is available for that fact.</Text>
        </View>

        {nutrition ? <NutritionDecisions panel={nutrition} /> : null}
        <Text style={styles.sectionTitle}>Saved product facts</Text>
        {savedProductFacts.map((field) => (
          <View style={styles.card} key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
            <Text style={styles.strong}>{PRODUCT_FACT_LABELS[field.fieldName]}</Text>
            <Text selectable style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
            {field.fieldName === "quantity_text" && typeof field.value === "string"
              ? <PackageNotes label={field.value} /> : null}
            <Text style={styles.note}>
              {field.provider} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}
              {field.confidence !== undefined ? ` · confidence ${Math.round(field.confidence * 100)}%` : ""}
              {field.userOverride ? " · user override" : ""}
            </Text>
          </View>
        ))}
        {savedProductFacts.length === 0 ? <Text style={styles.empty}>No saved product facts yet.</Text> : null}

        <Text style={styles.sectionTitle}>Manual corrections</Text>
        <View style={styles.card}>
          <Text style={styles.strong}>Ingredients</Text>
          <TextInput
            accessibilityLabel="Ingredients"
            multiline
            placeholder="Enter ingredients from the package"
            value={ingredients}
            onChangeText={setIngredients}
            style={styles.productSearch}
          />
          <Button
            label="Save ingredients"
            disabled={props.busy || !ingredients.trim()}
            onPress={() => props.onSaveManualField({ fieldName: "ingredients", value: ingredients.trim() })}
          />
        </View>
        <View style={styles.card}>
          <Text style={styles.strong}>Allergens</Text>
          <TextInput
            accessibilityLabel="Allergens"
            multiline
            placeholder="Enter declared allergens"
            value={allergens}
            onChangeText={setAllergens}
            style={styles.productSearch}
          />
          <Button
            label="Save allergens"
            disabled={props.busy || !allergens.trim()}
            onPress={() => props.onSaveManualField({ fieldName: "allergens", value: allergens.trim() })}
          />
        </View>
        <View style={styles.card}>
          <Text style={styles.strong}>Nutrition per 100 g</Text>
          <TextInput
            accessibilityLabel="Energy kcal per 100 g"
            keyboardType="decimal-pad"
            placeholder="Energy kcal"
            value={energy}
            onChangeText={setEnergy}
            style={styles.productSearch}
          />
          <TextInput
            accessibilityLabel="Protein per 100 g"
            keyboardType="decimal-pad"
            placeholder="Protein g"
            value={proteins}
            onChangeText={setProteins}
            style={styles.productSearch}
          />
          <TextInput
            accessibilityLabel="Fat per 100 g"
            keyboardType="decimal-pad"
            placeholder="Fat g"
            value={fat}
            onChangeText={setFat}
            style={styles.productSearch}
          />
          <TextInput
            accessibilityLabel="Carbohydrates per 100 g"
            keyboardType="decimal-pad"
            placeholder="Carbohydrates g"
            value={carbohydrates}
            onChangeText={setCarbohydrates}
            style={styles.productSearch}
          />
          <Text style={styles.note}>Leave unknown values blank. At least one non-negative value is required.</Text>
          <Button
            label="Save nutrition"
            disabled={props.busy || !nutriments}
            onPress={() => {
              if (nutriments) props.onSaveManualField({ fieldName: "nutriments", value: nutriments });
            }}
          />
        </View>

        <Text style={styles.sectionTitle}>Public price observations</Text>
        {props.detail.publicPrices.map((price) => (
          <View style={styles.card} key={price.id}>
            <Text style={styles.strong}>{price.price.toFixed(2)} {price.currency}</Text>
            <Text style={styles.note}>{price.storeName ?? "Store not supplied"} · {price.date ?? "Date unknown"}</Text>
            <Text style={styles.note}>{price.pricePer ?? "Price basis not supplied"} · {price.provider} · record {price.providerRecordId}</Text>
          </View>
        ))}
        {props.detail.publicPrices.length === 0 ? <Text style={styles.empty}>No public price observations saved.</Text> : null}

        <Text style={styles.sectionTitle}>Field provenance</Text>
        {sources.map((field) => (
          <View style={styles.card} key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
            <Text style={styles.strong}>{field.fieldName.replace(/_/g, " ")}</Text>
            <Text selectable style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
            <Text style={styles.note}>
              {field.stale ? "Omitted in latest refresh · " : ""}{field.provider} · record {field.providerRecordId ?? "not supplied"} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}
              {field.confidence !== undefined ? ` · confidence ${Math.round(field.confidence * 100)}%` : ""}
              {field.userOverride ? " · user override" : ""}
            </Text>
          </View>
        ))}
        {props.detail.fields.length === 0 ? <Text style={styles.empty}>No external product fields have been saved yet.</Text> : null}
        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
        <Button label="Back" secondary disabled={props.busy} onPress={props.onBack} />
      </ScrollView>
    </View>
  );
}
