import { parseEuroMinorInput } from "../receipts/receiptAmount";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Image, ScrollView, Text, TextInput, View } from "react-native";
import { productAliasScope, allowsReceiptRoleReview, ANDROID_COLUMN_REVIEW_VERSION, type ReceiptLineCandidate } from "@groceries/domain";
import type { ReceiptPriceCheckCommand, ReviewedReceiptRole, ReceiptLineQuantityCorrection } from "@groceries/contracts";
import type {
  ExternalProductCandidate,
  ProductDetail,
  ProductOption,
  RecoveryCandidate,
  RecoveryPhoto,
  ReviewDraft,
} from "../api";
import { RepeatedPriceChecks } from "../receipts/review/RepeatedPriceChecks";
import { ReceiptPriceStrip } from "../receipts/review/ReceiptPriceStrip";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { euro } from "../ui/displayFormatting";
import { localPurchaseDateTime, parseLocalPurchaseDateTime } from "../receipts/purchaseDateTime";
import type { PendingRecoveryUpload } from "../receipts/intake/receiptIntakeWorkflow";
import {
  ProductDetailPreview,
  ProductIdentitySection,
  RecoveryEvidenceSection,
  ReviewSection,
} from "../receipts/review/receiptReviewPresentation";
import { receiptReviewConfirmationState, receiptReviewScreenModel } from "../receipts/review/receiptReviewScreenModel";

