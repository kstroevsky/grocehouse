import { parseEuroMinorInput } from "../receiptAmount";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, TextInput, View } from "react-native";
import { canVerifySingleReceiptItem, type ReceiptLineCandidate } from "@groceries/domain";
import type { ReviewedReceiptRole, ReceiptLineQuantityCorrection } from "@groceries/contracts";
import {
  recoveryPhotoMediaSource,
  type ExternalProductCandidate,
  type ProductDetail,
  type ProductOption,
  type RecoveryCandidate,
  type RecoveryPhoto,
} from "../../api";
import { Button, SmallButton } from "../../ui/appControls";
import { styles } from "../../ui/appStyles";
import { BarcodeScanner } from "../../ui/barcodeScanner";
import { euro, formatProductValue, isUnresolvedProductId, quantity } from "../../ui/displayFormatting";
import type { PendingRecoveryUpload } from "../intake/receiptIntakeWorkflow";
import { recoveryCropLayout } from "../intake/recoveryCrop";
import { ReceiptQuantityEditor } from "./receiptQuantityEditor";

export function ReviewSection(props: {
  title: string;
  lines: ReceiptLineCandidate[];
  allowRoleChoice?: boolean;
  onEditing?: (key: string, active: boolean) => void;
  parserVersion?: string;
  onSaveAmount?: (line: ReceiptLineCandidate, paidMinor: number, textEntryCharacters: number, reviewedRole?: ReviewedReceiptRole) => Promise<void>;
  reviewRevision?: number;
  onSaveQuantity?: (line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number) => Promise<boolean>;
  disabled?: boolean;
}) {
  if (props.lines.length === 0) return null;
  return (
    <View>
      <Text style={styles.sectionTitle}>{props.title}</Text>
      {props.lines.map((line) => (
        <View key={line.id}>
          {props.onSaveAmount ? (
            <EditableReviewLine
              needsRole={Boolean(props.allowRoleChoice && line.role === "other")}
              line={line} onEditing={props.onEditing} onSave={props.onSaveAmount} disabled={props.disabled}
              allowSingle={canVerifySingleReceiptItem(props.parserVersion ?? "", line)}
              reviewRevision={props.reviewRevision} onSaveQuantity={props.onSaveQuantity}
            />
          ) : (
            <>
              <View style={styles.reviewLine}>
                <View style={styles.itemText}>
                  <Text style={styles.strong}>{line.rawText}</Text>
                  <Text style={styles.note}>{line.role}{line.productId?.includes("unknown") ? " · generic" : ""}</Text>
                </View>
                <Text>{euro(line.paidAmount.minor)}</Text>
              </View>
              <ReceiptQuantityEditor line={line} onEditing={props.onEditing} reviewRevision={props.reviewRevision} onSave={props.onSaveQuantity} disabled={props.disabled} />
            </>
          )}
        </View>
      ))}
    </View>
  );
}

export function ProductDetailPreview(props: { detail: ProductDetail; onOpen: () => void; disabled?: boolean }) {
  const previewFields = props.detail.fields.filter((field) =>
    ["brand", "quantity_text", "ingredients", "allergens"].includes(field.fieldName),
  ).slice(0, 3);

  return (
    <View style={styles.identityCard}>
      <Text style={styles.strong}>{props.detail.product.displayName}</Text>
      <Text style={styles.note}>GTIN · {props.detail.product.barcode ?? "No verified barcode"}</Text>
      {previewFields.map((field) => (
        <View key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
          <Text style={styles.note}>{field.fieldName.replace(/_/g, " ")}</Text>
          <Text style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
          <Text style={styles.note}>{field.provider} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}</Text>
        </View>
      ))}
      <Button label="View product details and sources" secondary disabled={props.disabled} onPress={props.onOpen} />
    </View>
  );
}

