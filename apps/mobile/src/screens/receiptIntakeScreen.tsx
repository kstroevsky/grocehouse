import { useState } from "react";
import { StatusBar } from "expo-status-bar";
import { Image, ScrollView, Text, View } from "react-native";
import type { ManualReceiptEvidence } from "../offline/outbox";
import { isManualReceiptSource } from "../localDb/receiptSessionSource";
import { ManualPurchaseForm } from "../receipts/intake/manualPurchaseForm";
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
  onSubmitManual: (evidence: ManualReceiptEvidence) => void;
  onRetryManual: () => void;
  onCheckManualRecovery?: () => Promise<boolean>;
  onTakePhoto: () => void;
  onChooseImage: () => void;
  onRestoreSource: () => void;
  onBack: () => void;
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const [recoveryFormSession, setRecoveryFormSession] = useState<string | null>(null);
  const sourceIdentity = props.session?.status === "selected"
    ? JSON.stringify([props.session.id, props.session.source_uri, props.session.source_name])
    : null;
  const recoveryOpen = sourceIdentity !== null && recoveryFormSession === sourceIdentity;
  const pendingRecovery = props.session?.status === "selected" && Boolean(props.session.pending_manual_recovery);
  const manualSession = props.session && isManualReceiptSource(props.session.source_uri);
  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>Add purchase</Text>
        {manualSession || pendingRecovery ? (
          <View style={styles.card}>
            <Text style={styles.strong}>{pendingRecovery ? "Manual receipt recovery saved" : "Manual purchase saved"}</Text>
            <Text style={styles.note}>Your submitted purchase is retained on this device.</Text>
            <Button label={props.session?.server_draft_id ? "Continue manual purchase review" : pendingRecovery ? "Retry manual receipt recovery" : "Retry manual purchase"} onPress={props.onRetryManual} disabled={props.busy || !props.databaseReady} />
          </View>
        ) : props.session && recoveryOpen ? (
          <>
            {props.sourceAvailable ? (
              <Image accessibilityLabel="Selected receipt image" source={{ uri: props.session.source_uri }} style={styles.receiptImage} resizeMode="contain" />
            ) : <Text style={styles.warningText}>The local image is unavailable. Manual recovery will use the retained server copy if it is still available.</Text>}
            <ManualPurchaseForm disabled={props.busy || !props.databaseReady} cancelDisabled={props.busy} onSubmit={props.onSubmitManual} onCancel={() => setRecoveryFormSession(null)} />
          </>
        ) : props.session ? (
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
            {props.session.status === "selected" && props.onCheckManualRecovery ? (
              <Button label="Enter failed receipt manually" secondary disabled={props.busy || !props.databaseReady} onPress={async () => {
                if (sourceIdentity && await props.onCheckManualRecovery?.()) setRecoveryFormSession(sourceIdentity);
              }} />
            ) : null}
          </>
        ) : manualOpen ? (
          <ManualPurchaseForm disabled={props.busy || !props.databaseReady} onSubmit={props.onSubmitManual} onCancel={() => setManualOpen(false)} />
        ) : (
          <>
            <Button label="Enter purchase manually" secondary onPress={() => setManualOpen(true)} disabled={props.busy || !props.databaseReady} />
            <Button label="Take receipt photo" onPress={props.onTakePhoto} disabled={props.busy || !props.databaseReady} />
            <Button label="Choose receipt image" secondary onPress={props.onChooseImage} disabled={props.busy || !props.databaseReady} />
          </>
        )}
        {props.session && !manualSession && !pendingRecovery && !recoveryOpen ? (
          <>
            <Button label="Take another receipt photo" secondary onPress={props.onTakePhoto} disabled={props.busy || !props.databaseReady} />
            <Button label="Choose another receipt image" secondary onPress={props.onChooseImage} disabled={props.busy || !props.databaseReady} />
          </>
        ) : null}
        <Button label="Back to Kitchen" secondary onPress={props.onBack} />
        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}