export function ReceiptReviewScreen(props: {
  draft: ReviewDraft;
  sourceUri: string;
  sourceAvailable: boolean;
  busy: boolean;
  savedOffline: boolean;
  error: string | null;
  productOptions: ProductOption[];
  showProductMatching: boolean;
  matchingLineId: string | null;
  productSearch: string;
  productDetail: ProductDetail | null;
  recoveryPhotos: RecoveryPhoto[];
  recoveryUpload: PendingRecoveryUpload | null;
  confirmationNeedsRecovery: boolean;
  onToggleProductMatching: () => void;
  onProductSearchChange: (value: string) => void;
  onToggleMatch: (line: ReceiptLineCandidate) => void;
  onCreateProduct: (line: ReceiptLineCandidate) => void;
  onCreateGenericProduct: (line: ReceiptLineCandidate) => void;
  onMatchProduct: (line: ReceiptLineCandidate, product: ProductOption) => void;
  onRejectProduct: (line: ReceiptLineCandidate) => void;
  onBarcodeLookup: (line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e") => Promise<void>;
  onSearchExternal: (line: ReceiptLineCandidate, query: string) => Promise<ExternalProductCandidate[]>;
  onChooseExternal: (line: ReceiptLineCandidate, product: ExternalProductCandidate) => void;
  onImportExternalForRecovery: (product: ExternalProductCandidate) => Promise<ProductOption | null>;
  onOpenProductDetail: (productId: string) => void;
  onChooseRecoveryPhoto: () => void;
  onTakeRecoveryPhoto: () => void;
  onRetryRecoveryUpload: () => Promise<boolean>;
  onRefreshRecoveryEvidence: () => Promise<boolean>;
  onPollRecoveryEvidence: (signal?: AbortSignal) => Promise<boolean>;
  onRetryRecoveryDetection: (photo: RecoveryPhoto) => Promise<boolean>;
  onAssignRecoveryEvidence: (args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }) => Promise<boolean>;
  onRejectRecoveryEvidence: (photo: RecoveryPhoto, candidate: RecoveryCandidate) => Promise<boolean>;
  onVerifyPrices?: (command: ReceiptPriceCheckCommand) => Promise<boolean>;
  onSaveReviewedAmount: (line: ReceiptLineCandidate, paidMinor: number, textEntryCharacters: number, reviewedRole?: ReviewedReceiptRole) => Promise<void>;
  onSaveReviewedQuantity: (line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number) => Promise<boolean>;
  onSavePrintedTotal: (printedTotalMinor: number, textEntryCharacters: number) => Promise<void>;
  onSavePurchaseDate: (purchasedAt: string) => Promise<void>;
  onDecideDuplicate: (action: "same_purchase" | "distinct_purchase") => void;
  onRecoverConfirmation: () => void;
  onConfirmPurchase: () => void;
  onRefreshReview: () => void;
  onRestoreSource: () => void;
  onBack: () => void;
}) {
  const model = receiptReviewScreenModel(props.draft);
  const scroll = useRef<ScrollView>(null);
  const reviewTop = useRef(0);
  const [editing, setEditing] = useState<string[]>([]);
  const onEditing = useCallback((key: string, active: boolean) => {
    setEditing((keys) => active ? [...keys, key] : keys.filter((id) => id !== key));
  }, []);
  const nextPrice = props.sourceAvailable && props.draft.parser.provider === "android-mlkit-latin"
    ? model.needsReview[0] : undefined;
  const readOnly = props.busy || props.savedOffline;
  const pendingDetection = props.recoveryPhotos.some((photo) => photo.detection?.state === "in_progress");
  const pollRecoveryEvidence = useRef(props.onPollRecoveryEvidence);
  pollRecoveryEvidence.current = props.onPollRecoveryEvidence;

  useEffect(() => {
    if (!pendingDetection || props.busy || props.savedOffline) return;
    let active = AppState.currentState !== "background" && AppState.currentState !== "inactive";
    let disposed = false;
    let inFlight = false;
    let failureCount = 0;
    let controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const schedule = (delayMs: number) => {
      clearTimer();
      if (disposed || !active) return;
      timer = setTimeout(() => { void refresh(); }, delayMs);
    };
    const refresh = async () => {
      if (disposed || !active || inFlight) return;
      inFlight = true;
      const requestController = controller;
      try {
        const succeeded = await pollRecoveryEvidence.current(requestController.signal);
        if (requestController.signal.aborted) return;
        failureCount = succeeded ? 0 : Math.min(failureCount + 1, 4);
      } catch {
        if (!requestController.signal.aborted) failureCount = Math.min(failureCount + 1, 4);
      } finally {
        inFlight = false;
        schedule(Math.min(5000 * (2 ** failureCount), 60000));
      }
    };

    const subscription = AppState.addEventListener("change", (state) => {
      const wasActive = active;
      active = state === "active";
      if (!active) {
        controller.abort();
        clearTimer();
      } else if (!wasActive) {
        controller = new AbortController();
        if (!inFlight) schedule(1000);
      }
    });
    schedule(5000);
    return () => {
      disposed = true;
      controller.abort();
      clearTimer();
      subscription.remove();
    };
  }, [pendingDetection, props.busy, props.draft.id, props.savedOffline]);
  const confirmation = receiptReviewConfirmationState(model, {
    busy: props.busy,
    confirmationNeedsRecovery: props.confirmationNeedsRecovery,
  });

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView ref={scroll} testID="receipt-review-scroll" style={{ flex: 1 }} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>{props.draft.parser.provider === "manual-entry" ? "Review manual purchase" : "Review receipt"}</Text>
        {(props.draft.parser.version === ANDROID_COLUMN_REVIEW_VERSION || allowsReceiptRoleReview(props.draft.parser.version)) ? (
          <Text style={styles.warningText}>
            Check each row against the receipt image. Save each amount, including deposits and discounts. Enter any unknown quantities before approving those items.
          </Text>
        ) : null}
        {nextPrice?.sourceRegion?.price ? (
          <Button
            label={`Check prices · ${model.needsReview.length} left`}
            secondary disabled={props.busy}
            onPress={() => scroll.current?.scrollTo({ y: Math.max(0, reviewTop.current - 16), animated: true })}
          />
        ) : null}
        {props.sourceAvailable && props.onVerifyPrices && !readOnly && !editing.length && !props.confirmationNeedsRecovery ? (
          <RepeatedPriceChecks key={JSON.stringify([props.draft.id, props.draft.reviewRevision, props.sourceUri])}
            draft={props.draft} uri={props.sourceUri} disabled={readOnly} onVerify={props.onVerifyPrices} />
        ) : null}
        {props.savedOffline ? (
          <View style={styles.card}>
            <Text accessibilityRole="alert" style={styles.warningText}>
              Saved offline review. This receipt may have changed on the server. Refresh to edit or confirm.
            </Text>
            <Button label="Refresh receipt from server" secondary onPress={props.onRefreshReview} disabled={props.busy} />
          </View>
        ) : null}
        <Text style={styles.subtitle}>
          {props.draft.storeName} · {props.draft.printedTotal === null ? "total unknown" : euro(props.draft.printedTotal.minor)}
        </Text>
        {props.draft.parser.provider === "manual-entry" ? (
          <Text style={styles.note}>Manually entered purchase evidence.</Text>
        ) : props.sourceAvailable ? (
          <Image source={{ uri: props.sourceUri }} style={styles.receiptImage} resizeMode="contain" />
        ) : (
          <>
            <Text style={styles.warningText}>Receipt image is no longer available on this device.</Text>
            <Button label="Restore receipt image" onPress={props.onRestoreSource} disabled={readOnly} />
          </>
        )}

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Receipt integrity</Text>
          <EditablePurchaseDate
            key={`${props.draft.id}:${props.draft.purchasedAt}`}
            purchasedAt={props.draft.purchasedAt}
            disabled={readOnly || props.draft.status === "confirmed"}
            onSave={props.onSavePurchaseDate}
          />
          <Text style={model.itemSumCheck?.state === "pass" ? styles.strong : styles.warningText}>
            {model.itemSumCheck?.state === "pass"
              ? "Reconciled"
              : model.itemSumCheck?.state === "fail"
                ? "Discrepancy"
                : "Insufficient evidence"}
          </Text>
          <Text style={styles.note}>{model.itemSumCheck?.message ?? "Receipt total evidence is unavailable."}</Text>
          {model.computedMinor !== null ? (
            <View style={styles.summaryRow}>
              <Text style={styles.label}>Verified line sum</Text>
              <Text style={styles.strong}>{euro(model.computedMinor)}</Text>
            </View>
          ) : null}
          <EditablePrintedTotal
            key={props.draft.printedTotal?.minor ?? "missing"}
            printedTotalMinor={props.draft.printedTotal?.minor ?? null}
            disabled={readOnly}
            onSave={props.onSavePrintedTotal}
          />
        </View>

        {model.duplicateState !== "clear" ? (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Possible duplicate purchase</Text>
            <Text style={styles.warningText}>
              {model.duplicateState === "needs_review"
                ? `This receipt looks like ${props.draft.duplicateReview?.matchedDraftId ?? "an earlier receipt"}. Confirm whether it is the same purchase.`
                : model.duplicateState === "same_purchase"
                  ? "Marked as the same purchase. Purchase confirmation is blocked to prevent duplicate stock."
                  : "Marked as a different purchase. You can continue reviewing and confirm it normally."}
            </Text>
            {model.duplicateState === "needs_review" ? (
              <>
                <Button
                  label="Same purchase"
                  secondary
                  disabled={readOnly}
                  onPress={() => props.onDecideDuplicate("same_purchase")}
                />
                <Button
                  label="Different purchase"
                  disabled={readOnly}
                  onPress={() => props.onDecideDuplicate("distinct_purchase")}
                />
              </>
            ) : null}
          </View>
        ) : null}

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Product matching</Text>
          <Text style={styles.note}>{productAliasScope(props.draft.storeName)
            ? "Grocehouse can reuse confirmed matches from this retailer. New matches are learned when you confirm the purchase."
            : "The store is unknown. Choose Match to search saved products or Open Food Facts. Grocehouse won’t apply or save retailer matches for this receipt."}</Text>
          <Button
            label={props.showProductMatching
              ? "Hide product matching"
              : `Review product matches · ${model.unresolvedProductCount} new`}
            secondary
            onPress={props.onToggleProductMatching}
            disabled={readOnly}
          />
          {props.showProductMatching ? (
            <ProductIdentitySection
              lines={model.pendingStockLines}
              products={props.productOptions}
              matchingLineId={props.matchingLineId}
              search={props.productSearch}
              disabled={readOnly}
              onSearch={props.onProductSearchChange}
              onToggleMatch={props.onToggleMatch}
              onCreate={props.onCreateProduct}
              onCreateGeneric={props.onCreateGenericProduct}
              onMatch={props.onMatchProduct}
              onReject={props.onRejectProduct}
              onBarcodeLookup={props.onBarcodeLookup}
              onSearchExternal={props.onSearchExternal}
              onChooseExternal={props.onChooseExternal}
              onOpenProductDetail={props.onOpenProductDetail}
            />
          ) : null}
          {props.productDetail ? (
            <ProductDetailPreview
              detail={props.productDetail}
              disabled={readOnly}
              onOpen={() => props.onOpenProductDetail(props.productDetail!.product.id)}
            />
          ) : null}
        </View>

        {(model.unresolvedProductCount > 0 || props.recoveryPhotos.length > 0 || props.recoveryUpload) ? (
          <RecoveryEvidenceSection
            draftId={props.draft.id}
            photos={props.recoveryPhotos}
            pendingUpload={props.recoveryUpload}
            lines={model.stockLines}
            unresolvedLines={model.unresolvedStockLines}
            products={props.productOptions}
            disabled={readOnly}
            onChoosePhoto={props.onChooseRecoveryPhoto}
            onTakePhoto={props.onTakeRecoveryPhoto}
            onRetryUpload={props.onRetryRecoveryUpload}
            onRefresh={props.onRefreshRecoveryEvidence}
            onRetryDetection={props.onRetryRecoveryDetection}
            onSearchExternal={props.onSearchExternal}
            onImportExternalProduct={props.onImportExternalForRecovery}
            onAssign={props.onAssignRecoveryEvidence}
            onClearAssignment={props.onRejectProduct}
            onReject={props.onRejectRecoveryEvidence}
          />
        ) : null}

        {model.needsReview.length > 0 ? (
          <View onLayout={(event) => { reviewTop.current = event.nativeEvent.layout.y; }}>
            {nextPrice?.sourceRegion?.price ? (
              <>
                <Text accessibilityLiveRegion="polite" style={styles.strong}>
                  Row {nextPrice.sequence} · {model.needsReview.length} left to check
                </Text>
                <ReceiptPriceStrip key={props.sourceUri} uri={props.sourceUri} line={nextPrice} />
              </>
            ) : null}
            <ReviewSection
              title="Needs review"
              onEditing={onEditing}
              parserVersion={props.draft.parser.version}
              lines={model.needsReview}
              allowRoleChoice={allowsReceiptRoleReview(props.draft.parser.version)}
              onSaveAmount={props.onSaveReviewedAmount}
              reviewRevision={props.draft.reviewRevision} onSaveQuantity={props.onSaveReviewedQuantity}
              disabled={readOnly}
            />
          </View>
        ) : null}
        <ReviewSection onEditing={onEditing} title="Ready to approve" lines={model.readyForConfirmation} reviewRevision={props.draft.reviewRevision} onSaveQuantity={props.onSaveReviewedQuantity} disabled={readOnly} />
        <ReviewSection onEditing={onEditing} title="Pending · unresolved evidence" lines={model.unresolvedEvidence} reviewRevision={props.draft.reviewRevision} onSaveQuantity={props.onSaveReviewedQuantity} disabled={readOnly} />
        <ReviewSection title="Confirmed" lines={model.confirmedLines} />

        {props.confirmationNeedsRecovery ? (
          <>
            <Text accessibilityRole="alert" style={styles.error}>The previous confirmation conflicted with current server state and needs review.</Text>
            <Button
              label="Refresh receipt for recovery"
              secondary
              onPress={props.onRecoverConfirmation}
              disabled={readOnly}
            />
          </>
        ) : null}
        <Button
          label={confirmation.label}
          onPress={props.onConfirmPurchase}
          disabled={confirmation.disabled || props.savedOffline}
        />
        <Button label="Back to Kitchen" secondary onPress={props.onBack} />
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}
      </ScrollView>
    </View>
  );
}

