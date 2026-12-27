import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { PrintedLabelCommand } from "@groceries/contracts";
import { dateReview } from "@groceries/domain";
import type { PantryItem } from "../api";
import { expiryInputState } from "../inventory/kitchenScreenModel";
import { SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";

type LabelType = PrintedLabelCommand["labelType"];
export type SavePrintedLabel = (item: PantryItem, date: string, labelType?: LabelType) => void;

export const labelNames = {
  use_by: "Use by · Zu verbrauchen bis",
  best_before: "Best before · Mindestens haltbar bis",
};

export function PrintedLabel({ item, busy, today, initialDate, onInput, onSave }: {
  item: PantryItem;
  busy: boolean;
  today: string;
  initialDate?: string;
  onInput?(value: string): void;
  onSave: SavePrintedLabel;
}) {
  const current = item.printedExpiry;
  const [editing, setEditing] = useState(!current);
  const [value, setValue] = useState(current?.date ?? initialDate ?? "");
  const [choice, setChoice] = useState<LabelType>();
  const input = expiryInputState(value);
  const date = input.value.trim();
  const review = dateReview(item, today);
  const changed = !current || date !== current.date || choice !== current.labelType;
  return (
    <>
      {current && <Text style={styles.note}>
        {current.labelType ? labelNames[current.labelType] : "Printed date · type unknown"} · {current.date} · {current.source.replace(/_/g, " ")}
      </Text>}
      {review === "past_use_by" && <Text style={styles.warningText}>Use-by date passed. Do not eat or cook with this lot.</Text>}
      {review === "unknown_label" && <Text style={styles.warningText}>Date passed. Check which wording is on the package.</Text>}
      {review === "quality_check" && <Text style={styles.warningText}>Best-before date passed. Check quality before use today.</Text>}
      {item.pendingLabel ? (
        <Text style={styles.warningText}>Awaiting sync · {labelNames[item.pendingLabel.labelType]} · {item.pendingLabel.date}</Text>
      ) : !editing ? (
        <SmallButton label={`Review printed label for ${item.displayName}`} text="Review printed label" disabled={busy}
          onPress={() => setEditing(true)} />
      ) : (
        <>
          <TextInput accessibilityLabel={`Printed expiry date for ${item.displayName}`} autoCapitalize="none"
            placeholder="YYYY-MM-DD" value={value} editable={!busy} style={styles.expiryInput}
            onChangeText={text => { setValue(text); onInput?.(text); }} />
          {date && !input.valid ? <Text style={styles.warningText}>Enter a valid date in YYYY-MM-DD format.</Text> : null}
          {(current || input.valid) && (
            <>
              <Text style={styles.note}>Match the wording on the package. Leave the type unknown if unsure.</Text>
              {(["use_by", "best_before"] as const).map(type => (
                <SmallButton key={type} label={labelNames[type]} text={labelNames[type] + (choice === type ? " ✓" : "")}
                  disabled={busy} onPress={() => setChoice(choice === type ? undefined : type)} />
              ))}
              {current?.labelType === "use_by" && choice && changed &&
                <Text style={styles.warningText}>This changes a use-by label. Confirm only after checking the original package.</Text>}
              {choice && input.valid && <Text style={styles.strong}>{labelNames[choice]} · {date}</Text>}
            </>
          )}
          <View style={[styles.actionRow, { flexWrap: "wrap" }]}>
            <SmallButton label={`Save printed expiry date for ${item.displayName}`}
              text={choice ? "Confirm printed label" : current ? "Select label type" : "Save date only"}
              disabled={busy || !input.valid || !changed || (!!current && !choice)}
              onPress={() => onSave(item, date, choice)} />
            {current && <SmallButton label="Cancel label review" text="Cancel"
              onPress={() => { setEditing(false); setChoice(undefined); setValue(current.date); }} />}
          </View>
        </>
      )}
    </>
  );
}
