import { isManualReceiptSource } from "../localDb/receiptSessionSource";
import { useEffect, useState } from "react";
import { StatusBar } from "expo-status-bar";
import type { StocktakeSession } from "@groceries/domain";
import { AppState, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Button, SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import type { PantryItem } from "../api";
import type { StockActionEvidence, StockMovementReason } from "@groceries/contracts";
import { euro, quantity } from "../ui/displayFormatting";
import type { OutboxRow, ReceiptSessionRow } from "../localDb";
import { queuedChangeLabel } from "../offline/queuedChangesWorkflow";
import {
  calendarDateLabel,
  correctionInputState,
  consumptionInputState,
  expiryBasisLabel,
  expiryInputState,
  freshnessLabel,
  kitchenRecoveryAction,
  localCalendarDate,
  matchingPantryLots,
  pantryExpiryCountdown,
  pantryLotsByExpiry,
  pantryNeedsAttention,
  pantryProductGroups,
  reviewedStocktakeCount,
  runtimeStatus,
} from "../inventory/kitchenScreenModel";

const useReasons: ReadonlyArray<StockMovementReason | undefined> = [undefined, "direct_use", "cooking", "other"];
const discardReasons: ReadonlyArray<StockMovementReason | undefined> = [undefined, "spoilage", "waste", "other"];
const reasonLabels: Record<StockMovementReason, string> = {
  cooking: "Cooking", direct_use: "Direct use", spoilage: "Spoilage", waste: "Waste", other: "Other",
};

function quickUseQuantity(amount: number, unit: PantryItem["unit"]): string {
  if (amount > 0 && Math.round(amount * 100) === 0) return `<0.01 ${unit === "piece" ? "×" : unit}`;
  const approximate = Math.abs(amount - Math.round(amount * 100) / 100) > 1e-9;
  return `${approximate ? "≈" : ""}${quantity(amount, unit)}`;
}

interface KitchenScreenProps {
  databaseReady: boolean;
  busy: boolean;
  session: ReceiptSessionRow | null;
  stocktake: StocktakeSession | null;
  failedOperations: OutboxRow[];
  message: string | null;
  error: string | null;
  pantry: PantryItem[];
  correctionInputs: Record<string, string>;
  expiryInputs: Record<string, string>;
  canUndo: boolean;
  pending: number;
  failedQueued: number;
  schema: string;
  onShowHistory(): void;
  onShowLotHistory(item: PantryItem): void;
  onShowStatistics(): void;
  onShowTransfer(): void;
  onLogOut?(): void;
  onShowCook(): void;
  onShowRestock(): void;
  onAddPurchase(): void;
  onTakeReceipt(): void;
  onChooseReceipt(): void;
  onResumeReview(): void;
  onResumeStocktake(): void;
  onStartStocktake(locationScope?: string): void;
  onDiscardFailedChange(row: OutboxRow): void;
  onOpenProductDetail(productId: string): void;
  onStockAction(item: PantryItem, kind: "consume" | "discard", amount: number, evidence?: StockActionEvidence): void;
  onRelocateLot(item: PantryItem, location: string | null): void;
  onMarkOpened(item: PantryItem): void;
  onExpiryInputChange(lotId: string, value: string): void;
  onSavePrintedExpiry(item: PantryItem, date: string): void;
  onAssessFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
    note?: string,
  ): void;
  onCorrectionInputChange(lotId: string, value: string): void;
  onApplyCorrection(item: PantryItem, correctedRemaining: number): void;
  onUndoLast(): void;
  onRetryQueuedChanges(): void;
  onSyncHousehold(): void;
}

