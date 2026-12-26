import { Text, TextInput, View } from "react-native";
import type { PantryItem } from "../api";
import { correctionInputState } from "../inventory/kitchenScreenModel";
import { SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";

export interface LotReviewActions {
  onAssessFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
    note?: string,
  ): void;
  onApplyCorrection(item: PantryItem, correctedRemaining: number): void;
}

export function LotReviewControls(props: LotReviewActions & {
  item: PantryItem;
  busy: boolean;
  pastUseBy: boolean;
  note: string;
  amount?: string;
  onNoteChange(text: string): void;
  onAmountChange(text: string): void;
}) {
  const { item } = props;
  const freshnessNote = props.note.trim() || undefined;
  const correction = correctionInputState(props.amount, item.remaining);
  return (
    <>
      <TextInput
        accessibilityLabel={`Freshness note for ${item.displayName}`}
        placeholder="Optional freshness note"
        maxLength={500}
        value={props.note}
        onChangeText={props.onNoteChange}
        style={styles.productSearch}
      />
      <View style={[styles.actionRow, { flexWrap: "wrap" }]}>
        {!props.pastUseBy && (
          <>
            <SmallButton
              label={`Mark ${item.displayName} as fresh`}
              text="Fresh"
              disabled={props.busy}
              onPress={() => props.onAssessFreshness(item, "fresh", freshnessNote)}
            />
            <SmallButton
              label={`Mark ${item.displayName} to use soon`}
              text="Use soon"
              disabled={props.busy}
              onPress={() => props.onAssessFreshness(item, "use_soon", freshnessNote)}
            />
          </>
        )}
        <SmallButton
          label={`Mark ${item.displayName} as spoiled`}
          text="Spoiled"
          disabled={props.busy}
          onPress={() => props.onAssessFreshness(item, "spoiled", freshnessNote)}
        />
      </View>
      <View style={styles.correctionRow}>
        <Text style={styles.note}>Actual</Text>
        <TextInput
          accessibilityLabel={`Actual remaining quantity for ${item.displayName}`}
          keyboardType="decimal-pad"
          value={correction.value}
          onChangeText={props.onAmountChange}
          style={styles.correctionInput}
        />
        <Text style={styles.note}>{item.unit === "piece" ? "×" : item.unit}</Text>
        <SmallButton
          label={`Set actual remaining quantity for ${item.displayName}`}
          text="Set"
          disabled={props.busy || !correction.canSubmit}
          onPress={() => props.onApplyCorrection(item, correction.correctedRemaining)}
        />
      </View>
    </>
  );
}
