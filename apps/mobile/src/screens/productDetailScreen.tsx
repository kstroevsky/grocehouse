import { productNutritionSchema, quantitySchema, type ProductNutrition } from "@groceries/contracts";
import { normalizeQuantity, packageDeclarations } from "@groceries/domain";
import { StatusBar } from "expo-status-bar";
import type { capturePackagePanel } from "../products/capturePackagePanel";
import { ManualProductEditor } from "../products/manualProductEditor";
import { ScrollView, Text, TextInput, View } from "react-native";
import type { ManualProductFieldEdit, ProductDetail, UsdaFoodCandidate } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { formatProductValue } from "../ui/displayFormatting";

const PRODUCT_FACT_LABELS: Record<string, string> = {
  product_name: "Product name",
  brand: "Brand",
  quantity_text: "Package quantity",
  package_quantity: "Parsed package quantity",
  pack_count: "Pack count",
  ingredients: "Ingredients",
  allergens: "Allergen information",
  traces: "Precautionary traces",
  label_claims: "Label claims",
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

function labelStatus(detail: ProductDetail, name: string) {
  const sources = detail.fields.filter(field => field.fieldName === name && !field.stale
    && field.provider !== "keenable" && field.provider !== "usda_fooddata_central");
  if (sources.some(field => field.decision === "conflict")) return "Sources disagree";
  return sources.some(field => field.decision === "accepted" || field.decision === "override") ? "Known" : "Unknown";
}

function CatalogNotice({ detail }: { detail: ProductDetail }) {
  const change = detail.fields.find(f => f.fieldName === "last_catalog_change" && f.provider === "openfoodfacts" && !f.stale);
  if (!change || !Array.isArray(change.value)) return null;
  const labels = change.value.flatMap(key => {
    if (key === "package") return ["package size or count"];
    if (key === "nutrition") return ["nutrition"];
    return typeof key === "string" && Object.hasOwn(PRODUCT_FACT_LABELS, key) ? [PRODUCT_FACT_LABELS[key]!.toLowerCase()] : [];
  });
  if (!labels.length) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.strong}>Check your package</Text>
      <Text style={styles.note}>Open Food Facts · {new Date(change.fetchedAt).toLocaleDateString("de-DE")}</Text>
      <Text style={styles.note}>The catalog changed for {labels.join(", ")}. Compare the label on your item before using these details.</Text>
    </View>
  );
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
    { label: "Ingredients", status: labelStatus(detail, "ingredients") },
    { label: "Allergens", status: labelStatus(detail, "allergens") },
    { label: "Precautionary traces", status: labelStatus(detail, "traces") },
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

export function ProductDetailScreen(props: {
  detail: ProductDetail;
  busy: boolean;
  usdaQuery: string;
  usdaCandidates: UsdaFoodCandidate[];
  message: string | null;
  error: string | null;
  onRefreshPrices: () => void;
  onRefreshWebFacts: () => void;
  capturePanel?: typeof capturePackagePanel;
  onSaveManualField: (field: ManualProductFieldEdit) => Promise<boolean>;
  onUsdaQueryChange: (value: string) => void;
  onSearchGenericFood: () => void;
  onSelectGenericFood: (candidate: UsdaFoodCandidate) => void;
  onBack: () => void;
}) {
  const product = props.detail.product;
  const sources = props.detail.fields.filter(field => field.provider !== "keenable");
  const reference = sources.find(field => field.provider === "usda_fooddata_central" && field.fieldName === "usda_description");
  const savedProductFacts = sources.filter(field => !field.stale && field.decision !== "unknown" && field.decision !== "superseded" && field.provider !== "usda_fooddata_central" && PRODUCT_FACT_LABELS[field.fieldName]);
  const nutrition = productNutritionSchema.safeParse(props.detail.nutrition).data;
  const factCoverage = productFactCoverage(props.detail, nutrition);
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

        <CatalogNotice detail={props.detail} />
        <Text style={styles.sectionTitle}>Product fact coverage</Text>
        <View style={styles.card}>
          {factCoverage.map((fact) => (
            <Text key={fact.label} style={styles.note}>{fact.label} · {fact.status}</Text>
          ))}
          <Text style={styles.note}>Missing allergen or trace information does not establish that a product is allergen-free.</Text>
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
              {field.language ? `Language ${field.language} · ` : ""}
              {field.sourceDate && Number.isFinite(Date.parse(field.sourceDate)) ? `Source updated ${new Date(field.sourceDate).toLocaleDateString("de-DE")} · ` : ""}
              {field.provider} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}
              {field.confidence !== undefined ? ` · confidence ${Math.round(field.confidence * 100)}%` : ""}
              {field.userOverride ? " · user override" : ""}
            </Text>
          </View>
        ))}
        {savedProductFacts.length === 0 ? <Text style={styles.empty}>No saved product facts yet.</Text> : null}

        <Text style={styles.sectionTitle}>Manual corrections</Text>
        <ManualProductEditor capturePanel={props.capturePanel} detail={props.detail} busy={props.busy} onSaveManualField={props.onSaveManualField} />

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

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
        <Button label="Back" secondary disabled={props.busy} onPress={props.onBack} />
      </ScrollView>
    </View>
  );
}
