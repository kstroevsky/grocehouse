import { StatusBar } from "expo-status-bar";
import { ScrollView, Text, TextInput, View } from "react-native";
import type { ProductDetail, UsdaFoodCandidate } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { formatProductValue } from "../ui/displayFormatting";

export function ProductDetailScreen(props: {
  detail: ProductDetail;
  busy: boolean;
  usdaQuery: string;
  usdaCandidates: UsdaFoodCandidate[];
  message: string | null;
  error: string | null;
  onRefreshPrices: () => void;
  onUsdaQueryChange: (value: string) => void;
  onSearchGenericFood: () => void;
  onSelectGenericFood: (candidate: UsdaFoodCandidate) => void;
  onBack: () => void;
}) {
  const product = props.detail.product;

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
            <Button
              label={props.busy ? "Refreshing prices…" : "Refresh public prices"}
              secondary
              disabled={props.busy || !product.barcode}
              onPress={props.onRefreshPrices}
            />
          ) : (
            <View style={styles.productPicker}>
              <Text style={styles.sectionTitle}>USDA FoodData Central</Text>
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
                    label="Use this food and save nutrients"
                    disabled={props.busy}
                    onPress={() => props.onSelectGenericFood(candidate)}
                  />
                </View>
              ))}
            </View>
          )}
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
        {props.detail.fields.map((field) => (
          <View style={styles.card} key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
            <Text style={styles.strong}>{field.fieldName.replace(/_/g, " ")}</Text>
            <Text selectable style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
            <Text style={styles.note}>
              {field.provider} · record {field.providerRecordId ?? "not supplied"} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}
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
