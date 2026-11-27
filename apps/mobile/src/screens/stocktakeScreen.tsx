import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { StocktakeItem, StocktakeObservationViewType, StocktakeSession } from "@groceries/domain";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { quantity } from "../ui/displayFormatting";
import { stocktakeScreenModel } from "../stocktake/stocktakeScreenModel";

const observationViewTypes: StocktakeObservationViewType[] = [
  "overview",
  "perspective",
  "package",
  "barcode",
  "label",
];

function observationViewLabel(viewType: StocktakeObservationViewType): string {
  return `${viewType.charAt(0).toUpperCase()}${viewType.slice(1)}`;
}

export function StocktakeScreen(props: {
  stocktake: StocktakeSession;
  input: string;
  busy: boolean;
  message: string | null;
  error: string | null;
  onInputChange: (value: string) => void;
  onReviewItem: (item: StocktakeItem, action: "count" | "skip") => void;
  onChooseObservation: (viewType: StocktakeObservationViewType) => void;
  onTakeObservation: (viewType: StocktakeObservationViewType) => void;
  onApply: () => void;
  onCancel: () => void;
  onBack: () => void;
}) {
  const [observationViewType, setObservationViewType] = useState<StocktakeObservationViewType>("overview");
  const model = stocktakeScreenModel(props.stocktake, props.input);
  const currentItem = model.currentItem;
  const observations = props.stocktake.observations ?? [];

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View>
            <Text accessibilityRole="header" style={styles.title}>Stocktake</Text>
            <Text style={styles.subtitle}>{model.reviewedCount} of {props.stocktake.items.length} reviewed</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to Kitchen"
            style={styles.linkButton}
            onPress={props.onBack}
          >
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        <Text style={styles.sectionTitle}>Photos</Text>
        <View style={styles.card}>
          <Text style={styles.strong}>{observations.length} photo{observations.length === 1 ? "" : "s"} retained</Text>
          <Text style={styles.note}>Purpose · {observationViewLabel(observationViewType)}</Text>
          {observationViewTypes.map((viewType) => (
            <Button
              key={viewType}
              label={observationViewLabel(viewType)}
              secondary={observationViewType !== viewType}
              disabled={props.busy}
              onPress={() => setObservationViewType(viewType)}
            />
          ))}
          <Button
            label="Take stocktake photo"
            disabled={props.busy}
            onPress={() => props.onTakeObservation(observationViewType)}
          />
          <Button
            label="Choose stocktake photo"
            secondary
            disabled={props.busy}
            onPress={() => props.onChooseObservation(observationViewType)}
          />
          {observations.map((observation) => (
            <Text style={styles.note} key={observation.id}>
              {observationViewLabel(observation.viewType)} photo
            </Text>
          ))}
        </View>

        {currentItem ? (
          <>
            <Text style={styles.sectionTitle}>Check next item</Text>
            <View style={styles.card}>
              <Text style={styles.itemName}>{currentItem.displayName}</Text>
              <Text style={styles.note}>Expected · {quantity(currentItem.expectedRemaining, currentItem.unit)}</Text>
              {currentItem.location ? <Text style={styles.note}>Location · {currentItem.location}</Text> : null}
              <View style={styles.correctionRow}>
                <Text style={styles.note}>Actual</Text>
                <TextInput
                  autoFocus
                  accessibilityLabel={`Actual remaining quantity for ${currentItem.displayName}`}
                  keyboardType="decimal-pad"
                  value={props.input}
                  onChangeText={props.onInputChange}
                  style={styles.correctionInput}
                  editable={!props.busy}
                />
                <Text style={styles.note}>{currentItem.unit === "piece" ? "×" : currentItem.unit}</Text>
              </View>
              <Button
                label="Save count"
                disabled={props.busy || !model.countIsValid}
                onPress={() => props.onReviewItem(currentItem, "count")}
              />
              <Button
                label="Skip this item"
                secondary
                disabled={props.busy}
                onPress={() => props.onReviewItem(currentItem, "skip")}
              />
              <Text style={styles.note}>Skipped items stay unchanged. They are never treated as zero.</Text>
            </View>
          </>
        ) : (
          <>
            <View style={styles.noticeCard}>
              <Text style={styles.strong}>Review complete</Text>
              <Text style={styles.note}>{model.countedItems.length} counted · {model.skippedItems.length} skipped</Text>
            </View>

            <Text style={styles.sectionTitle}>Corrections</Text>
            {model.corrections.length === 0 ? <Text style={styles.empty}>No quantity corrections.</Text> : null}
            {model.corrections.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text>{quantity(item.expectedRemaining, item.unit)} → {quantity(item.countedRemaining ?? item.expectedRemaining, item.unit)}</Text>
              </View>
            ))}

            <Text style={styles.sectionTitle}>Unchanged counts</Text>
            {model.unchanged.length === 0 ? <Text style={styles.empty}>No unchanged counted items.</Text> : null}
            {model.unchanged.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text>{quantity(item.expectedRemaining, item.unit)}</Text>
              </View>
            ))}

            <Text style={styles.sectionTitle}>Skipped</Text>
            {model.skippedItems.length === 0 ? <Text style={styles.empty}>No skipped items.</Text> : null}
            {model.skippedItems.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text style={styles.note}>Left unchanged at {quantity(item.expectedRemaining, item.unit)}</Text>
              </View>
            ))}

            <Button
              label={`Apply ${model.corrections.length} correction${model.corrections.length === 1 ? "" : "s"}`}
              disabled={props.busy}
              onPress={props.onApply}
            />
          </>
        )}

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
        <Button label="Cancel stocktake" secondary disabled={props.busy} onPress={props.onCancel} />
      </ScrollView>
    </View>
  );
}
