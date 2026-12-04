import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { createManualReceiptDraftRequestSchema } from "@groceries/contracts";
import type { ManualReceiptEvidence } from "../../offline/outbox";
import { Button, SmallButton } from "../../ui/appControls";
import { styles } from "../../ui/appStyles";

type Unit = ManualReceiptEvidence["lines"][number]["quantity"]["unit"];
type Entry = { id: number; label: string; quantity: string; unit: Unit; paid: string };
const units: Unit[] = ["piece", "g", "kg", "ml", "l"];

function emptyLine(id: number): Entry {
  return { id, label: "", quantity: "1", unit: "piece", paid: "" };
}

function localDateTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parsePurchaseDate(input: string): string | undefined {
  const value = input.trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return undefined;
  const date = new Date(value.replace(" ", "T"));
  return Number.isFinite(date.getTime()) && localDateTime(date) === value ? date.toISOString() : undefined;
}

function parseMinor(input: string): number | undefined {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(input.trim());
  if (!match) return undefined;
  const minor = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : undefined;
}

function parseQuantity(input: string): number | undefined {
  const value = input.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(value)) return undefined;
  const amount = Number(value.replace(",", "."));
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

export function ManualPurchaseForm(props: {
  disabled: boolean;
  cancelDisabled?: boolean;
  onSubmit(evidence: ManualReceiptEvidence): void;
  onCancel(): void;
}) {
  const [storeName, setStoreName] = useState("");
  const [purchasedAt, setPurchasedAt] = useState(() => localDateTime(new Date()));
  const [printedTotal, setPrintedTotal] = useState("");
  const [lines, setLines] = useState<Entry[]>([emptyLine(0)]);
  const [nextId, setNextId] = useState(1);
  const [error, setError] = useState<string | null>(null);
  function updateLine(id: number, patch: Partial<Entry>) {
    setLines((current) => current.map((line) => line.id === id ? { ...line, ...patch } : line));
  }
  function submit() {
    const date = parsePurchaseDate(purchasedAt);
    if (!date) {
      setError("Enter a valid local purchase date and time (YYYY-MM-DD HH:mm).");
      return;
    }
    const result = createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse({
      storeName,
      purchasedAt: date,
      printedTotalMinor: printedTotal.trim() === "" ? null : parseMinor(printedTotal),
      lines: lines.map((line) => ({
        label: line.label,
        quantity: { value: parseQuantity(line.quantity), unit: line.unit },
        paidMinor: parseMinor(line.paid),
      })),
    });
    if (!result.success) {
      setError("Enter the store, a valid total if available, and a name, positive quantity and paid amount for every item. Pieces must be whole numbers.");
      return;
    }
    setError(null);
    props.onSubmit(result.data);
  }
  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>Manual purchase</Text>
      <Text style={styles.label}>Store</Text>
      <TextInput accessibilityLabel="Store name" style={styles.amountInput} value={storeName} onChangeText={setStoreName} editable={!props.disabled} maxLength={200} />
      <Text style={styles.label}>Purchase date and time (YYYY-MM-DD HH:mm)</Text>
      <TextInput accessibilityLabel="Purchase date and time" style={styles.amountInput} value={purchasedAt} onChangeText={setPurchasedAt} editable={!props.disabled} />
      <Text style={styles.label}>Paid total (EUR, optional for draft)</Text>
      <TextInput accessibilityLabel="Paid total" style={styles.amountInput} keyboardType="decimal-pad" value={printedTotal} onChangeText={setPrintedTotal} editable={!props.disabled} />
      <Text style={styles.note}>Enter the actual payment total if available. A total is required to complete the purchase in review.</Text>
      {lines.map((line, index) => (
        <View key={line.id} style={styles.card}>
          <Text style={styles.strong}>Item {index + 1}</Text>
          <Text style={styles.label}>Product name</Text>
          <TextInput accessibilityLabel={`Item ${index + 1} name`} style={styles.amountInput} value={line.label} onChangeText={(label) => updateLine(line.id, { label })} editable={!props.disabled} maxLength={300} />
          <Text style={styles.label}>Quantity</Text>
          <TextInput accessibilityLabel={`Item ${index + 1} quantity`} style={styles.amountInput} keyboardType="decimal-pad" value={line.quantity} onChangeText={(quantity) => updateLine(line.id, { quantity })} editable={!props.disabled} />
          <Text style={styles.label}>Unit: {line.unit}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {units.map((unit) => (
              <SmallButton key={unit} label={`Item ${index + 1} unit ${unit}`} text={unit} disabled={props.disabled || line.unit === unit} onPress={() => updateLine(line.id, { unit })} />
            ))}
          </View>
          <Text style={styles.label}>Paid amount for this item (EUR)</Text>
          <TextInput accessibilityLabel={`Item ${index + 1} paid amount`} style={styles.amountInput} keyboardType="decimal-pad" value={line.paid} onChangeText={(paid) => updateLine(line.id, { paid })} editable={!props.disabled} />
          {lines.length > 1 ? <Button label={`Remove item ${index + 1}`} secondary disabled={props.disabled} onPress={() => setLines((current) => current.filter((entry) => entry.id !== line.id))} /> : null}
        </View>
      ))}
      <Button label="Add item" secondary disabled={props.disabled || lines.length >= 100} onPress={() => { setLines((current) => [...current, emptyLine(nextId)]); setNextId((id) => id + 1); }} />
      {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
      <Button label="Review manual purchase" disabled={props.disabled} onPress={submit} />
      <Button label="Cancel manual entry" secondary disabled={props.cancelDisabled ?? props.disabled} onPress={props.onCancel} />
    </View>
  );
}