function RecoverySourceCrop(props: {
  draftId: string;
  photo: RecoveryPhoto;
  candidate: RecoveryCandidate;
}) {
  const region = props.candidate.sourceRegion;
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [imageLoadError, setImageLoadError] = useState(false);
  const mediaSource = useMemo(
    () => recoveryPhotoMediaSource(props.draftId, props.photo.clientPhotoId),
    [props.draftId, props.photo.clientPhotoId],
  );
  const page = region?.page;

  useEffect(() => {
    if (page !== 0) {
      setImageSize(null);
      setImageLoadError(false);
      return;
    }
    let active = true;
    setImageSize(null);
    setImageLoadError(false);
    void Image.getSizeWithHeaders(mediaSource.uri, mediaSource.headers)
      .then((size) => {
        if (!active) return;
        if (Number.isFinite(size.width) && size.width > 0 && Number.isFinite(size.height) && size.height > 0) {
          setImageSize(size);
        } else {
          setImageLoadError(true);
        }
      })
      .catch(() => {
        if (active) setImageLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [mediaSource, page]);

  if (!region) return null;
  if (region.page !== 0) {
    return <Text style={styles.note}>Source crop unavailable for page {region.page + 1}</Text>;
  }
  if (imageLoadError) return <Text style={styles.note}>Source crop unavailable</Text>;
  if (!imageSize) return <Text style={styles.note}>Loading source crop…</Text>;
  const layout = recoveryCropLayout(imageSize, region);
  if (!layout) return <Text style={styles.note}>Source region is outside the retained image</Text>;

  return (
    <View>
      <Text style={styles.note}>Source crop</Text>
      <View
        style={[
          styles.recoveryCrop,
          { width: layout.viewportWidth, height: layout.viewportHeight },
        ]}
      >
        <Image
          source={mediaSource}
          resizeMode="stretch"
          style={{
            position: "absolute",
            width: layout.imageWidth,
            height: layout.imageHeight,
            left: layout.imageLeft,
            top: layout.imageTop,
          }}
          onError={() => setImageLoadError(true)}
        />
      </View>
    </View>
  );
}

export function RecoveryEvidenceSection(props: {
  draftId: string;
  photos: RecoveryPhoto[];
  pendingUpload: PendingRecoveryUpload | null;
  lines: ReceiptLineCandidate[];
  unresolvedLines: ReceiptLineCandidate[];
  products: ProductOption[];
  disabled: boolean;
  onChoosePhoto: () => void;
  onTakePhoto: () => void;
  onRetryUpload: () => Promise<boolean>;
  onRefresh: () => Promise<boolean>;
  onRetryDetection: (photo: RecoveryPhoto) => Promise<boolean>;
  onSearchExternal: (line: ReceiptLineCandidate, query: string) => Promise<ExternalProductCandidate[]>;
  onImportExternalProduct: (product: ExternalProductCandidate) => Promise<ProductOption | null>;
  onAssign: (args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }) => Promise<boolean>;
  onClearAssignment: (line: ReceiptLineCandidate) => void;
  onReject: (photo: RecoveryPhoto, candidate: RecoveryCandidate) => Promise<boolean>;
}) {
  const [activeCandidateId, setActiveCandidateId] = useState<string | null>(null);
  const [selectedLineId, setSelectedLineId] = useState("");
  const [selectedProductId, setSelectedProductId] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [externalResults, setExternalResults] = useState<ExternalProductCandidate[]>([]);
  const [externalSearchState, setExternalSearchState] = useState<"idle" | "loading" | "ready" | "empty" | "failed">("idle");
  const [importingBarcode, setImportingBarcode] = useState<string | null>(null);
  const [importedProduct, setImportedProduct] = useState<ProductOption | null>(null);
  const externalRequestRevision = useRef(0);

  useEffect(() => () => {
    externalRequestRevision.current += 1;
  }, [props.draftId]);

  function clearExternalLookup() {
    externalRequestRevision.current += 1;
    setExternalSearchState("idle");
    setExternalResults([]);
    setImportingBarcode(null);
  }

  const availableProducts = useMemo(
    () => importedProduct && !props.products.some((product) => product.id === importedProduct.id)
      ? [...props.products, importedProduct]
      : props.products,
    [importedProduct, props.products],
  );
  const productMap = useMemo(() => new Map(availableProducts.map((product) => [product.id, product])), [availableProducts]);
  const filteredProducts = availableProducts
    .filter((product) => product.displayName.toLowerCase().includes(productSearch.trim().toLowerCase()))
    .slice(0, 8);

  function startAssignment(candidate: RecoveryCandidate) {
    setActiveCandidateId(candidate.id);
    setSelectedLineId(
      candidate.suggestedLineId && props.unresolvedLines.some((line) => line.id === candidate.suggestedLineId)
        ? candidate.suggestedLineId
        : "",
    );
    setSelectedProductId(candidate.productId ?? "");
    setProductSearch("");
    clearExternalLookup();
    setImportedProduct(null);
  }

  async function searchExternalProducts() {
    const line = props.unresolvedLines.find((item) => item.id === selectedLineId);
    const query = productSearch.trim();
    if (!line || query.length < 2) return;
    const revision = ++externalRequestRevision.current;
    setExternalSearchState("loading");
    setExternalResults([]);
    try {
      const results = await props.onSearchExternal(line, query);
      if (revision !== externalRequestRevision.current) return;
      setExternalResults(results);
      setExternalSearchState(results.length ? "ready" : "empty");
    } catch {
      if (revision === externalRequestRevision.current) setExternalSearchState("failed");
    }
  }

  async function importExternalProduct(product: ExternalProductCandidate) {
    const revision = externalRequestRevision.current;
    setImportingBarcode(product.barcode);
    try {
      const imported = await props.onImportExternalProduct(product);
      if (revision !== externalRequestRevision.current) return;
      if (!imported) {
        setExternalSearchState("failed");
        return;
      }
      setImportedProduct(imported);
      setSelectedProductId(imported.id);
      clearExternalLookup();
    } catch {
      if (revision === externalRequestRevision.current) setExternalSearchState("failed");
    } finally {
      if (revision === externalRequestRevision.current) setImportingBarcode(null);
    }
  }

  async function submitAssignment(photo: RecoveryPhoto, candidate: RecoveryCandidate) {
    const line = props.unresolvedLines.find((item) => item.id === selectedLineId);
    if (!line || !selectedProductId) return;
    const succeeded = await props.onAssign({ photo, candidate, line, productId: selectedProductId });
    if (succeeded) {
      setActiveCandidateId(null);
      setSelectedLineId("");
      setSelectedProductId("");
      setProductSearch("");
      clearExternalLookup();
      setImportedProduct(null);
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>Grouped package photo</Text>
      <Text style={styles.note}>
        Add one photo containing several unresolved packages. Photo evidence is retained separately and only an explicit assignment can change a receipt line.
      </Text>
      <View style={styles.actionRow}>
        <View style={styles.flexAction}><Button label="Take photo" secondary disabled={props.disabled} onPress={props.onTakePhoto} /></View>
        <View style={styles.flexAction}><Button label="Choose photo" secondary disabled={props.disabled} onPress={props.onChoosePhoto} /></View>
      </View>
      {props.pendingUpload ? (
        <View style={styles.identityCard}>
          <Text style={styles.strong}>Upload pending</Text>
          <Image source={{ uri: props.pendingUpload.uri }} style={styles.recoveryImage} resizeMode="contain" />
          <Text style={styles.note}>{props.pendingUpload.originalName}</Text>
          <Button label="Retry same upload" disabled={props.disabled} onPress={() => void props.onRetryUpload()} />
        </View>
      ) : null}
      {props.photos.length > 0 ? <Button label="Refresh retained evidence" secondary disabled={props.disabled} onPress={() => void props.onRefresh()} /> : null}
      {props.photos.map((photo) => (
        <View style={styles.recoveryPhotoCard} key={photo.id}>
          <Image source={recoveryPhotoMediaSource(props.draftId, photo.clientPhotoId)} style={styles.recoveryImage} resizeMode="contain" />
          <Text style={styles.note}>{photo.originalName} · {Math.max(1, Math.round(photo.sizeBytes / 1024))} KB</Text>
          {photo.detection?.state === "failed" ? (
            <View style={styles.identityCard}>
              <Text style={styles.empty}>Package detection failed{photo.detection.error ? ` · ${photo.detection.error}` : "."}</Text>
              <Button label="Retry detection" disabled={props.disabled} onPress={() => void props.onRetryDetection(photo)} />
            </View>
          ) : photo.detection?.state === "in_progress" ? (
            <View style={styles.identityCard}>
              <Text style={styles.note}>Package detection is in progress. Results refresh automatically while this review is open.</Text>
              {photo.detection.retryAvailable ? (
                <Button label="Retry stalled detection" secondary disabled={props.disabled} onPress={() => void props.onRetryDetection(photo)} />
              ) : null}
            </View>
          ) : photo.detection?.state === "not_started" ? (
            <View style={styles.identityCard}>
              <Text style={styles.note}>Package detection has not started.</Text>
              <Button label="Retry detection" disabled={props.disabled} onPress={() => void props.onRetryDetection(photo)} />
            </View>
          ) : !photo.detection || photo.detection.state === "unavailable" ? (
            <Text style={styles.note}>Package detection is unavailable. The photo is retained for manual reconciliation.</Text>
          ) : photo.candidates.length === 0 ? (
            <Text style={styles.empty}>No package detections were proposed. The photo is retained for manual reconciliation. Choose another photo to retry recognition.</Text>
          ) : photo.candidates.map((candidate) => {
            const accepted = candidate.assignments.find((assignment) => assignment.state === "accepted");
            const assignedLine = accepted ? props.lines.find((line) => line.id === accepted.lineId) : undefined;
            const matchedProduct = candidate.productId ? productMap.get(candidate.productId) : undefined;
            const acceptedProduct = accepted ? productMap.get(accepted.productId) : undefined;
            const suggestedLine = candidate.suggestedLineId
              ? props.unresolvedLines.find((line) => line.id === candidate.suggestedLineId)
              : undefined;
            const assignmentOpen = activeCandidateId === candidate.id;
            return (
              <View style={styles.identityCard} key={candidate.id}>
                <Text style={styles.strong}>{candidate.label ?? candidate.brand ?? candidate.barcode ?? "Detected package"}</Text>
                {candidate.brand && candidate.label !== candidate.brand ? <Text style={styles.note}>Brand · {candidate.brand}</Text> : null}
                {candidate.packQuantity ? <Text style={styles.note}>Pack · {quantity(candidate.packQuantity.value, candidate.packQuantity.unit)}</Text> : null}
                {candidate.barcode ? <Text style={styles.note}>Barcode · {candidate.barcode}</Text> : null}
                {candidate.confidence !== undefined ? <Text style={styles.note}>Confidence · {Math.round(candidate.confidence * 100)}%</Text> : null}
                <Text style={styles.note}>Source · {candidate.provider}{candidate.providerVersion ? ` ${candidate.providerVersion}` : ""}</Text>
                {candidate.sourceRegion ? (
                  <RecoverySourceCrop draftId={props.draftId} photo={photo} candidate={candidate} />
                ) : null}
                {candidate.productId ? (
                  <Text style={styles.note}>Matched product · {matchedProduct?.displayName ?? candidate.productId}</Text>
                ) : <Text style={styles.note}>No product identity proposed</Text>}
                {suggestedLine ? (
                  <Text style={styles.note}>
                    Suggested receipt line · {suggestedLine.rawText}
                    {candidate.suggestedLineScore !== undefined ? ` · ${Math.round(candidate.suggestedLineScore * 100)}%` : ""}
                  </Text>
                ) : null}
                {accepted ? (
                  <>
                    <Text style={styles.success}>
                      Assigned · {assignedLine?.rawText ?? accepted.lineId} · {acceptedProduct?.displayName ?? accepted.productId}
                    </Text>
                    {assignedLine ? (
                      <Button
                        label="Change assignment"
                        secondary
                        disabled={props.disabled}
                        onPress={() => props.onClearAssignment(assignedLine)}
                      />
                    ) : null}
                  </>
                ) : candidate.state === "rejected" ? (
                  <Text style={styles.warningText}>Detection rejected</Text>
                ) : (
                  <>
                    <Button
                      label={assignmentOpen ? "Close assignment" : "Assign detection"}
                      secondary
                      disabled={props.disabled || props.unresolvedLines.length === 0}
                      onPress={() => {
                        if (assignmentOpen) {
                          clearExternalLookup();
                          setActiveCandidateId(null);
                        } else {
                          startAssignment(candidate);
                        }
                      }}
                    />
                    {assignmentOpen ? (
                      <View style={styles.assignmentEditor}>
                        <Text style={styles.strong}>Receipt line</Text>
                        {props.unresolvedLines.map((line) => (
                          <Pressable
                            key={line.id}
                            accessibilityRole="button"
                            accessibilityLabel={`Assign detection to receipt line ${line.rawText}`}
                            accessibilityState={{ disabled: props.disabled, selected: selectedLineId === line.id }}
                            disabled={props.disabled}
                            style={[styles.choiceButton, selectedLineId === line.id && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedLineId(line.id);
                              setSelectedProductId(candidate.productId ?? "");
                              setImportedProduct(null);
                              clearExternalLookup();
                            }}
                          >
                            <Text style={styles.smallButtonText}>
                              {line.id === candidate.suggestedLineId ? "Suggested · " : ""}{line.rawText}
                            </Text>
                          </Pressable>
                        ))}
                        <Text style={styles.strong}>Product</Text>
                        {candidate.productId ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Select detected product ${matchedProduct?.displayName ?? candidate.productId}`}
                            accessibilityState={{ disabled: props.disabled, selected: selectedProductId === candidate.productId }}
                            disabled={props.disabled}
                            style={[styles.choiceButton, selectedProductId === candidate.productId && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedProductId(candidate.productId ?? "");
                            }}
                          >
                            <Text style={styles.smallButtonText}>Detected · {matchedProduct?.displayName ?? candidate.productId}</Text>
                          </Pressable>
                        ) : null}
                        <TextInput
                          accessibilityLabel="Search products for recovery assignment"
                          value={productSearch}
                          onChangeText={(value) => {
                            setProductSearch(value);
                            clearExternalLookup();
                          }}
                          style={styles.productSearch}
                          placeholder="Search existing products"
                          editable={!props.disabled}
                        />
                        {filteredProducts.map((product) => (
                          <Pressable
                            key={product.id}
                            accessibilityRole="button"
                            accessibilityLabel={`Select product ${product.displayName}`}
                            accessibilityState={{ disabled: props.disabled, selected: selectedProductId === product.id }}
                            disabled={props.disabled}
                            style={[styles.choiceButton, selectedProductId === product.id && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedProductId(product.id);
                            }}
                          >
                            <Text style={styles.smallButtonText}>{product.displayName}</Text>
                          </Pressable>
                        ))}
                        <Button
                          label="Search Open Food Facts"
                          secondary
                          disabled={props.disabled || !selectedLineId || productSearch.trim().length < 2 || externalSearchState === "loading" || importingBarcode !== null}
                          onPress={() => void searchExternalProducts()}
                        />
                        {externalSearchState === "loading" ? <Text style={styles.note}>Searching product catalogue…</Text> : null}
                        {externalSearchState === "empty" ? <Text style={styles.note}>No catalogue products found. Try another name or use an existing product.</Text> : null}
                        {externalSearchState === "failed" ? <Text accessibilityRole="alert" style={styles.warningText}>Catalogue lookup or import failed. You can retry without losing the assignment.</Text> : null}
                        {externalResults.map((product) => (
                          <Pressable
                            key={product.barcode}
                            accessibilityRole="button"
                            accessibilityLabel={`Import product ${product.displayName} ${product.barcode}`}
                            accessibilityState={{ disabled: props.disabled || importingBarcode !== null }}
                            disabled={props.disabled || importingBarcode !== null}
                            style={styles.choiceButton}
                            onPress={() => void importExternalProduct(product)}
                          >
                            <Text style={styles.smallButtonText}>
                              {product.displayName} · {product.barcode}{product.quantityText ? ` · ${product.quantityText}` : ""}
                            </Text>
                          </Pressable>
                        ))}
                        {importingBarcode ? <Text style={styles.note}>Importing selected product…</Text> : null}
                        <Button
                          label="Assign to selected line"
                          disabled={props.disabled || !selectedLineId || !selectedProductId || importingBarcode !== null}
                          onPress={() => void submitAssignment(photo, candidate)}
                        />
                      </View>
                    ) : null}
                    <Button label="Reject detection" secondary disabled={props.disabled} onPress={() => void props.onReject(photo, candidate)} />
                  </>
                )}
              </View>
            );
          })}
        </View>
      ))}
      <Text style={styles.note}>Manual product selection, barcode scanning, and catalogue search remain available in Product matching.</Text>
    </View>
  );
}

export function ProductIdentitySection(props: {
  lines: ReceiptLineCandidate[];
  products: ProductOption[];
  matchingLineId: string | null;
  search: string;
  disabled: boolean;
  onSearch: (value: string) => void;
  onToggleMatch: (line: ReceiptLineCandidate) => void;
  onCreate: (line: ReceiptLineCandidate) => void;
  onCreateGeneric: (line: ReceiptLineCandidate) => void;
  onMatch: (line: ReceiptLineCandidate, product: ProductOption) => void;
  onReject: (line: ReceiptLineCandidate) => void;
  onBarcodeLookup: (line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e") => Promise<void>;
  onSearchExternal: (line: ReceiptLineCandidate, query: string) => Promise<ExternalProductCandidate[]>;
  onChooseExternal: (line: ReceiptLineCandidate, product: ExternalProductCandidate) => void;
  onOpenProductDetail: (productId: string) => void;
}) {
  const [barcode, setBarcode] = useState("");
  const [externalQuery, setExternalQuery] = useState("");
  const [externalResults, setExternalResults] = useState<ExternalProductCandidate[]>([]);
  const [externalResultsLineId, setExternalResultsLineId] = useState<string | null>(null);
  const [scannerLineId, setScannerLineId] = useState<string | null>(null);

  const filteredProducts = props.products
    .filter((product) => product.displayName.toLowerCase().includes(props.search.trim().toLowerCase()))
    .slice(0, 8);

  async function searchExternal(line: ReceiptLineCandidate) {
    const query = externalQuery.trim();
    if (query.length < 2) return;
    setExternalResultsLineId(line.id);
    setExternalResults(await props.onSearchExternal(line, query));
  }

  return (
    <View style={styles.identityList}>
      {props.lines.map((line) => {
        const unresolved = isUnresolvedProductId(line.productId);
        const selectedProduct = props.products.find((product) => product.id === line.productId);
        const isPicking = props.matchingLineId === line.id;
        const suggested = unresolved && line.suggestedProductId
          ? props.products.find((product) => product.id === line.suggestedProductId)
          : undefined;
        return (
          <View style={styles.identityCard} key={line.id}>
            <Text style={styles.strong}>{line.rawText}</Text>
            <Text style={styles.note}>
              {unresolved ? "New label · identity not saved" : `Matched to ${selectedProduct?.displayName ?? line.rawText}`}
            </Text>
            {suggested && !isPicking ? (
              <>
                <Text style={styles.note}>Similar label at this retailer. Check the product and pack size.</Text>
                <Button
                  label={`Match with ${suggested.displayName}`}
                  secondary
                  disabled={props.disabled}
                  onPress={() => props.onMatch(line, suggested)}
                />
              </>
            ) : null}
            <View style={styles.actionRow}>
              {unresolved ? (
                <SmallButton
                  label={`Remember ${line.rawText} as a new product after purchase confirmation`}
                  text="New"
                  disabled={props.disabled}
                  onPress={() => props.onCreate(line)}
                />
              ) : null}
              {unresolved ? (
                <SmallButton
                  label={`Save ${line.rawText} as a generic food after purchase confirmation`}
                  text="Generic"
                  disabled={props.disabled}
                  onPress={() => props.onCreateGeneric(line)}
                />
              ) : null}
              <SmallButton
                label={`${isPicking ? "Close" : "Match"} product for ${line.rawText}`}
                text={isPicking ? "Close" : "Match"}
                disabled={props.disabled}
                onPress={() => {
                  if (isPicking) {
                    setScannerLineId(null);
                    setExternalResults([]);
                    setExternalResultsLineId(null);
                  } else {
                    setExternalQuery(line.rawText);
                    setBarcode("");
                  }
                  props.onToggleMatch(line);
                }}
              />
              {!unresolved ? (
                <SmallButton
                  label={`Mark ${line.rawText} as the wrong product`}
                  text="Wrong"
                  disabled={props.disabled}
                  onPress={() => props.onReject(line)}
                />
              ) : null}
              {!unresolved ? (
                <SmallButton
                  label={`View details for ${selectedProduct?.displayName ?? line.rawText}`}
                  text="Details"
                  disabled={props.disabled || !line.productId}
                  onPress={() => line.productId && props.onOpenProductDetail(line.productId)}
                />
              ) : null}
            </View>
            {isPicking ? (
              <View style={styles.productPicker}>
                <TextInput
                  accessibilityLabel={`Search saved products for ${line.rawText}`}
                  placeholder="Search saved products"
                  value={props.search}
                  onChangeText={props.onSearch}
                  style={styles.productSearch}
                  editable={!props.disabled}
                />
                {filteredProducts.length === 0 ? <Text style={styles.note}>No saved product matches this search.</Text> : null}
                {filteredProducts.map((product) => (
                  <Button
                    key={product.id}
                    label={`Use ${product.displayName}`}
                    secondary
                    disabled={props.disabled}
                    onPress={() => props.onMatch(line, product)}
                  />
                ))}
                {unresolved ? (
                  <>
                    <Text style={styles.sectionTitle}>Exact barcode lookup</Text>
                    <TextInput
                      accessibilityLabel={`Barcode for ${line.rawText}`}
                      placeholder="EAN / UPC / GTIN"
                      value={barcode}
                      onChangeText={setBarcode}
                      keyboardType="number-pad"
                      maxLength={32}
                      style={styles.productSearch}
                      editable={!props.disabled}
                    />
                    <View style={styles.actionRow}>
                      <SmallButton
                        label={`Scan barcode for ${line.rawText}`}
                        text="Scan"
                        disabled={props.disabled}
                        onPress={() => setScannerLineId(line.id)}
                      />
                      <SmallButton
                        label={`Look up exact barcode for ${line.rawText}`}
                        text="Look up"
                        disabled={props.disabled || barcode.trim().length < 8}
                        onPress={() => props.onBarcodeLookup(line, barcode.trim())}
                      />
                    </View>
                    {scannerLineId === line.id ? (
                      <BarcodeScanner
                        active
                        onClose={() => setScannerLineId(null)}
                        onScanned={({ value, barcodeType }) => {
                          setBarcode(value);
                          return props.onBarcodeLookup(line, value, barcodeType);
                        }}
                      />
                    ) : null}

                    <Text style={styles.sectionTitle}>Search product catalogue</Text>
                    <TextInput
                      accessibilityLabel={`Search online products for ${line.rawText}`}
                      placeholder="Product name or brand"
                      value={externalQuery}
                      onChangeText={setExternalQuery}
                      style={styles.productSearch}
                      editable={!props.disabled}
                    />
                    <Button
                      label="Search Open Food Facts"
                      secondary
                      disabled={props.disabled || externalQuery.trim().length < 2}
                      onPress={() => void searchExternal(line)}
                    />
                    {externalResultsLineId === line.id ? externalResults.map((product) => (
                      <View style={styles.identityCard} key={product.barcode}>
                        <Text style={styles.strong}>{product.displayName}</Text>
                        <Text style={styles.note}>
                          {[product.brand, product.quantityText, product.barcode].filter(Boolean).join(" · ")}
                        </Text>
                        <Button
                          label="Verify exact barcode and use product"
                          disabled={props.disabled}
                          onPress={() => props.onChooseExternal(line, product)}
                        />
                      </View>
                    )) : null}
                    {externalResultsLineId === line.id && externalResults.length === 0 ? (
                      <Text style={styles.note}>No exact catalogue candidates found.</Text>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function EditableReviewLine(props: {
  needsRole: boolean;
  onEditing?: (key: string, active: boolean) => void;
  allowSingle: boolean;
  reviewRevision?: number;
  onSaveQuantity?: (line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number) => Promise<boolean>;
  line: ReceiptLineCandidate;
  onSave: (line: ReceiptLineCandidate, paidMinor: number, textEntryCharacters: number, reviewedRole?: ReviewedReceiptRole) => Promise<void>;
  disabled?: boolean;
}) {
  const [value, setValue] = useState((props.line.paidAmount.minor / 100).toFixed(2).replace(".", ","));
  const paidMinor = parseEuroMinorInput(value, true);
  const characters = paidMinor === props.line.paidAmount.minor ? 0 : value.trim().length;
  const { needsRole, onEditing } = props;
  const dirty = paidMinor !== props.line.paidAmount.minor;
  useEffect(() => {
    if (!dirty || !onEditing) return;
    const key = "price-" + props.line.id;
    onEditing(key, true);
    return () => onEditing(key, false);
  }, [dirty, onEditing, props.line.id]);
  return (
    <>
      <View style={[styles.reviewLine, styles.reviewLineWarning]}>
        <View style={styles.itemText}>
          <Text style={styles.strong}>{props.line.rawText}</Text>
          <Text style={styles.warningText}>{needsRole
            ? "Possible deposit. Check the receipt before choosing. A deposit adds no stock. A stock item still needs a product and quantity."
            : "This line conflicts with receipt evidence or has low extraction confidence. Check it against the image."}</Text>
          <View style={styles.amountEditRow}>
            <TextInput
              accessibilityLabel={`Amount for ${props.line.rawText}`}
              value={value}
              onChangeText={setValue}
              inputMode="decimal"
              maxLength={64}
              style={styles.amountInput}
              editable={!props.disabled}
            />
            <Text>€</Text>
            {needsRole ? (
              <>
                <Button label="Save as deposit" disabled={props.disabled || paidMinor === undefined}
                  onPress={() => paidMinor !== undefined && props.onSave(props.line, paidMinor, characters, "deposit")} />
                <Button label="Save as stock item" secondary disabled={props.disabled || paidMinor === undefined}
                  onPress={() => paidMinor !== undefined && props.onSave(props.line, paidMinor, characters, "stock")} />
              </>
            ) : (
              <Button label={`Save ${props.line.rawText} amount`} disabled={props.disabled || paidMinor === undefined}
                onPress={() => paidMinor !== undefined && props.onSave(props.line, paidMinor, characters)} />
            )}
          </View>
        </View>
      </View>
      <ReceiptQuantityEditor line={props.line} reviewRevision={props.reviewRevision} onSave={props.onSaveQuantity}
        disabled={props.disabled} onEditing={onEditing} allowSingle={props.allowSingle && paidMinor === props.line.paidAmount.minor} />
    </>
  );
}