function EditablePurchaseDate(props: {
  purchasedAt: string;
  disabled: boolean;
  onSave(purchasedAt: string): Promise<void>;
}) {
  const originalLocalValue = localPurchaseDateTime(new Date(props.purchasedAt));
  const [value, setValue] = useState(originalLocalValue);
  // An untouched OCR timestamp may contain seconds or fall in a repeated DST hour.
  const parsed = value === originalLocalValue ? props.purchasedAt : parseLocalPurchaseDateTime(value);
  return (
    <View>
      <Text style={styles.label}>Purchase date and time (local)</Text>
      <View testID="receipt-purchase-date-controls" style={styles.amountEditColumn}>
        <TextInput
          accessibilityLabel="Purchase date and time"
          value={value}
          onChangeText={setValue}
          placeholder="YYYY-MM-DD HH:mm"
          autoCorrect={false}
          maxLength={16}
          style={[styles.amountInput, { width: "100%" }]}
          editable={!props.disabled}
        />
        <Button label="Save purchase date" disabled={props.disabled || !parsed} onPress={() => parsed ? props.onSave(parsed) : Promise.resolve()} />
      </View>
      {!parsed ? <Text style={styles.warningText}>Enter a valid local date and time (YYYY-MM-DD HH:mm).</Text> : null}
    </View>
  );
}

