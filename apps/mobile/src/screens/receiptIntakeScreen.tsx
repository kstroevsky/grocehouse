import { StatusBar } from "expo-status-bar";
import { Image, ScrollView, Text, View } from "react-native";
import type { ReceiptSessionRow } from "../localDb";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";

export function ReceiptIntakeScreen(props: {
  session: ReceiptSessionRow | null;
  sourceAvailable: boolean;
  busy: boolean;
  databaseReady: boolean;
  message: string | null;
  error: string | null;
  onAnalyze: () => void;
  onTakePhoto: () => void;
  onChooseImage: () => void;
  onRestoreSource: () => void;
  onBack: () => void;
}) {
  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Add purchase</Text>
        {props.session ? (
          <>
            {props.sourceAvailable ? (
              <Image source={{ uri: props.session.source_uri }} style={styles.receiptImage} resizeMode="contain" />
            ) : (
              <>
                <Text style={styles.warningText}>Receipt image is no longer available on this device.</Text>
                <Button label="Restore receipt image" onPress={props.onRestoreSource} disabled={props.busy || !props.databaseReady} />
              </>
            )}
            <Text style={styles.subtitle}>{props.session.source_name}</Text>
            <Text style={styles.note}>Local receipt OCR with explicit review before purchase confirmation</Text>
            <Button label={props.busy ? "Analyzing receipt…" : "Analyze receipt"} onPress={props.onAnalyze} disabled={props.busy || !props.sourceAvailable} />
          </>
        ) : (
          <>
            <Button label="Take receipt photo" onPress={props.onTakePhoto} disabled={props.busy || !props.databaseReady} />
            <Button label="Choose receipt image" secondary onPress={props.onChooseImage} disabled={props.busy || !props.databaseReady} />
          </>
        )}
        <Button label="Take another receipt photo" secondary onPress={props.onTakePhoto} disabled={props.busy || !props.databaseReady} />
        <Button label="Choose another receipt image" secondary onPress={props.onChooseImage} disabled={props.busy || !props.databaseReady} />
        <Button label="Back to Kitchen" secondary onPress={props.onBack} />
        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}