export function KitchenScreen(props: KitchenScreenProps) {
  const [useAmountInputs, setUseAmountInputs] = useState<Record<string, string>>({});
  const [selectedReasons, setSelectedReasons] = useState<Record<string, StockMovementReason | undefined>>({});
  const [freshnessNoteInputs, setFreshnessNoteInputs] = useState<Record<string, string>>({});
  const [locationInputs, setLocationInputs] = useState<Record<string, string>>({});
  const [pantrySearch, setPantrySearch] = useState("");
  const [selectedLocation, setSelectedLocation] = useState<{ location: string | null } | null>(null);
  const [focusedProductId, setFocusedProductId] = useState<string | null>(null);
  const [visiblePantryCount, setVisiblePantryCount] = useState(5);
  const [sortPantryByExpiry, setSortPantryByExpiry] = useState(false);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [localToday, setLocalToday] = useState(() => localCalendarDate(new Date()));
  useEffect(() => {
    let midnightTimer: ReturnType<typeof setTimeout>;
    const scheduleMidnight = () => {
      const now = new Date();
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      midnightTimer = setTimeout(() => {
        setLocalToday(localCalendarDate(new Date()));
        scheduleMidnight();
      }, Math.max(100, tomorrow.getTime() - now.getTime() + 100));
    };
    scheduleMidnight();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      clearTimeout(midnightTimer);
      setLocalToday(localCalendarDate(new Date()));
      scheduleMidnight();
    });
    return () => {
      clearTimeout(midnightTimer);
      subscription?.remove();
    };
  }, []);
  const productGroups = pantryProductGroups(props.pantry);
  const locationCounts = new Map<string | null, number>();
  const locationAttentionCounts = new Map<string | null, number>();
  for (const item of props.pantry) {
    const location = item.location ?? null;
    locationCounts.set(location, (locationCounts.get(location) ?? 0) + 1);
    if (pantryNeedsAttention(item, localToday)) {
      locationAttentionCounts.set(location, (locationAttentionCounts.get(location) ?? 0) + 1);
    }
  }
  const availableLocations = [...locationCounts.keys()].sort((left, right) =>
    left === null ? -1 : right === null ? 1 : left.localeCompare(right));
  const activeLocationFilter = selectedLocation !== null && locationCounts.has(selectedLocation.location)
    ? selectedLocation : null;
  const selectedStocktakeLocation = activeLocationFilter?.location ?? null;
  useEffect(() => {
    if (selectedLocation !== null && activeLocationFilter === null) {
      setSelectedLocation(null);
      setVisiblePantryCount(5);
    }
  }, [selectedLocation, activeLocationFilter]);
  const activeProductId = productGroups.some((group) => group.productId === focusedProductId)
    ? focusedProductId : null;
  const attentionCount = [...locationAttentionCounts.values()].reduce((total, count) => total + count, 0);
  const searchedLots = matchingPantryLots(props.pantry, pantrySearch, activeProductId, activeLocationFilter);
  const attentionFilteredLots = attentionOnly
    ? searchedLots.filter((item) => pantryNeedsAttention(item, localToday))
    : searchedLots;
  const matchingLots = sortPantryByExpiry
    ? pantryLotsByExpiry(attentionFilteredLots)
    : attentionFilteredLots;
  const failedOperation = props.failedOperations[0];
  const recoveryAction = failedOperation
    ? kitchenRecoveryAction(failedOperation.kind, Boolean(props.stocktake))
    : null;

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View>
            <Text accessibilityRole="header" style={styles.title}>Kitchen</Text>
            <Text style={styles.subtitle}>What you have now</Text>
          </View>
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Household transfer"
              style={styles.linkButton}
              onPress={props.onShowTransfer}
            >
              <Text style={styles.link}>Transfer</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="History"
              style={styles.linkButton}
              onPress={props.onShowHistory}
            >
              <Text style={styles.link}>History</Text>
            </Pressable>
            {props.onLogOut ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Log out"
                disabled={props.busy}
                style={styles.linkButton}
                onPress={props.onLogOut}
              >
                <Text style={styles.link}>Log out</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        <Button label="Add purchase" onPress={props.onAddPurchase} disabled={!props.databaseReady || props.busy} />
        <Button label="Cook from pantry" secondary onPress={props.onShowCook} disabled={!props.databaseReady || props.busy} />
        <Button label="Shopping" secondary onPress={props.onShowRestock} disabled={!props.databaseReady || props.busy} />
        <Button label="Statistics" secondary onPress={props.onShowStatistics} disabled={!props.databaseReady || props.busy} />
        {!props.session ? <Button label="Take receipt photo" secondary onPress={props.onTakeReceipt} disabled={!props.databaseReady || props.busy} /> : null}
        {!props.session ? <Button label="Choose receipt image" secondary onPress={props.onChooseReceipt} disabled={!props.databaseReady || props.busy} /> : null}

        {props.session ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>{isManualReceiptSource(props.session.source_uri) ? (props.session.status === "review" ? "Manual purchase ready to review" : "Manual purchase queued") : (props.session.status === "review" ? "Receipt ready to review" : "Receipt image selected")}</Text>
            <Text style={styles.note}>{props.session.source_name}</Text>
            <Button
              label={props.session.status === "review" ? "Resume review" : isManualReceiptSource(props.session.source_uri) ? "Continue manual purchase" : "Continue receipt"}
              onPress={props.onResumeReview}
              disabled={props.busy}
            />
          </View>
        ) : null}

        {props.stocktake ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>Stocktake in progress</Text>
            <Text style={styles.note}>Scope · {props.stocktake.locationScope ?? "Whole pantry"}</Text>
            <Text style={styles.note}>
              {reviewedStocktakeCount(props.stocktake.items)} of {props.stocktake.items.length} reviewed
            </Text>
            <Button label="Resume stocktake" onPress={props.onResumeStocktake} disabled={props.busy} />
          </View>
        ) : (
          <Button
            label="Start whole-pantry stocktake"
            secondary
            onPress={() => props.onStartStocktake()}
            disabled={!props.databaseReady || props.busy}
          />
        )}

        {failedOperation ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>A household change needs recovery</Text>
            <Text style={styles.note}>
              {queuedChangeLabel(failedOperation.kind)} · {failedOperation.last_error ?? "The change was rejected."}
            </Text>
            {recoveryAction === "receipt-confirmation" ? (
              <Button
                label="Review failed receipt confirmation"
                secondary
                onPress={props.onResumeReview}
                disabled={props.busy || !props.session?.server_draft_id}
              />
            ) : recoveryAction === "stocktake" ? (
              <Button
                label="Review or cancel stocktake"
                secondary
                onPress={props.onResumeStocktake}
                disabled={props.busy}
              />
            ) : (
              <Button
                label={failedOperation.kind === "receipt_manual_draft_create" ? "Discard rejected manual purchase" : "Discard failed change and continue"}
                secondary
                onPress={() => props.onDiscardFailedChange(failedOperation)}
                disabled={props.busy}
              />
            )}
          </View>
        ) : null}

        {props.message ? <Text style={styles.success}>{props.message}</Text> : null}
        {props.error ? <Text accessibilityRole="alert" style={styles.error}>{props.error}</Text> : null}

        <Text style={styles.sectionTitle}>Pantry</Text>
        {props.pantry.length > 0 ? (
          <Text style={styles.note}>{attentionCount} of {props.pantry.length} pantry lots need attention</Text>
        ) : null}
        {props.pantry.length === 0 ? <Text style={styles.empty}>No stock yet. Add a receipt or start a photo stocktake to review found items.</Text> : null}
        {props.pantry.length > 0 ? (
          <View style={{ gap: 8 }}>
            {productGroups.some((group) => group.lotCount > 1) ? (
              <View style={{ gap: 8 }}>
                <Text style={styles.strong}>Products with multiple lots</Text>
                <Text style={styles.note}>Totals include each lot of the same product. Different units remain separate. Choose a product to inspect its lots.</Text>
                {productGroups.filter((group) => group.lotCount > 1).map((group) => (
                  <Pressable
                    key={group.productId}
                    accessibilityRole="button"
                    accessibilityLabel={`Show lots for ${group.displayName}`}
                    accessibilityState={{ selected: activeProductId === group.productId }}
                    style={[styles.choiceButton, activeProductId === group.productId && styles.choiceButtonSelected]}
                    onPress={() => {
                      setFocusedProductId(activeProductId === group.productId ? null : group.productId);
                      setVisiblePantryCount(5);
                    }}
                  >
                    <Text style={styles.strong}>{group.displayName} · {group.lotCount} lots</Text>
                    <Text style={styles.note}>{group.totals.map((entry) => quantity(entry.remaining, entry.unit)).join(" + ")}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <TextInput
              accessibilityLabel="Search pantry by product or store"
              placeholder="Search pantry product or store"
              value={pantrySearch}
              onChangeText={(text) => { setPantrySearch(text); setVisiblePantryCount(5); }}
              style={styles.productSearch}
            />
            <Text style={styles.strong}>Storage locations</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show pantry from all storage locations"
                accessibilityState={{ selected: activeLocationFilter === null }}
                style={[styles.choiceButton, activeLocationFilter === null && styles.choiceButtonSelected]}
                onPress={() => { setSelectedLocation(null); setVisiblePantryCount(5); }}
              >
                <Text style={styles.strong}>All locations</Text>
              </Pressable>
              {availableLocations.map((location) => (
                <View
                  key={location === null ? "unassigned" : `named:${location}`}
                  style={{ gap: 4, maxWidth: "100%" }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={location === null ? "Show pantry with unassigned storage" : `Show pantry stored in ${location}`}
                    accessibilityHint={`${locationCounts.get(location)} lot${locationCounts.get(location) === 1 ? "" : "s"} here, ${locationAttentionCounts.get(location) ?? 0} needing attention`}
                    accessibilityState={{ selected: activeLocationFilter !== null && activeLocationFilter.location === location }}
                    style={[styles.choiceButton,
                      activeLocationFilter !== null && activeLocationFilter.location === location && styles.choiceButtonSelected]}
                    onPress={() => {
                      setSelectedLocation(activeLocationFilter !== null && activeLocationFilter.location === location ? null : { location });
                      setVisiblePantryCount(5);
                    }}
                  >
                    <Text style={styles.strong}>{location ?? "Unassigned"} · {locationCounts.get(location)} {locationCounts.get(location) === 1 ? "lot" : "lots"}</Text>
                    {(locationAttentionCounts.get(location) ?? 0) > 0 ? (
                      <Text style={styles.note}>Needs attention · {locationAttentionCounts.get(location)}</Text>
                    ) : null}
                  </Pressable>
                  {(locationAttentionCounts.get(location) ?? 0) > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={location === null
                        ? "Review pantry attention in unassigned storage"
                        : `Review pantry attention in ${location}`}
                      accessibilityState={{ selected: attentionOnly && activeLocationFilter?.location === location }}
                      style={styles.linkButton}
                      onPress={() => {
                        setSelectedLocation({ location });
                        setPantrySearch("");
                        setFocusedProductId(null);
                        setAttentionOnly(true);
                        setVisiblePantryCount(5);
                      }}
                    >
                      <Text style={styles.link}>Review attention</Text>
                    </Pressable>
                  ) : null}
                </View>
              ))}
            </View>
            {selectedStocktakeLocation && !props.stocktake ? (
              <Button
                label={`Start stocktake in ${selectedStocktakeLocation}`}
                secondary
                onPress={() => props.onStartStocktake(selectedStocktakeLocation)}
                disabled={!props.databaseReady || props.busy}
              />
            ) : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Sort pantry by soonest expiry"
                accessibilityState={{ selected: sortPantryByExpiry }}
                style={[styles.choiceButton, sortPantryByExpiry && styles.choiceButtonSelected, { flexGrow: 1 }]}
                onPress={() => { setSortPantryByExpiry((current) => !current); setVisiblePantryCount(5); }}
              >
                <Text style={styles.strong}>Soonest expiry first</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show pantry lots needing attention"
                accessibilityState={{ selected: attentionOnly }}
                style={[styles.choiceButton, attentionOnly && styles.choiceButtonSelected, { flexGrow: 1 }]}
                onPress={() => { setAttentionOnly((current) => !current); setVisiblePantryCount(5); }}
              >
                <Text style={styles.strong}>Needs attention</Text>
              </Pressable>
            </View>
            <Text style={styles.note}>Attention includes dated lots expiring within seven days or previously, plus lots checked as use soon or spoiled. Undated lots remain visible when sorting.</Text>
            {(pantrySearch.length > 0 || activeProductId !== null || activeLocationFilter !== null || sortPantryByExpiry || attentionOnly) ? (
              <Button
                label="Clear pantry filters"
                secondary
                onPress={() => { setPantrySearch(""); setFocusedProductId(null); setSelectedLocation(null); setSortPantryByExpiry(false); setAttentionOnly(false); setVisiblePantryCount(5); }}
              />
            ) : null}
            <Text style={styles.note}>Showing {Math.min(visiblePantryCount, matchingLots.length)} of {matchingLots.length} matching pantry lots</Text>
            {matchingLots.length === 0 ? <Text style={styles.empty}>No pantry lots match these filters.</Text> : null}
          </View>
        ) : null}
        {matchingLots.slice(0, visiblePantryCount).map((item) => {
          const correction = correctionInputState(props.correctionInputs[item.lotId], item.remaining);
          const useAmount = consumptionInputState(useAmountInputs[item.lotId], item.remaining);
          const expiry = expiryInputState(props.expiryInputs[item.lotId]);
          const expiryBasis = expiryBasisLabel(item.effectiveExpiry?.basis);
          const expiryCountdown = pantryExpiryCountdown(item, localToday);
          const freshnessNote = freshnessNoteInputs[item.lotId]?.trim() || undefined;
          const useReason = selectedReasons[`consume:${item.lotId}`];
          const discardReason = selectedReasons[`discard:${item.lotId}`];
          const locationInput = locationInputs[item.lotId];
          const nextLocation = locationInput === undefined ? (item.location ?? null) : (locationInput.trim() || null);
          const chooseNextReason = (kind: "consume" | "discard") => {
            const options = kind === "consume" ? useReasons : discardReasons;
            const key = `${kind}:${item.lotId}`;
            setSelectedReasons((current) => ({
              ...current,
              [key]: options[(options.indexOf(current[key]) + 1) % options.length],
            }));
          };
          return (
            <View style={styles.card} key={item.lotId}>
              <View style={styles.itemHeader}>
                <View style={styles.itemText}>
                  <Text style={styles.itemName}>{item.displayName}</Text>
                  <Text style={styles.note}>
                    {item.storeName
                      ? item.paidMinor !== undefined ? `${item.storeName} · ${euro(item.paidMinor)}` : item.storeName
                      : "Prepared / non-purchase stock"}
                  </Text>
                </View>
                <Text style={styles.quantity}>{quantity(item.remaining, item.unit)}</Text>
              </View>
              <Text style={styles.note}>Stored in · {item.location || "Unassigned"}</Text>
              <View style={[styles.actionRow, { flexWrap: "wrap" }]}>
                <TextInput
                  accessibilityLabel={`Move ${item.displayName} to location`}
                  placeholder="Pantry, fridge, freezer, or another location"
                  maxLength={200}
                  value={locationInput ?? (item.location ?? "")}
                  onChangeText={(text) => setLocationInputs((current) => ({ ...current, [item.lotId]: text }))}
                  style={styles.correctionInput}
                />
                <SmallButton
                  label={`Move entire ${item.displayName} lot to location`}
                  text="Move lot"
                  disabled={props.busy || item.remaining <= 0 || locationInput === undefined || nextLocation === (item.location ?? null)}
                  onPress={() => props.onRelocateLot(item, nextLocation)}
                />
              </View>
              <Text style={styles.note}>Moves the whole lot. Clear the field to remove its location.</Text>
              {(item.openedAt || item.printedExpiry || item.openedShelfLife || item.effectiveExpiry || item.freshnessAssessment) ? (
                <View style={styles.freshnessInfo}>
                  {item.openedAt ? <Text style={styles.note}>Opened · {new Date(item.openedAt).toLocaleDateString("de-DE")}</Text> : null}
                  {item.printedExpiry ? (
                    <Text style={styles.note}>
                      Printed expiry · {calendarDateLabel(item.printedExpiry.date)} · {item.printedExpiry.source.replace(/_/g, " ")}
                    </Text>
                  ) : null}
                  {item.openedShelfLife ? (
                    <Text style={styles.note}>
                      After opening · {item.openedShelfLife.days} days · {item.openedShelfLife.provider}
                    </Text>
                  ) : null}
                  {item.effectiveExpiry ? (
                    <Text style={styles.strong}>
                      Effective expiry · {calendarDateLabel(item.effectiveExpiry.date)}{expiryBasis ? ` · ${expiryBasis}` : ""}
                    </Text>
                  ) : null}
                  {expiryCountdown ? <Text style={styles.strong}>{expiryCountdown}</Text> : null}
                  {item.freshnessAssessment ? (
                    <Text style={styles.note}>
                      Latest check · {freshnessLabel(item.freshnessAssessment.assessment)} · {new Date(item.freshnessAssessment.assessedAt).toLocaleDateString("de-DE")}
                    </Text>
                  ) : null}
                  {item.freshnessAssessment?.note ? (
                    <Text style={styles.note}>Freshness note · {item.freshnessAssessment.note}</Text>
                  ) : null}
                </View>
              ) : null}
              <Text style={styles.note}>Quick use fractions are based on this lot’s remaining quantity.</Text>
              <Text style={styles.note}>Optional movement reasons. Tap to change before recording.</Text>
              <View style={[styles.actionRow, { flexWrap: "wrap" }]}>
                <SmallButton
                  label={`Choose use reason for ${item.displayName}`}
                  text={`Use reason · ${useReason ? reasonLabels[useReason] : "Unspecified"}`}
                  disabled={props.busy}
                  onPress={() => chooseNextReason("consume")}
                />
                <SmallButton
                  label={`Choose discard reason for ${item.displayName}`}
                  text={`Discard reason · ${discardReason ? reasonLabels[discardReason] : "Unspecified"}`}
                  disabled={props.busy}
                  onPress={() => chooseNextReason("discard")}
                />
              </View>
              <View style={[styles.actionRow, { flexWrap: "wrap" }]}>
                <SmallButton
                  label={`View product details for ${item.displayName}`}
                  text="Details"
                  onPress={() => props.onOpenProductDetail(item.productId)}
                />
                <SmallButton
                  label={`View movements for ${item.displayName} lot`}
                  text="Movements"
                  onPress={() => props.onShowLotHistory(item)}
                />
                <SmallButton
                  label={`Use one quarter of remaining ${item.displayName}, ${quickUseQuantity(item.remaining / 4, item.unit)} from this lot`}
                  text={`¼ · ${quickUseQuantity(item.remaining / 4, item.unit)}`}
                  disabled={props.busy}
                  onPress={() => props.onStockAction(item, "consume", item.remaining / 4, { reason: useReason, approximate: true })}
                />
                <SmallButton
                  label={`Use one third of remaining ${item.displayName}, ${quickUseQuantity(item.remaining / 3, item.unit)} from this lot`}
                  text={`⅓ · ${quickUseQuantity(item.remaining / 3, item.unit)}`}
                  disabled={props.busy}
                  onPress={() => props.onStockAction(item, "consume", item.remaining / 3, { reason: useReason, approximate: true })}
                />
                <SmallButton
                  label={`Use one half of remaining ${item.displayName}, ${quickUseQuantity(item.remaining / 2, item.unit)} from this lot`}
                  text={`½ · ${quickUseQuantity(item.remaining / 2, item.unit)}`}
                  disabled={props.busy}
                  onPress={() => props.onStockAction(item, "consume", item.remaining / 2, { reason: useReason, approximate: true })}
                />
                <SmallButton
                  label={`Use all of ${item.displayName}, ${quickUseQuantity(item.remaining, item.unit)} from this lot`}
                  text={`All · ${quickUseQuantity(item.remaining, item.unit)}`}
                  disabled={props.busy}
                  onPress={() => props.onStockAction(item, "consume", item.remaining, { reason: useReason, approximate: false })}
                />
                <SmallButton
                  label={`Discard all of ${item.displayName}`}
                  text="Discard"
                  disabled={props.busy}
                  onPress={() => props.onStockAction(item, "discard", item.remaining, { reason: discardReason, approximate: false })}
                />
              </View>
              <View style={[styles.correctionRow, { flexWrap: "wrap" }]}>
                <TextInput
                  accessibilityLabel={`Amount to use from ${item.displayName}`}
                  keyboardType="decimal-pad"
                  placeholder="Use amount"
                  value={useAmount.value}
                  onChangeText={(text) => setUseAmountInputs((current) => ({ ...current, [item.lotId]: text }))}
                  style={styles.correctionInput}
                />
                <Text style={styles.note}>{item.unit === "piece" ? "×" : item.unit}</Text>
                <SmallButton
                  label={`Use exact amount from ${item.displayName}`}
                  text="Use amount"
                  disabled={props.busy || !useAmount.canSubmit}
                  onPress={() => props.onStockAction(item, "consume", useAmount.amount, { reason: useReason, approximate: false })}
                />
              </View>
              {useAmount.showError ? (
                <Text accessibilityRole="alert" style={styles.error}>
                  Enter an amount greater than zero and no more than this lot has remaining.
                </Text>
              ) : null}
              {!item.openedAt ? (
                <View style={styles.actionRow}>
                  <SmallButton
                    label={`Mark ${item.displayName} as opened`}
                    text="Open package"
                    disabled={props.busy}
                    onPress={() => props.onMarkOpened(item)}
                  />
                </View>
              ) : null}
              {!item.printedExpiry ? (
                <View style={styles.correctionRow}>
                  <TextInput
                    accessibilityLabel={`Printed expiry date for ${item.displayName}`}
                    autoCapitalize="none"
                    placeholder="YYYY-MM-DD"
                    value={expiry.value}
                    onChangeText={(value) => props.onExpiryInputChange(item.lotId, value)}
                    style={styles.expiryInput}
                  />
                  <SmallButton
                    label={`Save printed expiry date for ${item.displayName}`}
                    text="Save expiry"
                    disabled={props.busy || !expiry.valid}
                    onPress={() => props.onSavePrintedExpiry(item, expiry.value.trim())}
                  />
                </View>
              ) : null}
              <TextInput
                accessibilityLabel={`Freshness note for ${item.displayName}`}
                placeholder="Optional freshness note"
                maxLength={500}
                value={freshnessNoteInputs[item.lotId] ?? ""}
                onChangeText={(text) => setFreshnessNoteInputs((current) => ({ ...current, [item.lotId]: text }))}
                style={styles.productSearch}
              />
              <View style={styles.actionRow}>
                <SmallButton
                  label={`Mark ${item.displayName} as fresh`}
                  text="Fresh"
                  disabled={props.busy}
                  onPress={() => props.onAssessFreshness(item, "fresh", freshnessNote)}
                />
                <SmallButton
                  label={`Mark ${item.displayName} to use soon`}
                  text="Use soon"
                  disabled={props.busy}
                  onPress={() => props.onAssessFreshness(item, "use_soon", freshnessNote)}
                />
                <SmallButton
                  label={`Mark ${item.displayName} as spoiled`}
                  text="Spoiled"
                  disabled={props.busy}
                  onPress={() => props.onAssessFreshness(item, "spoiled", freshnessNote)}
                />
              </View>
              <View style={styles.correctionRow}>
                <Text style={styles.note}>Actual</Text>
                <TextInput
                  accessibilityLabel={`Actual remaining quantity for ${item.displayName}`}
                  keyboardType="decimal-pad"
                  value={correction.value}
                  onChangeText={(value) => props.onCorrectionInputChange(item.lotId, value)}
                  style={styles.correctionInput}
                />
                <Text style={styles.note}>{item.unit === "piece" ? "×" : item.unit}</Text>
                <SmallButton
                  label={`Set actual remaining quantity for ${item.displayName}`}
                  text="Set"
                  disabled={props.busy || !correction.canSubmit}
                  onPress={() => props.onApplyCorrection(item, correction.correctedRemaining)}
                />
              </View>
            </View>
          );
        })}
        {matchingLots.length > visiblePantryCount ? (
          <Button
            label={`Show more pantry lots (${matchingLots.length - visiblePantryCount} remaining)`}
            secondary
            onPress={() => setVisiblePantryCount((count) => count + 5)}
          />
        ) : null}

        {props.canUndo ? <Button label="Undo last action" secondary onPress={props.onUndoLast} disabled={props.busy} /> : null}
        {props.pending > 0 ? (
          <Button
            label={`Retry queued changes · ${props.pending}`}
            secondary
            onPress={props.onRetryQueuedChanges}
            disabled={props.busy}
          />
        ) : null}
        <Button
          label={props.busy ? "Syncing household…" : "Sync household"}
          secondary
          onPress={props.onSyncHousehold}
          disabled={props.busy}
        />
        <Text testID="runtime-status" style={styles.runtime}>
          {runtimeStatus(props.schema, props.pending, props.failedQueued)}
        </Text>
      </ScrollView>
    </View>
  );
}
