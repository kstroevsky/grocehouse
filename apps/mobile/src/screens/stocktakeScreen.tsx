import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { Image, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { AddStocktakeFoundItemRequest, LinkStocktakeFoundItemRequest, RelocateStocktakeFoundItemRequest, RenameStocktakeFoundItemRequest, StocktakePhotoAnalysis, UpdateStocktakeFoundItemRequest } from "@groceries/contracts";
import type { StocktakeItem, StocktakeObservationViewType, StocktakeSession } from "@groceries/domain";
import type { ProductOption } from "../api/types";
import { stocktakeObservationMediaSource } from "../api/stocktake";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { BarcodeScanner } from "../ui/barcodeScanner";
import { formatProductValue, quantity } from "../ui/displayFormatting";
import { stocktakeScreenModel } from "../stocktake/stocktakeScreenModel";

const observationViewTypes: StocktakeObservationViewType[] = [
  "overview",
  "perspective",
  "package",
  "barcode",
  "label",
];

function wordLabel(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function observationViewLabel(viewType: StocktakeObservationViewType): string {
  return wordLabel(viewType);
}

function photoQuantityLabel(proposal: StocktakePhotoAnalysis["proposals"][number]): string {
  if (proposal.quantity.status === "unknown") return "Unknown";
  return `${quantity(proposal.quantity.value, proposal.quantity.unit)} · ${proposal.quantity.status}`;
}

function filterCatalogProducts(products: readonly ProductOption[], search: string): ProductOption[] {
  const term = search.trim().toLocaleLowerCase();
  return products.filter((product) => (
    !term || product.displayName.toLocaleLowerCase().includes(term)
    || (product.barcode ?? "").includes(term)
  ));
}

export function StocktakeScreen(props: {
  stocktake: StocktakeSession;
  analysis: StocktakePhotoAnalysis | null;
  openableLotIds: readonly string[];
  input: string;
  busy: boolean;
  message: string | null;
  error: string | null;
  onInputChange: (value: string) => void;
  onReviewItem: (item: StocktakeItem, action: "count" | "skip", countedRemaining?: number) => void;
  onMarkOpened: (item: StocktakeItem) => void;
  onOpenProductDetail: (productId: string) => void;
  onAnalyzePhotos: () => void;
  onResolveBarcode: (
    requestId: string,
    proposalId: string,
    barcode: string,
    barcodeType?: "upc_e",
  ) => void | Promise<void>;
  onAddFoundItem?: (item: AddStocktakeFoundItemRequest) => Promise<boolean>;
  onRemoveFoundItem?: (clientItemId: string) => Promise<boolean>;
  onUpdateFoundItem?: (clientItemId: string, request: UpdateStocktakeFoundItemRequest) => Promise<boolean>;
  onRenameFoundItem?: (clientItemId: string, request: RenameStocktakeFoundItemRequest) => Promise<boolean>;
  onRelocateFoundItem?: (clientItemId: string, request: RelocateStocktakeFoundItemRequest) => Promise<boolean>;
  onLinkFoundItem?: (clientItemId: string, request: LinkStocktakeFoundItemRequest) => Promise<boolean>;
  products?: readonly ProductOption[];
  nextFoundItemId?: () => string;
  onChooseObservation: (viewType: StocktakeObservationViewType, reanalyze?: boolean) => void;
  onTakeObservation: (viewType: StocktakeObservationViewType, reanalyze?: boolean) => void;
  onApply: () => void;
  onCancel: () => void;
  onBack: () => void;
}) {
  const scrollViewRef = useRef<ScrollView | null>(null);
  const currentItemCardLayoutY = useRef<number | null>(null);
  const itemScrollPending = useRef(false);
  const [observationViewType, setObservationViewType] = useState<StocktakeObservationViewType>("overview");
  const [scannerFollowUpId, setScannerFollowUpId] = useState<string | null>(null);
  const [revision, setRevision] = useState<{ stocktakeId: string; itemId: string } | null>(null);
  const [revisionInput, setRevisionInput] = useState("");
  const [selectedUnseen, setSelectedUnseen] = useState<{ stocktakeId: string; itemId: string } | null>(null);
  const [showUnseenPicker, setShowUnseenPicker] = useState(false);
  const [unseenSearch, setUnseenSearch] = useState("");
  const [previewObservationId, setPreviewObservationId] = useState<string | null>(null);
  const [manualLotMatches, setManualLotMatches] = useState<Record<string, string>>({});
  const [matchPicker, setMatchPicker] = useState<{ stocktakeId: string; proposalId: string } | null>(null);
  const [matchSearch, setMatchSearch] = useState("");
  const [foundDraft, setFoundDraft] = useState<{
    stocktakeId: string;
    clientItemId: string;
    sourceProposalId: string;
    overlapGroupId?: string;
    displayName: string;
    quantityInput: string;
    unit: "piece" | "g" | "ml";
    locationInput: string;
    evidenceObservationIds: string[];
    productId: string | null;
    catalogSearch: string;
    showCatalogPicker: boolean;
  } | null>(null);
  const [foundQuantityRevision, setFoundQuantityRevision] = useState<{
    stocktakeId: string;
    clientItemId: string;
    quantityInput: string;
  } | null>(null);
  const [foundNameRevision, setFoundNameRevision] = useState<{
    stocktakeId: string;
    clientItemId: string;
    nameInput: string;
  } | null>(null);
  const [foundLocationRevision, setFoundLocationRevision] = useState<{
    stocktakeId: string;
    clientItemId: string;
    locationInput: string;
  } | null>(null);
  const [foundProductRevision, setFoundProductRevision] = useState<{
    stocktakeId: string;
    clientItemId: string;
    productId: string | null;
    search: string;
  } | null>(null);
  useEffect(() => {
    setManualLotMatches({});
    setMatchPicker(null);
    setMatchSearch("");
    setFoundDraft(null);
    setFoundQuantityRevision(null);
    setFoundNameRevision(null);
    setFoundLocationRevision(null);
    setFoundProductRevision(null);
  }, [props.stocktake.id, props.analysis]);
  const revisedFoundQuantity = foundQuantityRevision
    ? Number(foundQuantityRevision.quantityInput.replace(",", "."))
    : Number.NaN;
  const validRevisedFoundQuantity = Number.isFinite(revisedFoundQuantity)
    && revisedFoundQuantity > 0 && revisedFoundQuantity <= 1_000_000_000;
  const matchingCatalogProducts = filterCatalogProducts(props.products ?? [], foundProductRevision?.search ?? "");
  const matchingFoundCatalogProducts = filterCatalogProducts(props.products ?? [], foundDraft?.catalogSearch ?? "");
  const revisionItem = revision?.stocktakeId === props.stocktake.id
    ? props.stocktake.items.find((item) => item.id === revision.itemId && item.state !== "unseen")
    : undefined;
  const model = stocktakeScreenModel(props.stocktake, revisionItem ? revisionInput : props.input);
  const unseenItems = props.stocktake.items.filter((item) => item.state === "unseen");
  const selectedUnseenItem = selectedUnseen?.stocktakeId === props.stocktake.id
    ? unseenItems.find((item) => item.id === selectedUnseen.itemId)
    : undefined;
  const currentItem = revisionItem ?? selectedUnseenItem ?? model.currentItem;
  const searchTerm = unseenSearch.trim().toLocaleLowerCase();
  const matchingUnseenItems = unseenItems.filter((item) => item.id !== currentItem?.id && (
    searchTerm === ""
    || item.displayName.toLocaleLowerCase().includes(searchTerm)
    || (item.location ?? "Unassigned").toLocaleLowerCase().includes(searchTerm)
  ));
  const observations = props.stocktake.observations ?? [];
  const previewObservationIndex = observations.findIndex((observation) => observation.id === previewObservationId);
  const previewObservation = observations[previewObservationIndex];
  const changeCurrentInput = revisionItem ? setRevisionInput : props.onInputChange;
  const scrollToCurrentItem = useCallback((layoutY: number) => {
    if (!itemScrollPending.current) return;
    itemScrollPending.current = false;
    scrollViewRef.current?.scrollTo({
      y: Math.max(0, layoutY - 72),
      animated: true,
    });
  }, []);
  useEffect(() => {
    if (!itemScrollPending.current) return;
    const layoutY = currentItemCardLayoutY.current;
    if (layoutY !== null) scrollToCurrentItem(layoutY);
  }, [revision, selectedUnseen, scrollToCurrentItem]);
  const choosePhotoCount = (value: number) => {
    changeCurrentInput(String(value));
    itemScrollPending.current = true;
    const layoutY = currentItemCardLayoutY.current;
    if (layoutY !== null) scrollToCurrentItem(layoutY);
  };
  const beginRevision = (item: StocktakeItem) => {
    itemScrollPending.current = true;
    currentItemCardLayoutY.current = null;
    setRevisionInput(item.state === "counted" ? String(item.countedRemaining ?? "") : "");
    setRevision({ stocktakeId: props.stocktake.id, itemId: item.id });
  };
  const focusMatchedItem = (item: StocktakeItem, photoCount?: number) => {
    if (item.state !== "unseen") {
      beginRevision(item);
      if (photoCount !== undefined) setRevisionInput(String(photoCount));
      return;
    }
    itemScrollPending.current = true;
    currentItemCardLayoutY.current = null;
    setRevision(null);
    setSelectedUnseen({ stocktakeId: props.stocktake.id, itemId: item.id });
    setShowUnseenPicker(false);
    props.onInputChange(photoCount === undefined ? "" : String(photoCount));
  };
  const finishReview = (item: StocktakeItem, action: "count" | "skip", countedRemaining?: number) => {
    const revisionCount = revisionItem && action === "count" && countedRemaining === undefined
      ? model.parsedCount
      : countedRemaining;
    itemScrollPending.current = false;
    setRevision(null);
    if (revisionCount === undefined) {
      props.onReviewItem(item, action);
    } else {
      props.onReviewItem(item, action, revisionCount);
    }
  };
  const cancelRevision = () => {
    itemScrollPending.current = false;
    setRevision(null);
    setRevisionInput("");
  };
  const manualMatchKey = (proposalId: string) => `${props.stocktake.id}:${proposalId}`;
  const resolveMatchedItem = (proposal: StocktakePhotoAnalysis["proposals"][number]) => {
    const manualItemId = manualLotMatches[manualMatchKey(proposal.proposalId)];
    return props.stocktake.items.find((item) => item.id === manualItemId)
      ?? props.stocktake.items.find((item) => item.id === proposal.stocktakeItemId);
  };
  const compatibleQuantityProposals = currentItem
    ? (props.analysis?.proposals ?? []).filter((proposal) => (
        resolveMatchedItem(proposal)?.id === currentItem.id
        && proposal.quantity.status !== "unknown"
        && proposal.quantity.unit === currentItem.unit
      ))
    : [];
  const compatibleQuantityProposalIds = compatibleQuantityProposals.map((proposal) => proposal.proposalId);
  const usableQuantityProposalId = compatibleQuantityProposalIds.length === 1
    ? compatibleQuantityProposalIds[0]
    : undefined;
  const sameQuantity = (() => {
    const first = compatibleQuantityProposals[0]?.quantity;
    if (compatibleQuantityProposals.length < 2 || !first || first.status === "unknown") return undefined;
    return compatibleQuantityProposals.every((proposal) => (
      proposal.quantity.status !== "unknown" && proposal.quantity.value === first.value
    )) ? first : undefined;
  })();
  const retainedObservationIds = new Set(observations.map((observation) => observation.id));
  const quantityOptions = [...compatibleQuantityProposals.reduce((options, proposal) => {
    if (proposal.quantity.status === "unknown") return options;
    const value = proposal.quantity.value;
    const option = options.get(value) ?? {
      value, proposalCount: 0, observedCount: 0, evidenceObservationIds: new Set<string>(),
    };
    option.proposalCount += 1;
    if (proposal.quantity.status === "observed") option.observedCount += 1;
    for (const id of proposal.evidenceObservationIds) {
      if (retainedObservationIds.has(id)) option.evidenceObservationIds.add(id);
    }
    options.set(value, option);
    return options;
  }, new Map<number, {
    value: number;
    proposalCount: number;
    observedCount: number;
    evidenceObservationIds: Set<string>;
  }>()).values()].sort((first, second) => first.value - second.value);
  const proposalEvidenceSets = compatibleQuantityProposals.map((proposal) => new Set(
    proposal.evidenceObservationIds.filter((id) => retainedObservationIds.has(id)),
  ));
  const hasIndependentPhotoEvidence = proposalEvidenceSets.some((first, index) => (
    first.size > 0 && proposalEvidenceSets.some((second, otherIndex) => (
      otherIndex > index && second.size > 0 && [...first].every((id) => !second.has(id))
    ))
  ));
  const agreeingQuantity = hasIndependentPhotoEvidence ? sameQuantity : undefined;
  const agreementPhotoCount = new Set(proposalEvidenceSets.flatMap((evidence) => [...evidence])).size;
  const observedQuantityCount = compatibleQuantityProposals.filter(
    (proposal) => proposal.quantity.status === "observed",
  ).length;
  const openedProposalId = currentItem && props.openableLotIds.includes(currentItem.lotId)
    ? props.analysis?.proposals.find((proposal) => (
      resolveMatchedItem(proposal)?.id === currentItem.id && proposal.packageState === "opened"
    ))?.proposalId
    : undefined;

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView
        ref={scrollViewRef}
        testID="stocktake-scroll"
        contentContainerStyle={styles.content}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.headerRow}>
          <View>
            <Text accessibilityRole="header" style={styles.title}>Stocktake</Text>
            <Text style={styles.subtitle}>{model.reviewedCount} of {props.stocktake.items.length} reviewed</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to Kitchen"
            style={styles.linkButton}
            onPress={props.onBack}
          >
            <Text style={styles.link}>Kitchen</Text>
          </Pressable>
        </View>

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? (
          <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>
            {props.error}
          </Text>
        ) : null}

        <Text
          style={styles.strong}
          accessibilityLabel={`Stocktake scope: ${props.stocktake.locationScope ?? "Whole pantry"}`}
        >
          Scope · {props.stocktake.locationScope ?? "Whole pantry"}
        </Text>

        <Text style={styles.sectionTitle}>Photos</Text>
        <View style={styles.card}>
          <Text style={styles.strong}>{observations.length} photo{observations.length === 1 ? "" : "s"} retained</Text>
          <Text style={styles.note}>Purpose · {observationViewLabel(observationViewType)}</Text>
          <View style={styles.stocktakePhotoPurposes}>
            {observationViewTypes.map((viewType) => (
              <Pressable
                key={viewType}
                accessibilityRole="button"
                accessibilityLabel={observationViewLabel(viewType)}
                accessibilityState={{ selected: observationViewType === viewType, disabled: props.busy }}
                disabled={props.busy}
                onPress={() => setObservationViewType(viewType)}
                style={[
                  styles.stocktakePhotoPurpose,
                  observationViewType === viewType && styles.stocktakePhotoPurposeSelected,
                  props.busy && styles.buttonDisabled,
                ]}
              >
                <Text style={[
                  styles.stocktakePhotoPurposeText,
                  observationViewType === viewType && styles.stocktakePhotoPurposeTextSelected,
                ]}>{observationViewLabel(viewType)}</Text>
              </Pressable>
            ))}
          </View>
          <Button
            label="Take stocktake photo"
            disabled={props.busy}
            onPress={() => props.onTakeObservation(observationViewType)}
          />
          <Button
            label="Choose stocktake photo"
            secondary
            disabled={props.busy}
            onPress={() => props.onChooseObservation(observationViewType)}
          />
          <Button
            label="Analyze photos"
            secondary
            disabled={props.busy || observations.length === 0}
            onPress={props.onAnalyzePhotos}
          />
          {observations.length === 0 ? (
            <Text style={styles.note}>
              Add a stocktake photo before using Analyze photos. You can review counts manually without photos.
            </Text>
          ) : null}
          {observations.map((observation, index) => (
            <View style={styles.stocktakeObservationCard} key={observation.id}>
              <Text style={styles.strong}>
                Photo {index + 1} · {observationViewLabel(observation.viewType)}
              </Text>
              <Image
                accessibilityLabel={`Stocktake photo ${index + 1}, ${observationViewLabel(observation.viewType)} view`}
                source={stocktakeObservationMediaSource(props.stocktake.id, observation.id)}
                style={styles.stocktakeObservationImage}
                resizeMode="contain"
              />
              <Button
                label={`View photo ${index + 1} full size`}
                secondary
                onPress={() => setPreviewObservationId(observation.id)}
              />
            </View>
          ))}
        </View>

        {props.analysis ? (
          <>
            <Text style={styles.sectionTitle}>Photo analysis</Text>
            {props.analysis.proposals.length === 0 ? <Text style={styles.empty}>No item proposals.</Text> : null}
            {currentItem && agreeingQuantity ? (
              <View style={styles.noticeCard}>
                <Text style={styles.strong}>Photo quantities agree for {currentItem.displayName}</Text>
                <Text style={styles.note}>
                  {compatibleQuantityProposals.length} proposals report {quantity(agreeingQuantity.value, currentItem.unit)}
                  {` · ${observedQuantityCount} observed, ${compatibleQuantityProposals.length - observedQuantityCount} estimated · ${agreementPhotoCount} source photo${agreementPhotoCount === 1 ? "" : "s"}.`}
                  {" Review the evidence before saving a count."}
                </Text>
                <Button
                  label={`Use agreeing ${quantity(agreeingQuantity.value, currentItem.unit)} photo count`}
                  secondary
                  disabled={props.busy}
                  onPress={() => choosePhotoCount(agreeingQuantity.value)}
                />
              </View>
            ) : currentItem && compatibleQuantityProposalIds.length > 1 ? (
              <View style={styles.noticeCard}>
                <Text style={styles.note}>
                  {sameQuantity
                    ? `Photo proposals for ${currentItem.displayName} report the same quantity, but do not have independent retained photo evidence. Review them or capture another view before using a photo count.`
                    : `Multiple photo quantities disagree for ${currentItem.displayName}. Review them or capture another view before using a photo count.`}
                </Text>
                <Text style={styles.note}>Capture another angle to reanalyze the evidence. Your inventory remains unchanged until you save and apply a count.</Text>
                <Button
                  label="Take another perspective photo"
                  secondary
                  disabled={props.busy}
                  onPress={() => props.onTakeObservation("perspective", true)}
                />
                <Button
                  label="Choose another perspective photo"
                  secondary
                  disabled={props.busy}
                  onPress={() => props.onChooseObservation("perspective", true)}
                />
              </View>
            ) : null}
            {currentItem && quantityOptions.length > 1 ? (
              <View style={styles.noticeCard}>
                <Text style={styles.strong}>Compare {quantityOptions.length} photo count options for {currentItem.displayName}</Text>
                <Text style={styles.note}>
                  The photo proposals disagree. Compare the source photos before choosing a quantity.
                  A choice fills the count field. Stock changes only after Save count and Apply corrections.
                </Text>
                {quantityOptions.map((option) => (
                  <View key={option.value} style={{ gap: 8 }}>
                    <Text style={styles.strong}>{quantity(option.value, currentItem.unit)}</Text>
                    <Text style={styles.note}>
                      {`${option.proposalCount} proposal${option.proposalCount === 1 ? "" : "s"} · ${option.observedCount} observed, ${option.proposalCount - option.observedCount} estimated · ${option.evidenceObservationIds.size} retained source photo${option.evidenceObservationIds.size === 1 ? "" : "s"}`}
                    </Text>
                    {option.evidenceObservationIds.size === 0 ? (
                      <Text style={styles.note}>Photo evidence unavailable. Check the original proposal before using this quantity.</Text>
                    ) : observations.filter((observation) => option.evidenceObservationIds.has(observation.id)).map((observation) => (
                      <Button
                        key={observation.id}
                        label={`View photo ${observations.indexOf(observation) + 1} for ${quantity(option.value, currentItem.unit)} option`}
                        secondary
                        onPress={() => setPreviewObservationId(observation.id)}
                      />
                    ))}
                    <Button
                      label={`Review ${quantity(option.value, currentItem.unit)} photo option`}
                      secondary
                      disabled={props.busy}
                      onPress={() => choosePhotoCount(option.value)}
                    />
                  </View>
                ))}
              </View>
            ) : null}
            {props.analysis.proposals.map((proposal) => {
              const matchedItem = resolveMatchedItem(proposal);
              const foundItem = props.stocktake.foundItems?.find((item) => item.sourceProposalId === proposal.proposalId);
              const overlapProposals = proposal.overlapGroupId
                ? props.analysis!.proposals.filter((candidate) => candidate.overlapGroupId === proposal.overlapGroupId)
                : [];
              const reviewedOverlap = proposal.overlapGroupId
                ? props.stocktake.foundItems?.find((item) => item.overlapGroupId === proposal.overlapGroupId)
                : undefined;
              const activeFoundDraft = foundDraft?.stocktakeId === props.stocktake.id
                && foundDraft.sourceProposalId === proposal.proposalId ? foundDraft : null;
              const manualMatch = Boolean(matchedItem && manualLotMatches[manualMatchKey(proposal.proposalId)] === matchedItem.id);
              const pickerOpen = matchPicker?.stocktakeId === props.stocktake.id
                && matchPicker.proposalId === proposal.proposalId;
              const matchingLots = pickerOpen ? props.stocktake.items.filter((item) => (
                `${item.displayName} ${item.location ?? "Unassigned"}`.toLocaleLowerCase()
                  .includes(matchSearch.trim().toLocaleLowerCase())
              )) : [];
              const countProposal = proposal.proposalId === usableQuantityProposalId
                && matchedItem?.id === currentItem?.id
                && proposal.quantity.status !== "unknown"
                && proposal.quantity.unit === currentItem.unit
                ? proposal.quantity
                : null;
              const alternativeCount = !agreeingQuantity && compatibleQuantityProposalIds.length > 1
                && compatibleQuantityProposalIds.includes(proposal.proposalId)
                && proposal.quantity.status !== "unknown"
                ? proposal.quantity
                : null;
              const otherLotCount = matchedItem && currentItem?.id !== matchedItem.id
                && proposal.quantity.status !== "unknown"
                && proposal.quantity.unit === matchedItem.unit
                ? proposal.quantity : null;
              const photoEvidence = proposal.evidenceObservationIds.flatMap((id) => {
                const index = observations.findIndex((observation) => observation.id === id);
                return index < 0 ? [] : [`${index + 1} ${observationViewLabel(observations[index]!.viewType)}`];
              });
              return (
                <View style={styles.card} key={proposal.proposalId}>
                  <Text style={styles.strong}>{proposal.displayName}</Text>
                  <Text style={styles.note}>
                    {matchedItem
                      ? `${manualMatch ? "Manually matched lot" : "Matched lot"} · ${matchedItem.displayName}`
                      : "No stocktake lot match"}
                  </Text>
                  {foundItem ? (
                    <Text style={styles.note}>Added to stocktake review · {quantity(foundItem.countedQuantity, foundItem.unit)}. Pantry updates on Apply.</Text>
                  ) : null}
                  {overlapProposals.length > 1 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.note}>These {overlapProposals.length} photo proposals refer to one overlapping physical group. Review one actual quantity for the group, without adding the sightings together.</Text>
                      {overlapProposals.map((candidate) => (
                        <Text key={candidate.proposalId} style={styles.note}>
                          {candidate.displayName} · {photoQuantityLabel(candidate)} · {candidate.evidenceObservationIds.length} photo view(s)
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  {reviewedOverlap && !foundItem ? (
                    <Text style={styles.note}>This overlapping group is already reviewed as {reviewedOverlap.displayName} · {quantity(reviewedOverlap.countedQuantity, reviewedOverlap.unit)}. Remove that saved item to review another quantity.</Text>
                  ) : null}
                  {!matchedItem && !foundItem && !reviewedOverlap && props.onAddFoundItem && props.nextFoundItemId ? (
                    <Button
                      label={`Review ${proposal.displayName} as a new stock item`}
                      secondary
                      disabled={props.busy}
                      onPress={() => setFoundDraft({
                        stocktakeId: props.stocktake.id,
                        clientItemId: props.nextFoundItemId!(),
                        sourceProposalId: proposal.proposalId,
                        ...(proposal.overlapGroupId ? { overlapGroupId: proposal.overlapGroupId } : {}),
                        displayName: proposal.displayName,
                        quantityInput: proposal.quantity.status === "observed" ? String(proposal.quantity.value) : "",
                        unit: proposal.quantity.status === "unknown" ? "piece" : proposal.quantity.unit,
                        locationInput: props.stocktake.locationScope ?? "",
                        productId: null,
                        catalogSearch: "",
                        showCatalogPicker: false,
                        evidenceObservationIds: overlapProposals.length > 1
                          ? [...new Set(overlapProposals.flatMap((candidate) => candidate.evidenceObservationIds))].slice(0, 20)
                          : proposal.evidenceObservationIds,
                      })}
                    />
                  ) : null}
                  {activeFoundDraft && props.onAddFoundItem ? (
                    <View style={{ gap: 8 }}>
                      <Text style={styles.note}>Review the product name and actual remaining amount. Compare other photo views to avoid counting the same product twice. A new stock lot is created only when you apply this stocktake. Match an existing lot instead if this item is already tracked.</Text>
                      <TextInput
                        accessibilityLabel={`New stock item name for ${proposal.displayName}`}
                        value={activeFoundDraft.displayName}
                        onChangeText={(displayName) => setFoundDraft((current) => current && { ...current, displayName })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <TextInput
                        accessibilityLabel={`New stock item quantity for ${proposal.displayName}`}
                        keyboardType="decimal-pad"
                        placeholder="Actual quantity"
                        value={activeFoundDraft.quantityInput}
                        onChangeText={(quantityInput) => setFoundDraft((current) => current && { ...current, quantityInput })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <View style={{ gap: 6 }}>
                        {(["piece", "g", "ml"] as const).map((unit) => (
                          <Button
                            key={unit}
                            label={`Unit ${unit}${activeFoundDraft.unit === unit ? " selected" : ""}`}
                            secondary
                            disabled={props.busy}
                            onPress={() => setFoundDraft((current) => current && { ...current, unit })}
                          />
                        ))}
                      </View>
                      <TextInput
                        accessibilityLabel={`New stock item location for ${proposal.displayName}`}
                        placeholder="Storage location (optional)"
                        value={activeFoundDraft.locationInput}
                        onChangeText={(locationInput) => setFoundDraft((current) => current && { ...current, locationInput })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      {(props.products?.length ?? 0) > 0 ? (
                        <View style={{ gap: 6 }}>
                          <Text style={styles.note}>
                            Catalog product · {activeFoundDraft.productId
                              ? (props.products?.find((product) => product.id === activeFoundDraft.productId)?.displayName
                                ?? activeFoundDraft.productId)
                              : "Unlinked"}. An existing catalog product is optional. Pantry updates on Apply.
                          </Text>
                          <Button
                            label={`Choose catalog product for ${proposal.displayName}`}
                            secondary
                            disabled={props.busy}
                            onPress={() => setFoundDraft((current) => current && {
                              ...current, showCatalogPicker: !current.showCatalogPicker, catalogSearch: "",
                            })}
                          />
                          {activeFoundDraft.showCatalogPicker ? (
                            <View style={{ gap: 6 }}>
                              <TextInput
                                accessibilityLabel={`Search catalog for new stock ${proposal.displayName}`}
                                placeholder="Search catalog name or barcode"
                                value={activeFoundDraft.catalogSearch}
                                onChangeText={(catalogSearch) => setFoundDraft((current) => current && { ...current, catalogSearch })}
                                style={styles.productSearch}
                                editable={!props.busy}
                              />
                              <Text style={styles.note}>Showing {Math.min(10, matchingFoundCatalogProducts.length)} of {matchingFoundCatalogProducts.length} catalog products</Text>
                              {matchingFoundCatalogProducts.slice(0, 10).map((product) => (
                                <Pressable
                                  key={product.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Select ${product.displayName} for new stock ${proposal.displayName}`}
                                  accessibilityState={{ disabled: props.busy, selected: activeFoundDraft.productId === product.id }}
                                  disabled={props.busy}
                                  style={styles.choiceButton}
                                  onPress={() => setFoundDraft((current) => current && {
                                    ...current, productId: product.id, showCatalogPicker: false,
                                  })}
                                >
                                  <Text style={styles.strong}>{product.displayName}</Text>
                                  <Text style={styles.note}>{product.kind}{product.barcode ? ` · ${product.barcode}` : ""}</Text>
                                </Pressable>
                              ))}
                            </View>
                          ) : null}
                          {activeFoundDraft.productId ? (
                            <Button
                              label={`Clear catalog selection for ${proposal.displayName}`}
                              secondary
                              disabled={props.busy}
                              onPress={() => setFoundDraft((current) => current && { ...current, productId: null })}
                            />
                          ) : null}
                        </View>
                      ) : null}
                      <Button
                        label={`Add ${proposal.displayName} to stocktake review`}
                        disabled={props.busy || activeFoundDraft.displayName.trim().length === 0
                          || activeFoundDraft.displayName.trim().length > 200
                          || !Number.isFinite(Number(activeFoundDraft.quantityInput.replace(",", ".")))
                          || Number(activeFoundDraft.quantityInput.replace(",", ".")) <= 0}
                        onPress={() => {
                          const draft = activeFoundDraft;
                          void props.onAddFoundItem!({
                            clientItemId: draft.clientItemId,
                            sourceProposalId: draft.sourceProposalId,
                            ...(draft.overlapGroupId ? { overlapGroupId: draft.overlapGroupId } : {}),
                            displayName: draft.displayName.trim(),
                            ...(draft.productId ? { productId: draft.productId } : {}),
                            countedQuantity: Number(draft.quantityInput.replace(",", ".")),
                            unit: draft.unit,
                            ...(draft.locationInput.trim() ? { location: draft.locationInput.trim() } : {}),
                            evidenceObservationIds: draft.evidenceObservationIds,
                          }).then((success) => { if (success) setFoundDraft(null); });
                        }}
                      />
                      <Button label="Cancel new stock item" secondary disabled={props.busy} onPress={() => setFoundDraft(null)} />
                    </View>
                  ) : null}
                  {!foundItem ? <Button
                    label={matchedItem
                      ? `Change matched lot for ${proposal.displayName}`
                      : `Match ${proposal.displayName} to an existing lot`}
                    secondary
                    disabled={props.busy}
                    onPress={() => {
                      setMatchPicker(pickerOpen ? null : { stocktakeId: props.stocktake.id, proposalId: proposal.proposalId });
                      setMatchSearch("");
                    }}
                  /> : <Text style={styles.note}>Remove the found-item draft before matching this proposal to an existing lot.</Text>}
                  {manualMatch ? (
                    <Button
                      label={`Clear manual match for ${proposal.displayName}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => setManualLotMatches((current) => {
                        const next = { ...current };
                        delete next[manualMatchKey(proposal.proposalId)];
                        return next;
                      })}
                    />
                  ) : null}
                  {pickerOpen ? (
                    <View style={{ gap: 8 }}>
                      <Text style={styles.note}>
                        Select the correct existing lot. This temporary photo-review match resets after new analysis. Saving a count remains a separate action.
                      </Text>
                      <TextInput
                        accessibilityLabel={`Search lots to match ${proposal.displayName}`}
                        placeholder="Search product or location"
                        value={matchSearch}
                        onChangeText={setMatchSearch}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <Text style={styles.note}>
                        Showing {Math.min(10, matchingLots.length)} of {matchingLots.length} matching lots
                      </Text>
                      {matchingLots.slice(0, 10).map((item) => (
                        <Pressable
                          key={item.id}
                          accessibilityRole="button"
                          accessibilityLabel={`Match ${proposal.displayName} to ${item.displayName}, lot ${item.lotId}`}
                          disabled={props.busy}
                          style={styles.choiceButton}
                          onPress={() => {
                            setManualLotMatches((current) => ({ ...current, [manualMatchKey(proposal.proposalId)]: item.id }));
                            setMatchPicker(null);
                            setMatchSearch("");
                            setFoundDraft(null);
                            focusMatchedItem(item);
                          }}
                        >
                          <Text style={styles.strong}>{item.displayName} · {quantity(item.expectedRemaining, item.unit)}</Text>
                          <Text style={styles.note}>{item.location ?? "Unassigned"} · {item.state} · lot {item.lotId.slice(-6)}</Text>
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                  {matchedItem && currentItem?.id !== matchedItem.id ? (
                    <>
                      <Button
                        label={`Review matched lot · ${matchedItem.displayName}`}
                        secondary
                        disabled={props.busy}
                        onPress={() => focusMatchedItem(matchedItem)}
                      />
                      {otherLotCount ? (
                        <Button
                          label={`Review ${quantity(otherLotCount.value, otherLotCount.unit)} ${otherLotCount.status} count for ${matchedItem.displayName}`}
                          secondary
                          disabled={props.busy}
                          onPress={() => focusMatchedItem(matchedItem, otherLotCount.value)}
                        />
                      ) : null}
                      <Text style={styles.note}>Opening another lot clears an unsaved count. Previously reviewed lots open for revision.</Text>
                    </>
                  ) : null}
                  <Text style={styles.note}>Package · {wordLabel(proposal.packageState)}</Text>
                  <Text style={styles.note}>Quantity · {photoQuantityLabel(proposal)}</Text>
                  <Text style={styles.note}>
                    Evidence · {photoEvidence.length > 0 ? photoEvidence.join(", ") : "Photo details unavailable"}
                  </Text>
                  {proposal.evidenceObservationIds.flatMap((id) => {
                    const index = observations.findIndex((observation) => observation.id === id);
                    if (index < 0) return [];
                    return [
                      <Button
                        key={id}
                        label={`View photo ${index + 1} evidence for ${proposal.displayName}`}
                        secondary
                        onPress={() => setPreviewObservationId(id)}
                      />,
                    ];
                  })}
                  <Text style={styles.note}>Confidence · {Math.round(proposal.confidence * 100)}%</Text>
                  {proposal.barcode ? <Text style={styles.note}>Barcode · {proposal.barcode}</Text> : null}
                  {(proposal.labelFacts ?? []).map((fact) => {
                    const index = observations.findIndex((observation) => observation.id === fact.evidenceObservationId);
                    return (
                      <View key={`${fact.fieldName}:${fact.evidenceObservationId}:${JSON.stringify(fact.value)}`}>
                        <Text style={styles.note}>
                          Label · {fact.fieldName.replace(/_/g, " ")} · {formatProductValue(fact.value)} · {Math.round(fact.confidence * 100)}%
                        </Text>
                        {index >= 0 ? (
                          <Button
                            label={`View photo ${index + 1} for ${fact.fieldName.replace(/_/g, " ")} label evidence`}
                            secondary
                            onPress={() => setPreviewObservationId(fact.evidenceObservationId)}
                          />
                        ) : null}
                      </View>
                    );
                  })}
                  {proposal.productId ? (
                    <Button
                      label="View product facts"
                      secondary
                      disabled={props.busy}
                      onPress={() => props.onOpenProductDetail(proposal.productId!)}
                    />
                  ) : null}
                  {countProposal ? (
                    <Button
                      label={`Use ${quantity(countProposal.value, countProposal.unit)} ${countProposal.status === "observed" ? "count" : "estimate"}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => choosePhotoCount(countProposal.value)}
                    />
                  ) : null}
                  {alternativeCount ? (
                    <Button
                      label={`Review ${quantity(alternativeCount.value, alternativeCount.unit)} ${alternativeCount.status} count from ${sameQuantity ? proposal.displayName : "photos"}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => choosePhotoCount(alternativeCount.value)}
                    />
                  ) : null}
                  {proposal.proposalId === openedProposalId && matchedItem ? (
                    <Button
                      label={`Mark ${matchedItem.displayName} opened`}
                      secondary
                      disabled={props.busy}
                      onPress={() => props.onMarkOpened(matchedItem)}
                    />
                  ) : null}
                </View>
              );
            })}

            {props.analysis.followUps.length > 0 ? (
              <>
                <Text style={styles.sectionTitle}>Requested follow-up photos</Text>
                {props.analysis.followUps.map((followUp) => {
                  const relatedNames = followUp.relatedProposalIds.flatMap((proposalId) => {
                    const proposal = props.analysis?.proposals.find((candidate) => candidate.proposalId === proposalId);
                    return proposal ? [proposal.displayName] : [];
                  });
                  const barcodeProposalId = followUp.viewType === "barcode"
                    && followUp.relatedProposalIds.length === 1
                    ? followUp.relatedProposalIds[0]
                    : undefined;
                  return (
                    <View style={styles.card} key={followUp.requestId}>
                      <Text style={styles.strong}>{observationViewLabel(followUp.viewType)} photo</Text>
                      <Text>{followUp.prompt}</Text>
                      <Text style={styles.note}>
                        Related · {relatedNames.length > 0 ? relatedNames.join(", ") : "General stocktake"}
                      </Text>
                      {barcodeProposalId ? (
                        <>
                          <Button
                            label="Scan barcode"
                            disabled={props.busy}
                            onPress={() => setScannerFollowUpId(followUp.requestId)}
                          />
                          {scannerFollowUpId === followUp.requestId ? (
                            <BarcodeScanner
                              active
                              onClose={() => setScannerFollowUpId(null)}
                              onScanned={({ value, barcodeType }) => props.onResolveBarcode(
                                followUp.requestId,
                                barcodeProposalId,
                                value,
                                barcodeType,
                              )}
                            />
                          ) : null}
                        </>
                      ) : null}
                      <Button
                        label={`Take ${observationViewLabel(followUp.viewType)} photo`}
                        disabled={props.busy}
                        onPress={() => props.onTakeObservation(followUp.viewType, true)}
                      />
                      <Button
                        label={`Choose ${observationViewLabel(followUp.viewType)} photo`}
                        secondary
                        disabled={props.busy}
                        onPress={() => props.onChooseObservation(followUp.viewType, true)}
                      />
                    </View>
                  );
                })}
              </>
            ) : null}
          </>
        ) : null}

        {(props.stocktake.foundItems?.length ?? 0) > 0 ? (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Found stock to add on Apply</Text>
            {props.stocktake.foundItems?.map((item) => (
              <View key={item.id} style={{ gap: 6 }}>
                <Text style={styles.strong}>{item.displayName} · {quantity(item.countedQuantity, item.unit)}</Text>
                <Text style={styles.note}>{item.location ?? "Unassigned"} · reviewed photo evidence retained</Text>
                <Text style={styles.note}>
                  Catalog product · {item.productId
                    ? (props.products?.find((product) => product.id === item.productId)?.displayName ?? item.productId)
                    : "Unlinked (a new catalog product will be created on Apply)"}
                </Text>
                {foundQuantityRevision?.stocktakeId === props.stocktake.id
                && foundQuantityRevision.clientItemId === item.clientItemId && props.onUpdateFoundItem ? (
                  <View style={{ gap: 6 }}>
                    <TextInput
                      accessibilityLabel={`Revised quantity for ${item.displayName}`}
                      keyboardType="decimal-pad"
                      value={foundQuantityRevision.quantityInput}
                      onChangeText={(quantityInput) => setFoundQuantityRevision((current) => current && {
                        ...current, quantityInput,
                      })}
                      style={styles.productSearch}
                      editable={!props.busy}
                    />
                    <Button
                      label={`Save revised quantity for ${item.displayName}`}
                      disabled={props.busy || !validRevisedFoundQuantity}
                      onPress={() => {
                        if (!validRevisedFoundQuantity) return;
                        void props.onUpdateFoundItem!(item.clientItemId, {
                          expectedCountedQuantity: item.countedQuantity,
                          countedQuantity: revisedFoundQuantity,
                        }).then((success) => {
                          if (success) setFoundQuantityRevision((current) => current?.clientItemId === item.clientItemId ? null : current);
                        });
                      }}
                    />
                    <Button label="Cancel quantity edit" secondary disabled={props.busy}
                      onPress={() => setFoundQuantityRevision(null)} />
                  </View>
                ) : props.onUpdateFoundItem ? (
                  <Button
                    label={`Edit quantity for ${item.displayName}`}
                    secondary
                    disabled={props.busy}
                    onPress={() => setFoundQuantityRevision({
                      stocktakeId: props.stocktake.id,
                      clientItemId: item.clientItemId,
                      quantityInput: String(item.countedQuantity),
                    })}
                  />
                ) : null}
                {!item.productId && props.onRenameFoundItem ? (
                  foundNameRevision?.stocktakeId === props.stocktake.id
                  && foundNameRevision.clientItemId === item.clientItemId ? (
                    <View style={{ gap: 6 }}>
                      <TextInput
                        accessibilityLabel={`Revised name for ${item.displayName}`}
                        value={foundNameRevision.nameInput}
                        onChangeText={(nameInput) => setFoundNameRevision((current) => current && { ...current, nameInput })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <Button
                        label={`Save revised name for ${item.displayName}`}
                        disabled={props.busy || !foundNameRevision.nameInput.trim()
                          || foundNameRevision.nameInput.trim().length > 200
                          || foundNameRevision.nameInput.trim() === item.displayName}
                        onPress={() => {
                          const displayName = foundNameRevision.nameInput.trim();
                          if (!displayName || displayName.length > 200 || displayName === item.displayName) return;
                          void props.onRenameFoundItem!(item.clientItemId, {
                            expectedDisplayName: item.displayName,
                            displayName,
                          }).then((success) => {
                            if (success) setFoundNameRevision((current) =>
                              current?.clientItemId === item.clientItemId ? null : current);
                          });
                        }}
                      />
                      <Button label="Cancel name edit" secondary disabled={props.busy}
                        onPress={() => setFoundNameRevision(null)} />
                    </View>
                  ) : (
                    <Button
                      label={`Edit product name for ${item.displayName}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => setFoundNameRevision({
                        stocktakeId: props.stocktake.id,
                        clientItemId: item.clientItemId,
                        nameInput: item.displayName,
                      })}
                    />
                  )
                ) : null}
                {props.onRelocateFoundItem ? (
                  foundLocationRevision?.stocktakeId === props.stocktake.id
                  && foundLocationRevision.clientItemId === item.clientItemId ? (
                    <View style={{ gap: 6 }}>
                      <TextInput
                        accessibilityLabel={`Revised storage location for ${item.displayName}`}
                        placeholder="Leave blank for Unassigned"
                        value={foundLocationRevision.locationInput}
                        onChangeText={(locationInput) => setFoundLocationRevision((current) => current && { ...current, locationInput })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <Button
                        label={`Save revised location for ${item.displayName}`}
                        disabled={props.busy || foundLocationRevision.locationInput.trim().length > 200
                          || (foundLocationRevision.locationInput.trim() || null) === (item.location ?? null)}
                        onPress={() => {
                          const location = foundLocationRevision.locationInput.trim() || null;
                          if (location === (item.location ?? null) || (location && location.length > 200)) return;
                          void props.onRelocateFoundItem!(item.clientItemId, {
                            expectedLocation: item.location ?? null,
                            location,
                          }).then((success) => {
                            if (success) setFoundLocationRevision((current) =>
                              current?.clientItemId === item.clientItemId ? null : current);
                          });
                        }}
                      />
                      <Button label="Cancel location edit" secondary disabled={props.busy}
                        onPress={() => setFoundLocationRevision(null)} />
                    </View>
                  ) : (
                    <Button
                      label={`Edit storage location for ${item.displayName}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => setFoundLocationRevision({
                        stocktakeId: props.stocktake.id,
                        clientItemId: item.clientItemId,
                        locationInput: item.location ?? "",
                      })}
                    />
                  )
                ) : null}
                {props.onLinkFoundItem ? (
                  foundProductRevision?.stocktakeId === props.stocktake.id
                  && foundProductRevision.clientItemId === item.clientItemId ? (
                    <View style={{ gap: 6 }}>
                      <Text style={styles.note}>
                        Choose an existing catalog product for this reviewed stock. Quantity, unit, location and photo evidence stay unchanged. Pantry updates on Apply.
                      </Text>
                      <Text style={styles.note}>
                        Selected product · {foundProductRevision.productId
                          ? (props.products?.find((product) => product.id === foundProductRevision.productId)?.displayName
                            ?? foundProductRevision.productId)
                          : "Unlinked"}
                      </Text>
                      <TextInput
                        accessibilityLabel={`Search catalog products for ${item.displayName}`}
                        placeholder="Search catalog name or barcode"
                        value={foundProductRevision.search}
                        onChangeText={(search) => setFoundProductRevision((current) => current && { ...current, search })}
                        style={styles.productSearch}
                        editable={!props.busy}
                      />
                      <Text style={styles.note}>
                        Showing {Math.min(10, matchingCatalogProducts.length)} of {matchingCatalogProducts.length} catalog products
                      </Text>
                      {matchingCatalogProducts.slice(0, 10).map((product) => (
                        <Pressable
                          key={product.id}
                          accessibilityRole="button"
                          accessibilityLabel={`Select catalog product ${product.displayName} for ${item.displayName}`}
                          accessibilityState={{ disabled: props.busy, selected: foundProductRevision.productId === product.id }}
                          disabled={props.busy}
                          style={styles.choiceButton}
                          onPress={() => setFoundProductRevision((current) => current && { ...current, productId: product.id })}
                        >
                          <Text style={styles.strong}>{product.displayName}</Text>
                          <Text style={styles.note}>{product.kind}{product.barcode ? ` · ${product.barcode}` : ""}</Text>
                        </Pressable>
                      ))}
                      {foundProductRevision.productId !== null ? (
                        <Button
                          label={`Clear catalog product for ${item.displayName}`}
                          secondary
                          disabled={props.busy}
                          onPress={() => setFoundProductRevision((current) => current && { ...current, productId: null })}
                        />
                      ) : null}
                      <Button
                        label={`Save catalog product for ${item.displayName}`}
                        disabled={props.busy || foundProductRevision.productId === (item.productId ?? null)}
                        onPress={() => {
                          const productId = foundProductRevision.productId;
                          if (productId === (item.productId ?? null)) return;
                          void props.onLinkFoundItem!(item.clientItemId, {
                            expectedProductId: item.productId ?? null,
                            productId,
                          }).then((success) => {
                            if (success) setFoundProductRevision((current) =>
                              current?.clientItemId === item.clientItemId ? null : current);
                          });
                        }}
                      />
                      <Button label="Cancel catalog product edit" secondary disabled={props.busy}
                        onPress={() => setFoundProductRevision(null)} />
                    </View>
                  ) : (
                    <Button
                      label={`${item.productId ? "Change" : "Link"} catalog product for ${item.displayName}`}
                      secondary
                      disabled={props.busy}
                      onPress={() => setFoundProductRevision({
                        stocktakeId: props.stocktake.id,
                        clientItemId: item.clientItemId,
                        productId: item.productId ?? null,
                        search: "",
                      })}
                    />
                  )
                ) : null}
                {props.onRemoveFoundItem ? (
                  <Button
                    label={`Remove found item ${item.displayName}`}
                    secondary
                    disabled={props.busy}
                    onPress={() => void props.onRemoveFoundItem?.(item.clientItemId)}
                  />
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {unseenItems.length > 1 && !revisionItem ? (
          <View style={styles.card}>
            <Button
              label={showUnseenPicker ? "Hide unchecked items" : "Choose another unchecked item"}
              secondary
              disabled={props.busy}
              onPress={() => setShowUnseenPicker((visible) => !visible)}
            />
            {showUnseenPicker ? (
              <>
                <Text style={styles.note}>Choose a lot to count next. Switching clears any unsaved quantity in the current field.</Text>
                <TextInput
                  accessibilityLabel="Search unchecked stocktake items"
                  placeholder="Search item or storage location"
                  value={unseenSearch}
                  onChangeText={setUnseenSearch}
                  style={styles.productSearch}
                  editable={!props.busy}
                />
                <Text style={styles.note}>
                  {matchingUnseenItems.length} other unchecked lot{matchingUnseenItems.length === 1 ? "" : "s"} match
                </Text>
                {matchingUnseenItems.slice(0, 8).map((item) => (
                  <Button
                    key={item.id}
                    label={`Check lot ${props.stocktake.items.indexOf(item) + 1} · ${item.displayName} · ${item.location ?? "Unassigned"} · ${quantity(item.expectedRemaining, item.unit)} expected`}
                    secondary
                    disabled={props.busy}
                    onPress={() => {
                      setSelectedUnseen({ stocktakeId: props.stocktake.id, itemId: item.id });
                      props.onInputChange("");
                      setUnseenSearch("");
                      setShowUnseenPicker(false);
                    }}
                  />
                ))}
                {matchingUnseenItems.length > 8 ? (
                  <Text style={styles.note}>Showing the first 8 matches. Search to find other unchecked lots.</Text>
                ) : null}
              </>
            ) : null}
          </View>
        ) : null}

        {currentItem ? (
          <>
            <Text style={styles.sectionTitle}>{revisionItem ? "Revise reviewed item" : "Check next item"}</Text>
            <View
              key={currentItem.id}
              testID="stocktake-current-item-card"
              style={styles.card}
              onLayout={(event) => {
                const layoutY = event.nativeEvent.layout.y;
                currentItemCardLayoutY.current = layoutY;
                if (itemScrollPending.current) scrollToCurrentItem(layoutY);
              }}
            >
              <Text style={styles.itemName}>{currentItem.displayName}</Text>
              <Text style={styles.note}>Expected · {quantity(currentItem.expectedRemaining, currentItem.unit)}</Text>
              {revisionItem ? (
                <Text style={styles.note}>
                  Previous review · {revisionItem.state === "skipped"
                    ? "Skipped (quantity unchanged)"
                    : quantity(revisionItem.countedRemaining ?? revisionItem.expectedRemaining, revisionItem.unit)}
                </Text>
              ) : null}
              {currentItem.location ? <Text style={styles.note}>Location · {currentItem.location}</Text> : null}
              <Button
                label="Confirm expected"
                secondary
                disabled={props.busy}
                onPress={() => finishReview(currentItem, "count", currentItem.expectedRemaining)}
              />
              <View style={styles.correctionRow}>
                <Text style={styles.note}>Actual</Text>
                <TextInput
                  accessibilityLabel={`Actual remaining quantity for ${currentItem.displayName}`}
                  keyboardType="decimal-pad"
                  value={revisionItem ? revisionInput : props.input}
                  onChangeText={changeCurrentInput}
                  style={styles.correctionInput}
                  editable={!props.busy}
                />
                <Text style={styles.note}>{currentItem.unit === "piece" ? "×" : currentItem.unit}</Text>
              </View>
              <Button
                label={revisionItem ? "Save revised count" : "Save count"}
                disabled={props.busy || !model.countIsValid}
                onPress={() => finishReview(currentItem, "count")}
              />
              <Button
                label="Skip this item"
                secondary
                disabled={props.busy}
                onPress={() => finishReview(currentItem, "skip")}
              />
              {revisionItem ? <Button label="Cancel revision" secondary disabled={props.busy} onPress={cancelRevision} /> : null}
              <Text style={styles.note}>Skipped items stay unchanged. They are never treated as zero.</Text>
            </View>
          </>
        ) : (
          <>
            <View style={styles.noticeCard}>
              <Text style={styles.strong}>Review complete</Text>
              <Text style={styles.note}>{model.countedItems.length} counted · {model.skippedItems.length} skipped</Text>
            </View>

            <Text style={styles.sectionTitle}>Corrections</Text>
            {model.corrections.length === 0 && !props.stocktake.foundItems?.length ? <Text style={styles.empty}>No quantity corrections.</Text> : null}
            {model.corrections.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text>{quantity(item.expectedRemaining, item.unit)} → {quantity(item.countedRemaining ?? item.expectedRemaining, item.unit)}</Text>
                <Button label={`Revise ${item.displayName} review`} secondary disabled={props.busy} onPress={() => beginRevision(item)} />
              </View>
            ))}

            <Text style={styles.sectionTitle}>Unchanged counts</Text>
            {model.unchanged.length === 0 ? <Text style={styles.empty}>No unchanged counted items.</Text> : null}
            {model.unchanged.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text>{quantity(item.expectedRemaining, item.unit)}</Text>
                <Button label={`Revise ${item.displayName} review`} secondary disabled={props.busy} onPress={() => beginRevision(item)} />
              </View>
            ))}

            <Text style={styles.sectionTitle}>Skipped</Text>
            {model.skippedItems.length === 0 ? <Text style={styles.empty}>No skipped items.</Text> : null}
            {model.skippedItems.map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text style={styles.note}>Left unchanged at {quantity(item.expectedRemaining, item.unit)}</Text>
                <Button label={`Revise ${item.displayName} review`} secondary disabled={props.busy} onPress={() => beginRevision(item)} />
              </View>
            ))}

            <Button
              label={`Apply ${model.corrections.length + (props.stocktake.foundItems?.length ?? 0)} correction${model.corrections.length + (props.stocktake.foundItems?.length ?? 0) === 1 ? "" : "s"}`}
              disabled={props.busy}
              onPress={props.onApply}
            />
          </>
        )}

        {model.currentItem && model.reviewedCount > 0 ? (
          <>
            <Text style={styles.sectionTitle}>Previously reviewed</Text>
            {props.stocktake.items.filter((item) => item.state !== "unseen").map((item) => (
              <View style={styles.card} key={item.id}>
                <Text style={styles.strong}>{item.displayName}</Text>
                <Text style={styles.note}>
                  {item.state === "skipped"
                    ? "Skipped · left unchanged"
                    : `Counted · ${quantity(item.countedRemaining ?? item.expectedRemaining, item.unit)}`}
                </Text>
                <Button label={`Revise ${item.displayName} review`} secondary disabled={props.busy} onPress={() => beginRevision(item)} />
              </View>
            ))}
          </>
        ) : null}

        <Button label="Cancel stocktake" secondary disabled={props.busy} onPress={props.onCancel} />
      </ScrollView>
      <Modal
        visible={Boolean(previewObservation)}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewObservationId(null)}
      >
        <StatusBar style="light" />
        <View style={styles.stocktakePhotoPreview}>
          {previewObservation ? (
            <>
              <Text style={styles.stocktakePhotoPreviewTitle}>
                Photo {previewObservationIndex + 1} · {observationViewLabel(previewObservation.viewType)}
              </Text>
              <Image
                accessibilityLabel={`Full-size stocktake photo ${previewObservationIndex + 1}, ${observationViewLabel(previewObservation.viewType)} view`}
                source={stocktakeObservationMediaSource(props.stocktake.id, previewObservation.id)}
                style={styles.stocktakePhotoPreviewImage}
                resizeMode="contain"
              />
              <Button label="Close photo preview" onPress={() => setPreviewObservationId(null)} />
            </>
          ) : null}
        </View>
      </Modal>
    </View>
  );
}
