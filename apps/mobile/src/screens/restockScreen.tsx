import { useState } from "react";
import type { Unit } from "@groceries/domain";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { MinimumStockRule, PantryItem, ShoppingIntent } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { quantity } from "../ui/displayFormatting";

interface RestockEditor {
  key: string;
  productId: string;
  productName: string;
  unit: Unit;
  rule: MinimumStockRule | null;
}

export function restockEditors(
  pantry: readonly PantryItem[],
  rules: readonly MinimumStockRule[],
): RestockEditor[] {
  const rulesByProduct = new Map(rules.map((rule) => [rule.productId, rule]));
  const editors: RestockEditor[] = rules.map((rule) => ({
    key: `${rule.productId}:${rule.minimum.unit}`,
    productId: rule.productId,
    productName: rule.productName,
    unit: rule.minimum.unit,
    rule,
  }));
  const seen = new Set(editors.map((editor) => editor.key));

  for (const item of pantry) {
    if (rulesByProduct.has(item.productId)) continue;
    const key = `${item.productId}:${item.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    editors.push({
      key,
      productId: item.productId,
      productName: item.displayName,
      unit: item.unit,
      rule: null,
    });
  }
  return editors.sort((left, right) => left.productName.localeCompare(right.productName) || left.key.localeCompare(right.key));
}

function positiveNumber(value: string): number | null {
  const parsed = Number(value.trim().replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function RuleEditor(props: {
  editor: RestockEditor;
  busy: boolean;
  onSave(productId: string, unit: Unit, minimum: number, target?: number): void;
  onRemove(productId: string): void;
}) {
  const [minimumInput, setMinimumInput] = useState(props.editor.rule ? String(props.editor.rule.minimum.value) : "");
  const [targetInput, setTargetInput] = useState(props.editor.rule?.target ? String(props.editor.rule.target.value) : "");
  const minimum = positiveNumber(minimumInput);
  const target = targetInput.trim() ? positiveNumber(targetInput) : undefined;
  const valid = minimum !== null && target !== null && (target === undefined || target >= minimum);

  return (
    <View style={styles.card}>
      <Text style={styles.itemName}>{props.editor.productName}</Text>
      <Text style={styles.note}>Stock unit · {props.editor.unit}</Text>
      {props.editor.rule ? (
        <Text style={styles.note}>
          Current · minimum {quantity(props.editor.rule.minimum.value, props.editor.rule.minimum.unit)}
          {props.editor.rule.target ? ` · refill to ${quantity(props.editor.rule.target.value, props.editor.rule.target.unit)}` : ""}
        </Text>
      ) : null}
      <View style={styles.correctionRow}>
        <Text style={styles.note}>Minimum</Text>
        <TextInput
          accessibilityLabel={`Minimum stock for ${props.editor.productName}`}
          keyboardType="decimal-pad"
          value={minimumInput}
          onChangeText={setMinimumInput}
          editable={!props.busy}
          style={styles.correctionInput}
        />
        <Text style={styles.note}>{props.editor.unit}</Text>
      </View>
      <View style={styles.correctionRow}>
        <Text style={styles.note}>Refill to</Text>
        <TextInput
          accessibilityLabel={`Restock target for ${props.editor.productName}`}
          keyboardType="decimal-pad"
          placeholder="Optional"
          value={targetInput}
          onChangeText={setTargetInput}
          editable={!props.busy}
          style={styles.correctionInput}
        />
        <Text style={styles.note}>{props.editor.unit}</Text>
      </View>
      <Button
        label={props.editor.rule ? "Update minimum" : "Save minimum"}
        disabled={props.busy || !valid}
        onPress={() => minimum !== null && props.onSave(
          props.editor.productId,
          props.editor.unit,
          minimum,
          target === null ? undefined : target,
        )}
      />
      {props.editor.rule ? (
        <Button
          label="Remove minimum"
          secondary
          disabled={props.busy}
          onPress={() => props.onRemove(props.editor.productId)}
        />
      ) : null}
    </View>
  );
}

export function RestockScreen(props: {
  pantry: readonly PantryItem[];
  rules: readonly MinimumStockRule[];
  intents: readonly ShoppingIntent[];
  busy: boolean;
  message: string | null;
  error: string | null;
  onSave(productId: string, unit: Unit, minimum: number, target?: number): void;
  onRemove(productId: string): void;
  onRefresh(): void;
  onBack(): void;
}) {
  const editors = restockEditors(props.pantry, props.rules);

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View>
            <Text accessibilityRole="header" style={styles.title}>Restock</Text>
            <Text style={styles.note}>Explicit minimums only</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Back to Kitchen" style={styles.linkButton} onPress={props.onBack}>
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

        <Text style={styles.sectionTitle}>Suggestions</Text>
        {props.intents.length === 0 ? <Text style={styles.empty}>Nothing is below an explicit minimum.</Text> : null}
        {props.intents.map((intent) => (
          <View style={styles.card} key={intent.id}>
            <Text style={styles.itemName}>{intent.productName}</Text>
            <Text style={styles.strong}>
              {intent.quantity ? `Restock ${quantity(intent.quantity.value, intent.quantity.unit)}` : "Restock amount needs conversion review"}
            </Text>
            {intent.quantityStatus !== "exact" ? <Text style={styles.note}>Quantity status · {intent.quantityStatus}</Text> : null}
          </View>
        ))}
        <Button label="Refresh restock suggestions" secondary disabled={props.busy} onPress={props.onRefresh} />

        <Text style={styles.sectionTitle}>Minimums</Text>
        {editors.length === 0 ? <Text style={styles.empty}>Add pantry stock before setting a restock minimum.</Text> : null}
        {editors.map((editor) => (
          <RuleEditor
            key={`${editor.key}:${editor.rule ? "persisted" : "draft"}`}
            editor={editor}
            busy={props.busy}
            onSave={props.onSave}
            onRemove={props.onRemove}
          />
        ))}
      </ScrollView>
    </View>
  );
}
