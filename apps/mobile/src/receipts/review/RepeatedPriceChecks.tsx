import { useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import type { ReceiptPriceCheckCommand } from "@groceries/contracts";
import { repeatPriceCandidates } from "@groceries/domain";
import type { ReviewDraft } from "../../api";
import { Button } from "../../ui/appControls";
import { styles } from "../../ui/appStyles";
import { euro } from "../../ui/displayFormatting";
import { ReceiptPriceStrip } from "./ReceiptPriceStrip";

export function RepeatedPriceChecks(props: {
  draft: ReviewDraft;
  uri: string;
  disabled: boolean;
  onVerify(command: ReceiptPriceCheckCommand): Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<string>();
  const [checked, setChecked] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<string[]>([]);
  const candidates = repeatPriceCandidates(props.draft);
  const groups = new Map<string, typeof candidates>();
  for (const line of candidates) {
    const key = `${line.role}-${line.paidAmount.minor}`;
    const rows = groups.get(key) ?? [];
    rows.push(line);
    groups.set(key, rows);
  }
  const choices = [...groups].filter(([, rows]) => rows.length > 1);
  if (!choices.length) return null;
  const singleGroup = choices.length === 1;
  const matches = singleGroup ? choices[0]![1] : groups.get(group ?? "");
  const rows = matches?.slice(0, 6);
  const first = rows?.[0];
  const selected = rows?.filter((line) => checked.includes(line.id) && loaded.includes(line.id)) ?? [];

  function reset() {
    setGroup(undefined);
    setChecked([]);
    setLoaded([]);
  }

  function close() {
    reset();
    setOpen(false);
  }

  function save() {
    if (props.disabled || selected.length < 2 || !first || (first.role !== "stock" && first.role !== "deposit")) return;
    close();
    void props.onVerify({
      draftId: props.draft.id, reviewRevision: props.draft.reviewRevision,
      role: first.role, paidMinor: first.paidAmount.minor, lineIds: selected.map((line) => line.id),
    });
  }

  return (
    <>
      <Button label="Compare repeated prices" secondary disabled={props.disabled} onPress={() => setOpen(true)} />
      {open ? <Modal visible onRequestClose={rows && !singleGroup ? reset : close} animationType="slide">
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <Text style={styles.sectionTitle}>{first ? `${euro(first.paidAmount.minor)} · ${first.role === "deposit" ? "Deposits" : "Items"}` : "Repeated prices"}</Text>
          {rows ? (
            <>
              <Text style={styles.note}>Check each highlighted price against the label. Select only matching rows. Quantities and purchase approval stay separate.</Text>
              {matches && matches.length > rows.length ? (
                <Text style={styles.note}>Showing the first {rows.length} of {matches.length} matching rows.</Text>
              ) : null}
              {rows.map((line) => {
                const marked = checked.includes(line.id);
                const disabled = props.disabled || !loaded.includes(line.id);
                return (
                  <View key={line.id} style={styles.card}>
                    <Text style={styles.strong}>{line.sequence}. {line.rawText}</Text>
                    <ReceiptPriceStrip uri={props.uri} line={line} onReady={(ready) => {
                      setLoaded((ids) => ready ? ids.includes(line.id) ? ids : [...ids, line.id] : ids.filter((id) => id !== line.id));
                      if (!ready) setChecked((ids) => ids.filter((id) => id !== line.id));
                    }} />
                    <Pressable accessibilityRole="checkbox" accessibilityLabel={`Row ${line.sequence}: ${line.rawText}, ${euro(line.paidAmount.minor)}`}
                      accessibilityState={{ checked: marked, disabled }} disabled={disabled}
                      style={[styles.choiceButton, marked && styles.choiceButtonSelected, disabled && styles.buttonDisabled]}
                      onPress={() => setChecked((ids) => ids.includes(line.id) ? ids.filter((id) => id !== line.id) : [...ids, line.id])}>
                      <Text style={styles.strong}>{marked ? "✓ Checked" : "□ Price matches"} · {euro(line.paidAmount.minor)}</Text>
                    </Pressable>
                  </View>
                );
              })}
              <Button label={`Verify ${selected.length} selected prices`} disabled={props.disabled || selected.length < 2} onPress={save} />
              {!singleGroup ? <Button label="Back to prices" secondary onPress={reset} /> : null}
            </>
          ) : (
            <>
              <Text style={styles.note}>Compare up to six receipt rows at a time. To correct a price, return to individual review.</Text>
              {choices.map(([key, lines]) => (
                <Button key={key} secondary label={`${euro(lines[0]!.paidAmount.minor)} · ${lines.length} ${lines[0]!.role === "deposit" ? "deposits" : "items"}`} onPress={() => setGroup(key)} />
              ))}
            </>
          )}
          <Button label="Return to receipt" secondary onPress={close} />
        </ScrollView>
      </Modal> : null}
    </>
  );
}