function EditablePrintedTotal(props: {
  printedTotalMinor: number | null;
  disabled: boolean;
  onSave: (printedTotalMinor: number, textEntryCharacters: number) => Promise<void>;
}) {
  const [value, setValue] = useState(
    props.printedTotalMinor === null ? "" : (props.printedTotalMinor / 100).toFixed(2).replace(".", ","),
  );
  const validMinor = parseEuroMinorInput(value);

  return (
    <View>
      <View style={styles.summaryRow}>
        <Text style={styles.label}>Printed total</Text>
        <Text style={props.printedTotalMinor === null ? styles.warningText : styles.strong}>
          {props.printedTotalMinor === null ? "Unknown" : euro(props.printedTotalMinor)}
        </Text>
      </View>
      {props.printedTotalMinor === null ? (
        <Text style={styles.note}>Enter the amount printed beside the receipt total before completing the receipt.</Text>
      ) : null}
      <View style={styles.amountEditRow}>
        <TextInput
          accessibilityLabel="Printed receipt total"
          value={value}
          onChangeText={setValue}
          placeholder="0,00"
          inputMode="decimal"
          maxLength={64}
          style={styles.amountInput}
          editable={!props.disabled}
        />
        <Text>€</Text>
        <Button
          label="Save printed total"
          onPress={() => validMinor === undefined
            ? Promise.resolve()
            : props.onSave(
                validMinor,
                validMinor === props.printedTotalMinor ? 0 : value.trim().length,
              )}
          disabled={props.disabled || validMinor === undefined}
        />
      </View>
    </View>
  );
}
