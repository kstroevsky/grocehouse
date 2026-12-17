import { StatusBar } from "expo-status-bar";
import { Pressable, ScrollView, Text, View } from "react-native";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";

export function HouseholdTransferScreen(props: {
  busy: boolean;
  message: string | null;
  error: string | null;
  resumeImportAvailable: boolean;
  onExport(): void;
  onImport(): void;
  onBack(): void;
}) {
  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View style={{ flex: 1, minWidth: 0, marginRight: 8 }}>
            <Text accessibilityRole="header" style={styles.title}>Household transfer</Text>
            <Text style={styles.subtitle}>Move the full household history with retained receipt media</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to Kitchen"
            style={[styles.linkButton, { alignItems: "center", flexShrink: 0, minWidth: 80 }]}
            onPress={props.onBack}
          >
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Export</Text>
          <Text style={styles.note}>
            Choose a folder, then Grocehouse writes the archive in verified chunks. On Android, the shared storage root
            cannot be selected. Choose an existing subfolder or create one in the picker. If an export with pending
            receipt media was interrupted, choose a folder again to resume the saved input.
          </Text>
          <Button label="Export household archive" onPress={props.onExport} disabled={props.busy} />
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Import</Text>
          <Text style={styles.note}>
            Choose an archive for this household. Uploaded chunks can be retried without duplicating restored records.
          </Text>
          <Button
            label={props.resumeImportAvailable ? "Resume import" : "Import household archive"}
            onPress={props.onImport}
            disabled={props.busy}
          />
          {props.resumeImportAvailable ? (
            <Text style={styles.note}>A previous upload can continue from the chunks already received by the server.</Text>
          ) : null}
        </View>

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}
