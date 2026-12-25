import { ReceiptPriceStrip } from "../review/ReceiptPriceStrip";
import type { ManualRecoveryCheck } from "./receiptIntakeWorkflow";
import { parseEuroMinorInput } from "../receiptAmount";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { createManualReceiptDraftRequestSchema } from "@groceries/contracts";
import type { ManualReceiptEvidence } from "../../offline/outbox";
import { Button, SmallButton } from "../../ui/appControls";
import { styles } from "../../ui/appStyles";
import { localPurchaseDateTime, parseLocalPurchaseDateTime } from "../purchaseDateTime";

type Unit = ManualReceiptEvidence["lines"][number]["quantity"]["unit"];
type Entry = { id: number; label: string; quantity: string; unit: Unit; paid: string };
const units: Unit[] = ["piece", "g", "kg", "ml", "l"];

function emptyLine(id: number, guided: boolean): Entry {
  return { id, label: "", quantity: guided ? "" : "1", unit: "piece", paid: "" };
}

function parseQuantity(input: string): number | undefined {
  const value = input.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(value)) return undefined;
  const amount = Number(value.replace(",", "."));
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

type RecoveryGuide = ManualRecoveryCheck & { uri: string };

function ReceiptRowGuide(props: {
  guide: RecoveryGuide;
  index: number;
  disabled: boolean;
  canCopyName: boolean;
  onSelect(index: number): void;
  onCopyName(label: string): void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [discountLoaded, setDiscountLoaded] = useState(false);
  const row = props.guide.rows[props.index];
  if (!row) return null;
  const name = row.rawText.trim();
  return (
    <View>
      <Text style={styles.strong}>Possible match {props.index + 1} of {props.guide.rows.length}</Text>
      {row.unclearPrice ? (
        <Text accessibilityRole="alert" style={styles.warningText}>Nearby prices are hard to read. Check the last digit or skip this item.</Text>
      ) : null}
      {row.weightRegion ? (
        <Text style={styles.note}>Check the weight × price per kg below the name. If it belongs to this item, select kg and enter the printed weight. Check the highlighted charge separately from the price per kg.</Text>
      ) : null}
      {row.checkQuantity ? (
        <Text style={styles.note}>Check the count × unit price below the name. The amount on the right covers all units.</Text>
      ) : null}
      {row.discount ? <Text style={styles.label}>Price before discount</Text> : null}
      <ReceiptPriceStrip uri={props.guide.uri} line={row} onReady={setLoaded} initiallyEnlarged={row.unclearPrice} />
      {row.discount ? (
        <>
          <Text style={styles.label}>{row.checkQuantity ? "Possible quantity discount" : "Item discount"}</Text>
          <ReceiptPriceStrip uri={props.guide.uri} line={row.discount} discount onReady={setDiscountLoaded} />
          <Text style={styles.warningText}>{row.checkQuantity
            ? "Check that the discount belongs to this item. Enter the amount paid for all units after the discount. Skip the match if unsure."
            : "Check both rows. Enter the amount paid after the discount. Do not add the discount as another item."}</Text>
        </>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <SmallButton label="Previous receipt match" text="Previous" disabled={props.disabled || props.index === 0}
          onPress={() => props.onSelect(props.index - 1)} />
        <SmallButton label="Next receipt match" text="Next" disabled={props.disabled || props.index + 1 === props.guide.rows.length}
          onPress={() => props.onSelect(props.index + 1)} />
      </View>
      <Text style={styles.note}>Check the name against the photo. Enter the quantity and paid amount yourself. Skip unclear rows.</Text>
      {loaded && (!row.discount || discountLoaded) && props.canCopyName && name.length <= 300 ? (
        <Button label={`Use name “${name}”`} secondary disabled={props.disabled} onPress={() => props.onCopyName(name)} />
      ) : null}
    </View>
  );
}

export function ManualPurchaseForm(props: {
  guide?: RecoveryGuide;
  nonEuroMarker?: string;
  purchaseDay?: string;
  disabled: boolean;
  cancelDisabled?: boolean;
  onSubmit(evidence: ManualReceiptEvidence): void;
  onCancel(): void;
}) {
  const [storeName, setStoreName] = useState("");
  const [purchasedAt, setPurchasedAt] = useState(() => props.purchaseDay ? props.purchaseDay + " " : localPurchaseDateTime(new Date()));
  const [printedTotal, setPrintedTotal] = useState("");
  const [lines, setLines] = useState<Entry[]>(() => [emptyLine(0, !!props.guide)]);
  const [showPayment, setShowPayment] = useState(false);
  const totalOnly = props.guide?.payment?.length === 1;
  const [showSavings, setShowSavings] = useState(false);
  const [guideItem, setGuideItem] = useState<number | null>(0);
  const [matchIndex, setMatchIndex] = useState(0);
  const [nextId, setNextId] = useState(1);
  const [error, setError] = useState<string | null>(null);
  function updateLine(id: number, patch: Partial<Entry>) {
    setLines((current) => current.map((line) => line.id === id ? { ...line, ...patch } : line));
  }
  function submit() {
    const date = parseLocalPurchaseDateTime(purchasedAt);
    if (!date) {
      setError("Enter a valid local purchase date and time (YYYY-MM-DD HH:mm).");
      return;
    }
    const result = createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse({
      storeName,
      purchasedAt: date,
      printedTotalMinor: printedTotal.trim() === "" ? null : parseEuroMinorInput(printedTotal),
      lines: lines.map((line) => ({
        label: line.label,
        quantity: { value: parseQuantity(line.quantity), unit: line.unit },
        paidMinor: parseEuroMinorInput(line.paid),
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
      {props.purchaseDay ? <Text style={styles.note}>Check the date you entered earlier and add the local purchase time.</Text> : null}
      <TextInput accessibilityLabel="Purchase date and time" style={styles.amountInput} value={purchasedAt} onChangeText={setPurchasedAt} editable={!props.disabled} />
      {props.nonEuroMarker ? (
        <Text accessibilityRole="alert" style={styles.warningText}>
          The receipt may show {props.nonEuroMarker}. Check the original currency. This form accepts euros only and does not convert amounts.
        </Text>
      ) : null}
      <Text style={styles.label}>Paid total (EUR, optional for draft)</Text>
      <TextInput accessibilityLabel="Paid total" style={styles.amountInput} keyboardType="decimal-pad" value={printedTotal} onChangeText={setPrintedTotal} editable={!props.disabled} />
      <Text style={styles.note}>Enter the actual payment total if available. A total is required to complete the purchase in review.</Text>
      {props.guide?.payment ? (
        <View>
          <Button secondary label={totalOnly
            ? (showPayment ? "Hide printed total" : "Check printed total")
            : (showPayment ? "Hide payment rows" : "Compare total and payment")}
            onPress={() => setShowPayment(!showPayment)} />
          {showPayment ? props.guide.payment.map(strip => (
            <ReceiptPriceStrip key={strip.sequence} uri={props.guide!.uri} line={strip} />
          )) : null}
        </View>
      ) : null}
      {props.guide?.missingTotal ? (
        <Text style={styles.warningText}>No verified total. These matches may omit items. Check each row and the total on the original receipt.</Text>
      ) : null}
      {props.guide?.savings ? (
        <View style={styles.card}>
          <Text style={styles.strong}>{props.guide.savings.kind === "basket" ? "Basket savings" : "Two discounts on one item"}</Text>
          <Text style={styles.warningText}>{props.guide.savings.kind === "basket"
            ? "The total to pay already includes the savings. Do not assign them to one item or subtract the breakdown again."
            : "Check the original price and both discounts. Enter only the final amount paid for this item."}</Text>
          <Button secondary label={showSavings ? "Hide savings rows" : "Check savings rows"} onPress={() => setShowSavings(!showSavings)} />
          {showSavings ? props.guide.savings.strips.map((strip, i) => (
            <ReceiptPriceStrip key={strip.sequence} uri={props.guide!.uri} line={strip}
              discount={i === 1 || (i === 2 && props.guide!.savings!.kind === "stack")} />
          )) : null}
        </View>
      ) : null}
      {lines.map((line, index) => (
        <View key={line.id} style={styles.card}>
          <Text style={styles.strong}>Item {index + 1}</Text>
          {props.guide?.rows.length ? (
            <>
              <SmallButton label={`${guideItem === line.id ? "Hide" : "Show"} receipt matches for item ${index + 1}`}
                text={guideItem === line.id ? "Hide receipt matches" : "Show receipt matches"}
                disabled={props.disabled} onPress={() => setGuideItem(guideItem === line.id ? null : line.id)} />
              {guideItem === line.id ? (
                <ReceiptRowGuide key={matchIndex} guide={props.guide} index={matchIndex}
                  disabled={props.disabled} canCopyName={line.label === ""} onSelect={setMatchIndex}
                  onCopyName={label => { if (!line.label && !props.disabled) updateLine(line.id, { label }); }} />
              ) : null}
            </>
          ) : null}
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
          {props.nonEuroMarker ? (
            <Text style={styles.warningText}>Only enter a verified euro amount. Do not copy a price in another currency.</Text>
          ) : null}
          <TextInput accessibilityLabel={`Item ${index + 1} paid amount`} style={styles.amountInput} keyboardType="decimal-pad" value={line.paid} onChangeText={(paid) => updateLine(line.id, { paid })} editable={!props.disabled} />
          {lines.length > 1 ? <Button label={`Remove item ${index + 1}`} secondary disabled={props.disabled} onPress={() => setLines((current) => current.filter((entry) => entry.id !== line.id))} /> : null}
        </View>
      ))}
      <Button label="Add item" secondary disabled={props.disabled || lines.length >= 100} onPress={() => { setLines((current) => [...current, emptyLine(nextId, !!props.guide)]); setNextId((id) => id + 1); }} />
      {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
      <Button label="Review manual purchase" disabled={props.disabled} onPress={submit} />
      <Button label="Cancel manual entry" secondary disabled={props.cancelDisabled ?? props.disabled} onPress={props.onCancel} />
    </View>
  );
}
