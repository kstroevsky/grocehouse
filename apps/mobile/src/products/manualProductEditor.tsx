import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { ManualProductFieldEdit, ProductDetail } from "../api";
import { Button, SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { PackagePanelReview } from "./packagePanelReview";
import type { capturePackagePanel } from "./capturePackagePanel";

interface Props {
  capturePanel?: typeof capturePackagePanel;
  detail: ProductDetail;
  busy: boolean;
  onSaveManualField(edit: ManualProductFieldEdit): Promise<boolean>;
}

function savedValue(detail: ProductDetail, name: string) {
  return detail.fields.find(field => field.provider === "manual" && field.fieldName === name
    && field.userOverride && field.providerRecordId !== "legacy-global")?.value;
}

function TextCorrection({ detail, busy, onSaveManualField, fieldName }: Props & { fieldName: "ingredients" | "allergens" }) {
  const title = fieldName === "ingredients" ? "Ingredients" : "Allergens";
  const saved = savedValue(detail, fieldName);
  const revision = detail.manualRevisions?.[fieldName];
  const [draft, setDraft] = useState<{ text: string; revision: string }>();
  const text = draft?.text ?? (typeof saved === "string" ? saved : "");
  const stale = draft && draft.revision !== revision;
  async function save(value: string | null) {
    if (!revision || stale) return;
    if (await onSaveManualField({ fieldName, value, expectedRevision: revision })) setDraft(undefined);
  }
  return (
    <View style={styles.card}>
      <Text style={styles.strong}>{title}</Text>
      <TextInput accessibilityLabel={title} multiline placeholder={`Enter ${fieldName} from the package`}
        editable={!busy && !!revision} value={text} style={styles.productSearch}
        onChangeText={value => revision && setDraft({ text: value, revision: draft?.revision ?? revision })} />
      {stale ? <Text style={styles.note}>This field changed. Review the saved facts before editing again.</Text> : null}
      <Button label={`Save ${fieldName}`} disabled={busy || !revision || !!stale || !text.trim() || text.trim() === saved}
        onPress={() => void save(text.trim())} />
      {typeof saved === "string" && !draft ? (
        <Button label={`Remove ${fieldName} correction`} secondary disabled={busy || !revision} onPress={() => void save(null)} />
      ) : null}
      {draft ? <Button label={`Discard ${fieldName} changes`} secondary disabled={busy} onPress={() => setDraft(undefined)} /> : null}
    </View>
  );
}

const nutrients = [
  ["energy-kcal_100g", "Energy kcal"], ["proteins_100g", "Protein"],
  ["fat_100g", "Fat"], ["carbohydrates_100g", "Carbohydrates"],
] as const;
type Key = typeof nutrients[number][0];
type Edits = Partial<Record<Key, { text: string } | "unknown" | "clear">>;

export function ManualProductEditor(props: Props) {
  const { busy, detail } = props;
  const revision = detail.manualRevisions?.nutriments;
  const pack = detail.fields.find(f => f.fieldName === "quantity_text" && f.provider === "openfoodfacts" && !f.stale)?.value;
  const identity = [detail.product.barcode, typeof pack === "string" ? pack : null].filter(Boolean).join(" · ");
  const [draft, setDraft] = useState<{ revision: string; edits: Edits }>();
  const saved = savedValue(detail, "nutriments");
  const values = saved && typeof saved === "object" ? saved as Record<string, unknown> : {};
  const stale = draft && draft.revision !== revision;
  function change(key: Key, edit: Edits[Key]) {
    if (!revision) return;
    setDraft(old => ({ revision: old?.revision ?? revision, edits: { ...old?.edits, [key]: edit } }));
  }
  const patch: Extract<ManualProductFieldEdit, { fieldName: "nutriments" }>["value"] = {};
  let invalid = false;
  for (const [key] of nutrients) {
    const edit = draft?.edits[key];
    if (!edit) continue;
    if (typeof edit === "string") patch[key] = edit;
    else {
      const decimal = edit.text.trim().replace(",", ".");
      if (!/^\d+(?:\.\d+)?$/.test(decimal) || !Number.isFinite(Number(decimal))) invalid = true;
      else patch[key] = Number(decimal);
    }
  }
  return (
    <>
      {!revision ? <Text style={styles.note}>Refresh product details on an updated server to edit corrections.</Text> : null}
      <TextCorrection {...props} fieldName="ingredients" />
      <TextCorrection {...props} fieldName="allergens" />
      <View style={styles.card}>
        <Text style={styles.strong}>Nutrition per 100 g</Text>
        {props.capturePanel && revision && !draft && detail.product.kind === "packaged" && detail.product.barcode ? (
          <PackagePanelReview key={JSON.stringify([detail.product.id, detail.product.displayName, identity, revision])}
            product={detail.product.displayName} identity={identity} capture={props.capturePanel} busy={busy}
            onUse={rows => {
              const edits: Edits = {};
              for (const row of rows) edits[row.key] = { text: String(row.value) };
              setDraft({ revision, edits });
            }} />
        ) : null}
        <Text style={styles.note}>Only edited values change. Choose “Mark unknown” to withhold a value or “Use sources” to remove your correction.</Text>
        {nutrients.map(([key, label]) => {
          const edit = draft?.edits[key];
          const text = typeof edit === "object" ? edit.text : !edit && typeof values[key] === "number" ? String(values[key]) : "";
          const unknown = edit === "unknown" || (!edit && values[key] === null);
          return (
            <View key={key}>
              <Text style={styles.label}>{label}{key === "energy-kcal_100g" ? "" : " (g)"}</Text>
              <TextInput accessibilityLabel={`${label} per 100 g`} keyboardType="decimal-pad" editable={!busy && !!revision}
                placeholder={unknown ? "Marked unknown" : "Use sources"} value={text}
                onChangeText={value => change(key, { text: value })} style={styles.productSearch} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <SmallButton label={`Mark ${label} unknown`} text="Mark unknown" disabled={busy || !revision || unknown}
                  onPress={() => change(key, "unknown")} />
                <SmallButton label={`Use sources for ${label}`} text="Use sources" disabled={busy || !revision || edit === "clear" || (!edit && !(key in values))}
                  onPress={() => change(key, "clear")} />
              </View>
            </View>
          );
        })}
        {invalid ? <Text style={styles.note}>Enter a nonnegative amount or choose how to handle the missing value.</Text> : null}
        {stale ? <Text style={styles.note}>Nutrition changed. Review the saved facts before editing again.</Text> : null}
        <Button label="Save nutrition" disabled={busy || !draft || invalid || !!stale}
          onPress={async () => {
            if (!draft || invalid || stale) return;
            if (await props.onSaveManualField({ fieldName: "nutriments", value: patch, expectedRevision: draft.revision })) {
              setDraft(undefined);
            }
          }} />
        {draft ? <Button label="Discard nutrition changes" secondary disabled={busy} onPress={() => setDraft(undefined)} /> : null}
      </View>
    </>
  );
}
