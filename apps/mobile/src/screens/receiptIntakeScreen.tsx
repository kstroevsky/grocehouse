import { useEffect, useRef, useState } from "react";
import { StatusBar } from "expo-status-bar";
import { Image, ScrollView, Text, TextInput, View } from "react-native";
import type { ManualReceiptEvidence } from "../offline/outbox";
import { MISSING_RECEIPT_SOURCE_URI, isManualReceiptSource } from "../localDb/receiptSessionSource";
import type { ManualRecoveryCheck } from "../receipts/intake/receiptIntakeWorkflow";
import { ManualPurchaseForm } from "../receipts/intake/manualPurchaseForm";
import type { ReceiptSessionRow } from "../localDb";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import type { NativeReceiptOcrResult } from "../../modules/receipt-ocr";
import { previewWithDepositCheck } from "../receipts/intake/previewNativeReceipt";

export function ReceiptIntakeScreen(props: {
  session: ReceiptSessionRow | null;
  sourceAvailable: boolean;
  originalMissing?: boolean;
  busy: boolean;
  databaseReady: boolean;
  message: string | null;
  error: string | null;
  onAnalyze: (purchaseDay?: string) => void;
  onSubmitManual: (evidence: ManualReceiptEvidence) => void;
  onRetryManual: () => void;
  onCheckManualRecovery?: () => Promise<ManualRecoveryCheck | null>;
  onTakePhoto: () => void;
  onChooseImage: () => void;
  onRestoreSource: () => void;
  onBack: () => void;
  showLocalOcrQa?: boolean;
  onPreviewLocalOcr?: (uri: string) => Promise<NativeReceiptOcrResult>;
  onCheckLocalLabel?: (uri: string, region: number[]) => Promise<string | null>;
  nativeReceiptSubmissionEnabled?: boolean;
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const [recovery, setRecovery] = useState<(ManualRecoveryCheck & { identity: string }) | null>(null);
  const [localOcrPreview, setLocalOcrPreview] = useState<{
    result: NativeReceiptOcrResult;
    interpretation: string;
    rows: string[];
  } | null>(null);
  const [localOcrError, setLocalOcrError] = useState<string | null>(null);
  const [localOcrBusy, setLocalOcrBusy] = useState(false);
  const [purchaseDay, setPurchaseDay] = useState("");
  const localOcrGeneration = useRef(0);
  const sourceIdentity = props.session?.status === "selected"
    ? JSON.stringify([props.session.id, props.session.source_uri, props.session.source_name])
    : null;
  const recoveryOpen = sourceIdentity !== null && recovery?.identity === sourceIdentity;
  const pendingRecovery = props.session?.status === "selected" && Boolean(props.session.pending_manual_recovery);
  const manualSession = props.session && isManualReceiptSource(props.session.source_uri);

  useEffect(() => {
    localOcrGeneration.current += 1;
    setRecovery(null);
    setLocalOcrPreview(null);
    setLocalOcrError(null);
    setLocalOcrBusy(false);
    if (props.session) {
      const suggested = new Date(props.session.updated_at);
      const pad = (value: number) => String(value).padStart(2, "0");
      setPurchaseDay(Number.isFinite(suggested.getTime())
        ? `${suggested.getFullYear()}-${pad(suggested.getMonth() + 1)}-${pad(suggested.getDate())}`
        : "");
    } else {
      setPurchaseDay("");
    }
  }, [sourceIdentity]);

  useEffect(() => () => {
    localOcrGeneration.current += 1;
  }, []);

  async function previewLocalOcr(): Promise<void> {
    const session = props.session;
    if (!session || !props.onPreviewLocalOcr || !props.sourceAvailable || localOcrBusy) return;
    const generation = ++localOcrGeneration.current;
    setLocalOcrBusy(true);
    setLocalOcrPreview(null);
    setLocalOcrError(null);
    try {
      const result = await props.onPreviewLocalOcr(session.source_uri);
      if (generation !== localOcrGeneration.current) return;
      const check = props.onCheckLocalLabel;
      const preview = await previewWithDepositCheck(result, session.id,
        check ? (region) => check(session.source_uri, region) : undefined);
      if (generation === localOcrGeneration.current) setLocalOcrPreview({ result, ...preview });
    } catch (error) {
      if (generation === localOcrGeneration.current) {
        setLocalOcrError(error instanceof Error ? error.message : "Local OCR preview failed");
      }
    } finally {
      if (generation === localOcrGeneration.current) setLocalOcrBusy(false);
    }
  }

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
            <ManualPurchaseForm disabled={props.busy || !props.databaseReady} cancelDisabled={props.busy}
              purchaseDay={recovery.purchaseDay} nonEuroMarker={recovery.nonEuroMarker}
              guide={props.sourceAvailable && (recovery.rows.length || recovery.savings || recovery.payment) ? { uri: props.session.source_uri, ...recovery } : undefined}
              onSubmit={props.onSubmitManual} onCancel={() => setRecovery(null)} />
          </>
        ) : props.session ? (
          <>
            {props.sourceAvailable ? (
              <Image source={{ uri: props.session.source_uri }} style={styles.receiptImage} resizeMode="contain" />
            ) : null}
            {!props.sourceAvailable || props.originalMissing ? (
              <>
                <Text style={styles.warningText}>{props.sourceAvailable
                  ? "The HEIC original is missing. Restore the same receipt and choose Keep both before uploading."
                  : "Receipt image is no longer available on this device."}</Text>
                <Button label="Restore receipt image" onPress={props.onRestoreSource} disabled={props.busy || !props.databaseReady} />
              </>
            ) : null}
            <Text style={styles.subtitle}>{props.session.source_name}</Text>
            <Text style={styles.note}>
              {props.nativeReceiptSubmissionEnabled
                ? "For new receipts, this phone reads the text and sends it with the image to your household server."
                : "For new receipts, the app sends the image to your household server for analysis."}
              {" "}Review the details before confirming the purchase.
            </Text>
            {props.nativeReceiptSubmissionEnabled ? (
              <View style={styles.card}>
                <Text style={styles.label}>Purchase date</Text>
                <Text style={styles.note}>Suggested from when this image was added. Check the printed receipt date and edit if needed.</Text>
                <TextInput
                  accessibilityLabel="Purchase date"
                  style={styles.amountInput}
                  keyboardType="numbers-and-punctuation"
                  placeholder="YYYY-MM-DD"
                  value={purchaseDay}
                  onChangeText={setPurchaseDay}
                  editable={!props.busy}
                />
              </View>
            ) : null}
            <Button label={props.busy ? "Analyzing receipt…" : "Analyze receipt"} onPress={() => props.onAnalyze(purchaseDay)} disabled={props.busy || localOcrBusy || !props.sourceAvailable} />
            {props.showLocalOcrQa && props.onPreviewLocalOcr ? (
              <Button
                label={localOcrBusy ? "Recognizing locally…" : "Preview local OCR (QA)"}
                secondary
                onPress={() => void previewLocalOcr()}
                disabled={props.busy || localOcrBusy || !props.sourceAvailable}
              />
            ) : null}
            {props.showLocalOcrQa && (localOcrBusy || localOcrError || localOcrPreview) ? (
              <View style={styles.card}>
                <Text style={styles.strong}>Local OCR preview (QA only)</Text>
                <Text style={styles.note}>This local preview is read-only. It does not create a receipt draft or change stock.</Text>
                {localOcrBusy ? <Text style={styles.note}>Recognizing the retained image on this device…</Text> : null}
                {localOcrError ? <Text accessibilityRole="alert" style={styles.error}>{localOcrError}</Text> : null}
                {localOcrPreview ? (
                  <>
                    <Text style={styles.note}>
                      {localOcrPreview.result.engine} · {localOcrPreview.result.imageWidth} × {localOcrPreview.result.imageHeight} px · rotation {localOcrPreview.result.rotationDegrees}° · {localOcrPreview.result.lines.length} lines
                    </Text>
                    <Text style={styles.note}>{localOcrPreview.interpretation}</Text>
                    {localOcrPreview.rows.map((row) => <Text key={row} style={styles.note}>{row}</Text>)}
                    {localOcrPreview.result.lines.map((line) => (
                      <View key={line.id}>
                        <Text style={styles.strong}>{line.text || "(empty line)"}</Text>
                        <Text style={styles.note}>
                          Line box {line.bounds
                            ? `${line.bounds.left}, ${line.bounds.top}, ${line.bounds.right}, ${line.bounds.bottom}`
                            : "unavailable"} · confidence {line.confidence === null ? "unknown" : line.confidence.toFixed(2)}
                        </Text>
                        {line.elements.map((element) => (
                          <Text key={element.id} style={styles.note}>
                            ↳ {element.text} · box {element.bounds
                              ? `${element.bounds.left}, ${element.bounds.top}, ${element.bounds.right}, ${element.bounds.bottom}`
                              : "unavailable"} · confidence {element.confidence === null ? "unknown" : element.confidence.toFixed(2)}
                          </Text>
                        ))}
                      </View>
                    ))}
                  </>
                ) : null}
              </View>
            ) : null}
            {props.session.status === "selected" && props.session.source_uri !== MISSING_RECEIPT_SOURCE_URI && props.onCheckManualRecovery ? (
              <Button label={props.sourceAvailable && !props.originalMissing ? "Enter failed receipt manually" : "Check receipt on server"}
                secondary disabled={props.busy || !props.databaseReady} onPress={async () => {
                const generation = localOcrGeneration.current;
                const checked = await props.onCheckManualRecovery?.();
                if (sourceIdentity && checked && generation === localOcrGeneration.current) {
                  setRecovery({ ...checked, identity: sourceIdentity });
                }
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
              <Button label="Take another receipt photo" secondary onPress={props.onTakePhoto} disabled={props.busy || localOcrBusy || !props.databaseReady} />
              <Button label="Choose another receipt image" secondary onPress={props.onChooseImage} disabled={props.busy || localOcrBusy || !props.databaseReady} />
          </>
        ) : null}
        <Button label="Back to Kitchen" secondary onPress={props.onBack} />
        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}
