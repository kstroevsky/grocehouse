import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { receiptLineQuantityCorrectionSchema, type ReceiptLineQuantityCorrection } from "@groceries/contracts";
import { purchasedPackTotal, type Quantity, type ReceiptLineCandidate, type Unit } from "@groceries/domain";
import { Button, SmallButton } from "../../ui/appControls";
import { styles } from "../../ui/appStyles";
import { euro, quantity } from "../../ui/displayFormatting";

const units: Unit[] = ["piece", "g", "kg", "ml", "l"];

function parseQuantity(text: string, unit: Unit): Quantity | undefined {
  if (!/^\d+(?:[.,]\d+)?$/.test(text.trim())) return undefined;
  return { value: Number(text.trim().replace(",", ".")), unit };
}

function QuantityField(props: {
  label: string;
  value: string;
  unit: Unit;
  disabled?: boolean;
  onChangeValue(value: string): void;
  onChangeUnit(unit: Unit): void;
}) {
  return (
    <View>
      <Text style={styles.label}>{props.label} ({props.unit})</Text>
      <TextInput accessibilityLabel={props.label} style={styles.amountInput} value={props.value}
        onChangeText={props.onChangeValue} keyboardType="decimal-pad" maxLength={32} editable={!props.disabled} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {units.map((unit) => (
          <SmallButton key={unit} label={`${props.label} unit ${unit}`} text={unit}
            disabled={props.disabled || props.unit === unit} onPress={() => props.onChangeUnit(unit)} />
        ))}
      </View>
    </View>
  );
}

export function ReceiptQuantityEditor(props: {
  line: ReceiptLineCandidate;
  disabled?: boolean;
  reviewRevision?: number;
  allowSingle?: boolean;
  onEditing?: (key: string, active: boolean) => void;
  onSave?: (line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number) => Promise<boolean>;
}) {
  const { line } = props;
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const editing = editingRevision !== null;
  const { onEditing } = props;
  useEffect(() => {
    if (!editing || !onEditing) return;
    const key = "quantity-" + line.id;
    onEditing(key, true);
    return () => onEditing(key, false);
  }, [editing, line.id, onEditing]);
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState<Unit>("piece");
  const [hasPackage, setHasPackage] = useState(false);
  const [packageValue, setPackageValue] = useState("");
  const [packageUnit, setPackageUnit] = useState<Unit>("g");
  const showPackage = unit === "piece" && hasPackage;
  const correction = receiptLineQuantityCorrectionSchema.safeParse({
    acquisitionQuantity: parseQuantity(value, unit),
    packageQuantity: showPackage ? parseQuantity(packageValue, packageUnit) : null,
  });
  const total = correction.success && correction.data.packageQuantity
    ? purchasedPackTotal(correction.data.acquisitionQuantity, correction.data.packageQuantity) : undefined;
  const unchanged = correction.success
    && line.acquisitionQuantity?.value === correction.data.acquisitionQuantity.value
    && line.acquisitionQuantity?.unit === correction.data.acquisitionQuantity.unit
    && line.packageQuantity?.value === correction.data.packageQuantity?.value
    && line.packageQuantity?.unit === correction.data.packageQuantity?.unit;
  function beginEdit() {
    setValue(line.acquisitionQuantity ? String(line.acquisitionQuantity.value) : "");
    setUnit(line.acquisitionQuantity?.unit ?? "piece");
    setHasPackage(Boolean(line.packageQuantity));
    setPackageValue(line.packageQuantity ? String(line.packageQuantity.value) : "");
    setPackageUnit(line.packageQuantity?.unit ?? "g");
    setEditingRevision(props.reviewRevision ?? null);
  }
  if (line.role !== "stock") return null;
  const editable = Boolean(props.onSave) && props.reviewRevision !== undefined && line.confirmationState !== "confirmed";
  return (
    <View style={styles.itemText}>
      <Text style={styles.note}>Acquired: {line.acquisitionQuantity
        ? quantity(line.acquisitionQuantity.value, line.acquisitionQuantity.unit) : "Unknown"}
        {line.packageQuantity ? ` · Package size: ${quantity(line.packageQuantity.value, line.packageQuantity.unit)}` : ""}</Text>
      {editable && !editing && props.allowSingle ? (
        <Button label={`Save 1 item at ${euro(line.paidAmount.minor)}`} disabled={props.disabled}
          onPress={() => {
            if (props.reviewRevision === undefined || !props.onSave) return;
            void props.onSave(line, {
              acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null,
              verifiedPaidMinor: line.paidAmount.minor,
            }, props.reviewRevision);
          }} />
      ) : null}
      {editable && !editing ? (
        <SmallButton label={`Correct quantity for ${line.rawText}`} text="Correct quantity" disabled={props.disabled} onPress={beginEdit} />
      ) : null}
      {editable && editing ? (
        <View style={styles.card}>
          <QuantityField label={`Acquired quantity for ${line.rawText}`} value={value} unit={unit}
            disabled={props.disabled} onChangeValue={setValue} onChangeUnit={setUnit} />
          {unit === "piece" ? (
            <>
              <Text style={styles.note}>Enter the number of purchased pieces or packages.</Text>
              <SmallButton label={hasPackage ? "Remove package size" : "Specify package size"}
                text={hasPackage ? "Remove package size" : "Specify package size"}
                disabled={props.disabled} onPress={() => setHasPackage(!hasPackage)} />
              {showPackage ? (
                <QuantityField label={`Size of one package for ${line.rawText}`} value={packageValue} unit={packageUnit}
                  disabled={props.disabled} onChangeValue={setPackageValue} onChangeUnit={setPackageUnit} />
              ) : null}
              {total && total.value <= 1_000_000 ? (
                <View>
                  <Text style={styles.note}>If the receipt counts whole packs, you can track the total instead. Check it before saving.</Text>
                  <SmallButton label={`Use total ${total.value} ${total.unit}`} text={`Use total ${total.value} ${total.unit}`}
                    disabled={props.disabled} onPress={() => {
                      setValue(String(total.value));
                      setUnit(total.unit);
                      setHasPackage(false);
                    }} />
                </View>
              ) : null}
            </>
          ) : (
            <Text style={styles.note}>Enter the total purchased quantity. A measured total replaces package count and size.</Text>
          )}
          <Text style={styles.note}>The paid amount and receipt text stay unchanged.</Text>
          <Button label={`Save quantity for ${line.rawText}`} disabled={props.disabled || !correction.success || unchanged}
            onPress={async () => {
              if (!correction.success || !props.onSave || editingRevision === null) return;
              if (await props.onSave(line, correction.data, editingRevision)) setEditingRevision(null);
            }} />
          <Button label="Cancel quantity correction" secondary disabled={props.disabled} onPress={() => setEditingRevision(null)} />
        </View>
      ) : null}
    </View>
  );
}
