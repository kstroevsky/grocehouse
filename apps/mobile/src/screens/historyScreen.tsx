import { useEffect, useMemo, useState } from "react";
import { StatusBar } from "expo-status-bar";
import { SectionList, Text, TextInput, View } from "react-native";
import type {
  HouseholdStatistics,
  HouseholdStatisticsAvailableNutrition,
  HouseholdStatisticsMealCost,
  HouseholdStatisticsMealQuantity,
  HouseholdStatisticsNutrition,
  HouseholdStatisticsQuantity,
  MatchingMetrics,
  MatchingMetricsCohort,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  PurchaseItem,
  PurchaseDetail,
  PurchaseLineDetail,
  ShoppingIntent,
} from "../api";
import { fetchPurchaseDetail } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { euro, paidPriceComparisons, paidUnitPriceLabel, priceBasisLabel, quantity } from "../ui/displayFormatting";
import { purchaseTotalCheck, priceSourceCheck } from "../ui/historyChecks";
import { StatisticsOverview } from "../statistics/statisticsOverview";

type HistoryItem = PurchaseItem | PriceHistoryItem | MovementItem;
type MovementCategory = "all" | "use" | "discard" | "other";

function ReceiptEvidence({ detail }: { detail: PurchaseDetail }) {
  const evidence = detail.receiptEvidence;
  if (!evidence) return null;
  if (evidence.method === "manual") return <Text style={styles.note}>Entered manually without a receipt photo</Text>;
  const label = evidence.method === "manual-recovery" ? "Entered manually after photo recovery"
    : evidence.method === "android" ? "Scanned on Android" : "Receipt photo";
  const upload = evidence.upload;
  return (
    <View>
      <Text style={styles.note}>{label}</Text>
      {upload ? (
        <Text selectable style={styles.note}>
          Uploaded {upload.contentType === "image/png" ? "PNG" : "JPEG"} · {upload.sizeBytes} bytes · SHA-256 {upload.sha256.slice(0, 12)}…
        </Text>
      ) : <Text style={styles.note}>Upload details unavailable</Text>}
      {evidence.original ? (
        <Text selectable style={styles.note}>HEIC original · {evidence.original.sizeBytes} bytes · SHA-256 {evidence.original.sha256.slice(0, 12)}…</Text>
      ) : <Text style={styles.note}>The uploaded image may be a converted copy.</Text>}
    </View>
  );
}

function movementCategory(kind: string): Exclude<MovementCategory, "all"> {
  if (kind === "consume" || kind === "prepared_input") return "use";
  return kind === "discard" ? "discard" : "other";
}

const movementReasonLabels = {
  cooking: "Cooking",
  direct_use: "Direct use",
  spoilage: "Spoilage",
  waste: "Waste",
  other: "Other",
  prepared_dish_meal: "Prepared dish meal",
} as const;

function matchingCorrectionsPerSession(metrics: MatchingMetricsCohort): string {
  if (metrics.sessions === 0) return "Not measured";
  return `${(metrics.corrections / metrics.sessions).toFixed(1)} (${metrics.corrections}/${metrics.sessions})`;
}

function trackedReceiptEdits(metrics: MatchingMetricsCohort): number | null {
  if (metrics.lineAmountEdits === undefined || metrics.printedTotalEdits === undefined) return null;
  return metrics.corrections + metrics.lineAmountEdits + metrics.printedTotalEdits;
}

function trackedReceiptEditsPerSession(metrics: MatchingMetricsCohort): string | null {
  const edits = trackedReceiptEdits(metrics);
  if (edits === null) return null;
  if (metrics.sessions === 0) return "Not measured";
  return `${(edits / metrics.sessions).toFixed(1)} (${edits}/${metrics.sessions})`;
}

function manualProductSearchCharactersPerSession(metrics: MatchingMetricsCohort): string {
  if (metrics.sessions === 0) return "Not measured";
  return `${(metrics.manualQueryCharacters / metrics.sessions).toFixed(1)} (${metrics.manualQueryCharacters}/${metrics.sessions})`;
}

function reviewTextEntryCharactersPerSession(metrics: MatchingMetricsCohort): string | null {
  if (metrics.reviewTextEntryCharacters === undefined) return null;
  if (metrics.sessions === 0) return "Not measured";
  return `${(metrics.reviewTextEntryCharacters / metrics.sessions).toFixed(1)} (${metrics.reviewTextEntryCharacters}/${metrics.sessions})`;
}

function averageReviewDuration(metrics: MatchingMetricsCohort): string {
  if (metrics.averageReviewDurationMs === null) return "Not measured";
  return `${Math.round(metrics.averageReviewDurationMs / 1000)} s`;
}

function averageIntakeToReviewReady(metrics: MatchingMetricsCohort): string | null {
  if (metrics.averageIntakeToReviewReadyMs === undefined) return null;
  if (metrics.averageIntakeToReviewReadyMs === null) return "Not measured";
  return `${Math.round(metrics.averageIntakeToReviewReadyMs / 1000)} s`;
}

function averageIntakeToConfirmation(metrics: MatchingMetricsCohort): string | null {
  if (metrics.averageIntakeToConfirmationMs === undefined) return null;
  if (metrics.averageIntakeToConfirmationMs === null) return "Not measured";
  return `${Math.round(metrics.averageIntakeToConfirmationMs / 1000)} s`;
}

function medianTrackedInterventions(metrics: MatchingMetricsCohort): string | null {
  if (metrics.medianTrackedInterventionsPerReceipt === undefined) return null;
  if (metrics.medianTrackedInterventionsPerReceipt === null) return "Not measured";
  return Number.isInteger(metrics.medianTrackedInterventionsPerReceipt)
    ? String(metrics.medianTrackedInterventionsPerReceipt)
    : metrics.medianTrackedInterventionsPerReceipt.toFixed(1);
}

function medianReviewControlPresses(metrics: MatchingMetricsCohort): string | null {
  if (metrics.medianReviewControlPressesPerReceipt === undefined) return null;
  if (metrics.medianReviewControlPressesPerReceipt === null) return "Not measured";
  return Number.isInteger(metrics.medianReviewControlPressesPerReceipt)
    ? String(metrics.medianReviewControlPressesPerReceipt)
    : metrics.medianReviewControlPressesPerReceipt.toFixed(1);
}

function statisticQuantity(items: HouseholdStatisticsQuantity[]): string {
  if (items.length === 0) return "None recorded";
  const movementCount = items.reduce((total, item) => total + item.movementCount, 0);
  const amount = items.map((item) => quantity(item.quantity, item.unit)).join(" + ");
  return `${amount} · ${movementCount} movement${movementCount === 1 ? "" : "s"}`;
}

function statisticMeals(items: HouseholdStatisticsMealQuantity[]): string {
  if (items.length === 0) return "None recorded";
  const mealCount = items.reduce((total, item) => total + item.mealCount, 0);
  const amount = items.map((item) => quantity(item.quantity, item.unit)).join(" + ");
  return `${amount} · ${mealCount} meal${mealCount === 1 ? "" : "s"}`;
}

function statisticMealCost(summary: HouseholdStatisticsMealCost | undefined): string {
  if (!summary || summary.mealCount === 0) return "None recorded";
  const amount = summary.status === "incomplete"
    ? summary.knownMinor > 0 ? `${euro(summary.knownMinor)} known` : "Cost unavailable"
    : euro(summary.totalMinor ?? summary.knownMinor);
  const complete = `${summary.completeMealCount}/${summary.mealCount} meals complete`;
  const incomplete = summary.status === "incomplete" ? " · incomplete" : "";
  return `${amount} · ${complete}${incomplete}`;
}

function statisticNutrition(summary: HouseholdStatisticsNutrition | undefined): string {
  if (!summary || summary.mealCount === 0) return "None recorded";
  const labels: Record<string, string> = {
    energyKcal: "Energy",
    proteinG: "Protein",
    fatG: "Fat",
    carbohydrateG: "Carbs",
  };
  const order = ["energyKcal", "proteinG", "fatG", "carbohydrateG"];
  const nutrients = [...summary.nutrients].sort((left, right) => {
    const leftIndex = order.indexOf(left.key);
    const rightIndex = order.indexOf(right.key);
    if (leftIndex === -1 && rightIndex === -1) return left.key.localeCompare(right.key);
    if (leftIndex === -1) return 1;
    if (rightIndex === -1) return -1;
    return leftIndex - rightIndex;
  }).map((nutrient) => {
    const label = labels[nutrient.key] ?? nutrient.key;
    if (nutrient.status === "incomplete" && nutrient.knownValue === 0) return `${label} unavailable`;
    const amount = Number(nutrient.knownValue.toFixed(1));
    const qualifier = nutrient.status === "incomplete" ? " known" : nutrient.status === "estimated" ? " est." : "";
    return `${label} ${amount} ${nutrient.unit}${qualifier}`;
  }).join(" · ");
  const complete = `${summary.completeMealCount}/${summary.mealCount} meals complete`;
  const estimated = summary.estimatedMealCount > 0 ? ` · ${summary.estimatedMealCount} estimated` : "";
  const incomplete = summary.status === "incomplete" ? " · incomplete" : "";
  return `${nutrients || "Nutrition unavailable"} · ${complete}${estimated}${incomplete}`;
}

function statisticAvailableNutrition(summary: HouseholdStatisticsAvailableNutrition | undefined): string {
  if (!summary || summary.lotCount === 0) return "None available";
  const labels: Record<string, string> = {
    energyKcal: "Energy",
    proteinG: "Protein",
    fatG: "Fat",
    carbohydrateG: "Carbs",
  };
  const order = ["energyKcal", "proteinG", "fatG", "carbohydrateG"];
  const nutrients = [...summary.nutrients].sort((left, right) => {
    const leftIndex = order.indexOf(left.key);
    const rightIndex = order.indexOf(right.key);
    if (leftIndex === -1 && rightIndex === -1) return left.key.localeCompare(right.key);
    if (leftIndex === -1) return 1;
    if (rightIndex === -1) return -1;
    return leftIndex - rightIndex;
  }).map((nutrient) => {
    const label = labels[nutrient.key] ?? nutrient.key;
    if (nutrient.status === "incomplete" && nutrient.knownValue === 0) return `${label} unavailable`;
    const amount = Number(nutrient.knownValue.toFixed(1));
    const qualifier = nutrient.status === "incomplete" ? " known" : nutrient.status === "estimated" ? " est." : "";
    return `${label} ${amount} ${nutrient.unit}${qualifier}`;
  }).join(" · ");
  const complete = `${summary.completeLotCount}/${summary.lotCount} lots complete`;
  const estimated = summary.estimatedLotCount > 0 ? ` · ${summary.estimatedLotCount} estimated` : "";
  const incomplete = summary.status === "incomplete" ? " · incomplete" : "";
  return `${nutrients || "Nutrition unavailable"} · ${complete}${estimated}${incomplete}`;
}

function historyItemKey(item: HistoryItem): string {
  if ("receiptDraftId" in item) return `purchase:${item.id}`;
  if ("purchaseLineId" in item) return `price:${item.id}`;
  return `movement:${item.id}`;
}

function movementOccurredAtLabel(occurredAt: string): string | null {
  const date = new Date(occurredAt);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("de-DE") : null;
}

function renderConfirmedPurchaseLine(line: PurchaseLineDetail) {
  return (
    <View key={line.id} style={{ gap: 2, paddingVertical: 6 }}>
      <Text style={styles.strong}>{line.sequence}. {line.rawText}</Text>
      <Text>{euro(line.paidMinor)} · {line.role}</Text>
      {line.productName ? <Text style={styles.note}>Product · {line.productName}</Text> : null}
      {line.acquisitionQuantity !== undefined && line.acquisitionUnit
        ? <Text style={styles.note}>Recorded quantity · {quantity(line.acquisitionQuantity, line.acquisitionUnit)}</Text> : null}
      {line.packageQuantity !== undefined && line.packageUnit
        ? <Text style={styles.note}>Package · {quantity(line.packageQuantity, line.packageUnit)}</Text> : null}
    </View>
  );
}

function renderHistoryItem(
  item: HistoryItem,
  options: { onAddReplacement?: (movementId: string) => void; busy?: boolean; reversedIds: ReadonlySet<string>; linkedIds: ReadonlySet<string>; previousPriceLabels: ReadonlyMap<string, string>; selectedPurchaseId?: string | null; selectedPriceId?: string | null; purchaseDetail?: PurchaseDetail | null; purchaseDetailLoading?: boolean; purchaseDetailError?: string | null; onTogglePurchase?: (purchaseId: string) => void; onTogglePriceSource?: (priceId: string, purchaseId: string) => void; onRetryPurchase?: () => void },
) {
  if ("receiptDraftId" in item) {
    const expanded = !options.selectedPriceId && options.selectedPurchaseId === item.id;
    const expandedDetail = options.purchaseDetail?.purchase.id === item.id ? options.purchaseDetail : null;
    return (
      <View style={styles.card}>
        <Text style={styles.strong}>{item.storeName}</Text>
        <Text>{euro(item.printedTotalMinor)} · {item.lineCount} lines</Text>
        <Text style={styles.note}>Purchased · {movementOccurredAtLabel(item.purchasedAt) ?? item.purchasedAt}</Text>
        {options.onTogglePurchase ? (
          <Button label={expanded ? "Hide purchase lines" : "View purchase lines"} secondary
            onPress={() => options.onTogglePurchase?.(item.id)} />
        ) : null}
        {expanded ? (
          <View style={{ gap: 6 }}>
            {options.purchaseDetailLoading ? <Text style={styles.note}>Loading confirmed purchase lines…</Text> : null}
            {options.purchaseDetailError ? (
              <View style={{ gap: 6 }}>
                <Text style={styles.error}>Could not load purchase lines: {options.purchaseDetailError}</Text>
                <Button label="Retry purchase lines" secondary onPress={options.onRetryPurchase ?? (() => undefined)} />
              </View>
            ) : null}
            {expandedDetail && !options.purchaseDetailLoading && !options.purchaseDetailError ? (
              expandedDetail.lines.length === 0
                ? <Text style={styles.note}>No confirmed lines recorded.</Text>
                : <>
                    <ReceiptEvidence detail={expandedDetail} />
                    <Text style={styles.note}>{purchaseTotalCheck(expandedDetail)}</Text>
                    {expandedDetail.lines.map(renderConfirmedPurchaseLine)}
                  </>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  if ("purchaseLineId" in item) {
    const unitPrice = paidUnitPriceLabel(item);
    const sourceExpanded = options.selectedPriceId === item.id && options.selectedPurchaseId === item.purchaseId;
    const sourceDetail = sourceExpanded && options.purchaseDetail?.purchase.id === item.purchaseId
      ? options.purchaseDetail : null;
    const sourceLine = sourceDetail?.lines.find((line) => line.id === item.purchaseLineId);
    return (
      <View style={styles.card}>
        <View style={styles.itemHeader}>
          <View style={styles.itemText}>
            <Text style={styles.strong}>{item.displayName}</Text>
            <Text style={styles.note}>{item.storeName} · {item.rawText}</Text>
          </View>
          <Text style={styles.quantity}>{euro(item.paidMinor)}</Text>
        </View>
        <Text style={styles.note}>Basis · {priceBasisLabel(item)}</Text>
        {unitPrice ? <Text style={styles.note}>Unit price from recorded basis · {unitPrice}</Text> : null}
        {options.previousPriceLabels.get(item.id) ? <Text style={styles.note}>{options.previousPriceLabels.get(item.id)}</Text> : null}
        {item.purchaseId && options.onTogglePriceSource ? (
          <Button label={sourceExpanded ? `Hide source line for ${item.displayName}` : `View source purchase line for ${item.displayName}`}
            secondary onPress={() => options.onTogglePriceSource?.(item.id, item.purchaseId!)} />
        ) : null}
        {sourceExpanded ? (
          <View style={{ gap: 6 }}>
            {options.purchaseDetailLoading ? <Text style={styles.note}>Loading source purchase line…</Text> : null}
            {options.purchaseDetailError ? (
              <View style={{ gap: 6 }}>
                <Text style={styles.error}>Could not load source purchase line: {options.purchaseDetailError}</Text>
                <Button label="Retry source purchase line" secondary onPress={options.onRetryPurchase ?? (() => undefined)} />
              </View>
            ) : null}
            {sourceDetail && !options.purchaseDetailLoading && !options.purchaseDetailError ? (
              <View>
                <Text style={styles.note}>Source purchase · {sourceDetail.purchase.storeName} · {movementOccurredAtLabel(sourceDetail.purchase.purchasedAt) ?? sourceDetail.purchase.purchasedAt} · {euro(sourceDetail.purchase.printedTotalMinor)} total</Text>
                <ReceiptEvidence detail={sourceDetail} />
                {sourceLine ? <>
                  <Text style={styles.note}>{priceSourceCheck(item, sourceDetail, sourceLine)}</Text>
                  {renderConfirmedPurchaseLine(sourceLine)}
                </> : <Text style={styles.error}>Confirmed source line unavailable.</Text>}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  const occurredAtLabel = movementOccurredAtLabel(item.occurredAt);
  return (
    <View style={styles.card}>
      <Text style={styles.strong}>{item.kind} · {item.displayName}</Text>
      <Text>{quantity(item.quantity, item.unit)}</Text>
      {occurredAtLabel ? <Text style={styles.note}>Recorded · {occurredAtLabel}</Text> : null}
      {item.kind === "transfer" && (item.fromLocation !== undefined || item.toLocation !== undefined) ? (
        <Text style={styles.note}>Location · {item.fromLocation || "Unassigned"} → {item.toLocation || "Unassigned"}</Text>
      ) : null}
      {item.reason ? <Text style={styles.note}>Reason · {movementReasonLabels[item.reason]}</Text> : null}
      {item.linkedPreparationId ? <Text style={styles.note}>Already linked to a preparation</Text> : null}
      {item.approximate === true ? <Text style={styles.note}>Approximate quantity</Text> : null}
      {(["consume", "discard", "prepared_input"].includes(item.kind)
        && !item.reversesMovementId && !item.isReversed && !options.reversedIds.has(item.id)) ? (
        options.linkedIds.has(item.id) ? (
          <Text style={styles.note}>Replacement already requested from this movement</Text>
        ) : options.onAddReplacement ? (
          <Button
            label={`Add replacement for ${item.displayName} to Shopping`}
            secondary
            disabled={options.busy}
            onPress={() => options.onAddReplacement?.(item.id)}
          />
        ) : null
      ) : null}
    </View>
  );
}

export function HistoryScreen(props: {
  statistics?: HouseholdStatistics | null;
  statisticsLoading?: boolean;
  statisticsError?: string | null;
  currentMemberId?: string;
  pantry?: readonly PantryItem[];
  matchingMetrics: MatchingMetrics | null;
  purchases: PurchaseItem[];
  purchaseSnapshotGeneration?: number;
  olderPurchasesAvailable?: boolean;
  olderPurchasesLoading?: boolean;
  olderPurchasesError?: string | null;
  onLoadOlderPurchases?: () => void;
  initialPurchasesLoading?: boolean;
  initialPurchasesError?: string | null;
  onRetryInitialPurchases?: () => void;
  prices: PriceHistoryItem[];
  movements: MovementItem[];
  olderMovementsAvailable?: boolean;
  olderMovementsLoading?: boolean;
  olderMovementsError?: string | null;
  olderMovementsCount?: number;
  onLoadOlderMovements?: () => void;
  shoppingIntents?: readonly ShoppingIntent[];
  // Null means the complete (including resolved) source-link lookup is pending or failed.
  linkedMovementIds?: readonly string[] | null;
  replacementLinksError?: string | null;
  onRetryReplacementLinks?: () => void;
  busy?: boolean;
  message?: string | null;
  error?: string | null;
  onAddReplacement?: (movementId: string) => void;
  lotFocus?: { lotId: string; displayName: string } | null;
  focusedMovements?: MovementItem[];
  focusedMovementsLoading?: boolean;
  focusedMovementsError?: string | null;
  nextLotMovementCursor?: string;
  onLoadOlderLotMovements?: () => void;
  olderPricesAvailable?: boolean;
  olderPricesLoading?: boolean;
  olderPricesError?: string | null;
  onLoadOlderPrices?: () => void;
  initialPricesLoading?: boolean;
  initialPricesError?: string | null;
  onRetryInitialPrices?: () => void;
  onShowAllHistory?: () => void;
  statisticsOnly?: boolean;
  onBack: () => void;
}) {
  const [purchaseSearch, setPurchaseSearch] = useState("");
  const [selectedPurchaseId, setSelectedPurchaseId] = useState<string | null>(null);
  const [selectedPriceId, setSelectedPriceId] = useState<string | null>(null);
  const [purchaseDetail, setPurchaseDetail] = useState<PurchaseDetail | null>(null);
  const [purchaseDetailLoading, setPurchaseDetailLoading] = useState(false);
  const [purchaseDetailError, setPurchaseDetailError] = useState<string | null>(null);
  const [purchaseDetailAttempt, setPurchaseDetailAttempt] = useState(0);
  useEffect(() => {
    if (!selectedPurchaseId) return;
    let active = true;
    setPurchaseDetail(null);
    setPurchaseDetailLoading(true);
    setPurchaseDetailError(null);
    void fetchPurchaseDetail(selectedPurchaseId).then((detail) => {
      if (active) setPurchaseDetail(detail);
    }).catch((error: unknown) => {
      if (active) setPurchaseDetailError(error instanceof Error ? error.message : "Unable to read purchase lines.");
    }).finally(() => {
      if (active) setPurchaseDetailLoading(false);
    });
    return () => { active = false; };
  }, [selectedPurchaseId, purchaseDetailAttempt, props.purchaseSnapshotGeneration]);
  const [priceSearch, setPriceSearch] = useState("");
  const [increasesOnly, setIncreasesOnly] = useState(false);
  const { labels: previousPriceLabels, increases } = useMemo(() => paidPriceComparisons(props.prices), [props.prices]);
  const [movementSearch, setMovementSearch] = useState("");
  const [selectedMovementCategory, setSelectedMovementCategory] = useState<MovementCategory>("all");
  const normalizedPurchaseSearch = purchaseSearch.trim().toLocaleLowerCase("de-DE");
  const visiblePurchases = normalizedPurchaseSearch
    ? props.purchases.filter((item) => [item.storeName, item.purchasedAt, movementOccurredAtLabel(item.purchasedAt) ?? ""]
      .some((value) => value.toLocaleLowerCase("de-DE").includes(normalizedPurchaseSearch)))
    : props.purchases;
  const normalizedPriceSearch = priceSearch.trim().toLocaleLowerCase("de-DE");
  const visiblePrices = normalizedPriceSearch || increasesOnly
    ? props.prices.filter(item => (!increasesOnly || increases.has(item.id))
      && (!normalizedPriceSearch || [item.displayName, item.storeName, item.rawText]
        .some(value => value.toLocaleLowerCase("de-DE").includes(normalizedPriceSearch))))
    : props.prices;
  const personalMeals = props.statistics?.meals.members
    .find((member) => member.memberId === props.currentMemberId)?.quantities ?? [];
  const personalMealCost = props.statistics?.mealCost?.members
    .find((member) => member.memberId === props.currentMemberId);
  const personalNutrition = props.statistics?.nutrition?.members
    .find((member) => member.memberId === props.currentMemberId);
  const lotMovements = props.lotFocus
    ? (props.focusedMovements ?? props.movements.filter((movement) => movement.lotId === props.lotFocus?.lotId))
    : props.movements;
  const normalizedMovementSearch = movementSearch.trim().toLocaleLowerCase("de-DE");
  const visibleMovements = props.movements.filter((movement) =>
    (selectedMovementCategory === "all" || movementCategory(movement.kind) === selectedMovementCategory)
    && (!normalizedMovementSearch || [movement.displayName, movement.kind, movement.reason ?? "", movement.fromLocation ?? "", movement.toLocation ?? ""]
      .some((value) => value.toLocaleLowerCase("de-DE").includes(normalizedMovementSearch))));
  const sections = props.statisticsOnly ? [] : props.lotFocus
    ? [{ title: "Movements", data: lotMovements as HistoryItem[] }]
    : [
      { title: "Purchases", data: visiblePurchases as HistoryItem[] },
      { title: "Paid prices", data: visiblePrices as HistoryItem[] },
      { title: "Movements", data: visibleMovements as HistoryItem[] },
    ];
  const reversedIds = new Set(props.movements.map((movement) => movement.reversesMovementId)
    .filter((id): id is string => Boolean(id)));
  const linkedIds = new Set(props.linkedMovementIds === undefined
    ? (props.shoppingIntents ?? []).map((intent) => intent.sourceMovementId)
      .filter((id): id is string => Boolean(id))
    : (props.linkedMovementIds ?? []));

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <SectionList
        sections={sections}
        keyExtractor={historyItemKey}
        contentContainerStyle={styles.content}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={7}
        ListHeaderComponent={(
          <>
            <Text accessibilityRole="header" style={styles.title}>{props.statisticsOnly ? "Statistics" : "History"}</Text>
            {!props.statisticsOnly && !props.lotFocus ? (
              <View style={{ gap: 6 }}>
                <Text style={styles.note}>{props.purchases.length} household purchase{props.purchases.length === 1 ? "" : "s"} currently loaded.</Text>
                <TextInput
                  accessibilityLabel="Search loaded household purchases"
                  accessibilityHint="Filters stores and purchase dates within loaded household purchases"
                  placeholder="Search loaded purchases"
                  value={purchaseSearch}
                  onChangeText={setPurchaseSearch}
                  autoCorrect={false}
                  style={styles.productSearch}
                />
                <Text style={styles.note}>{visiblePurchases.length} of {props.purchases.length} loaded household purchases shown. Filters cover loaded records only.</Text>
                {purchaseSearch.length > 0 ? <Button label="Clear purchase search" secondary onPress={() => setPurchaseSearch("")} /> : null}
                {normalizedPurchaseSearch && visiblePurchases.length === 0 ? (
                  <Text style={styles.empty}>No loaded household purchases match this search.{props.olderPurchasesAvailable ? " Older pages may contain matches." : ""}</Text>
                ) : null}
                {props.initialPurchasesLoading ? <Text style={styles.note}>Refreshing purchase history…</Text> : null}
                {props.initialPurchasesError ? (
                  <View style={{ gap: 6 }}>
                    <Text style={styles.error}>Could not refresh purchase history: {props.initialPurchasesError}</Text>
                    {props.onRetryInitialPurchases ? <Button label="Retry purchase history" secondary onPress={props.onRetryInitialPurchases} /> : null}
                  </View>
                ) : null}
                {props.olderPurchasesAvailable && props.onLoadOlderPurchases ? (
                  <Button label="Load older purchases" secondary onPress={props.onLoadOlderPurchases} disabled={props.olderPurchasesLoading} />
                ) : null}
                {props.olderPurchasesLoading ? <Text style={styles.note}>Loading older purchases…</Text> : null}
                {props.olderPurchasesError ? <Text style={styles.error}>Could not load older purchases: {props.olderPurchasesError}</Text> : null}
              </View>
            ) : null}
            {!props.statisticsOnly && !props.lotFocus ? (
              <View style={{ gap: 6 }}>
                <TextInput
                  accessibilityLabel="Search loaded paid prices"
                  accessibilityHint="Filters product, store and original receipt text in the loaded price history"
                  placeholder="Search loaded paid prices"
                  value={priceSearch}
                  onChangeText={setPriceSearch}
                  autoCorrect={false}
                  style={styles.productSearch}
                />
                <Text style={styles.note}>{visiblePrices.length} of {props.prices.length} loaded paid prices shown. {props.prices.length > 200 ? "Older prices may remain unloaded." : "Older prices may be outside the latest 200."}</Text>
                {priceSearch.length > 0 ? <Button label="Clear price search" secondary onPress={() => setPriceSearch("")} /> : null}
                {props.prices.length > 0 || increasesOnly ? (
                  <Button label={increasesOnly ? "Show all paid prices" : "Show unit price increases"}
                    secondary onPress={() => setIncreasesOnly(!increasesOnly)} />
                ) : null}
                {increasesOnly ? (
                  <Text style={styles.note}>Compares the same product, store name and unit across loaded receipts. Conflicting prices at the same time and zero baselines are excluded.</Text>
                ) : null}
                {increasesOnly && !visiblePrices.length && !props.initialPricesLoading ? (
                  <Text style={styles.empty}>No matching unit price increases in loaded receipts.</Text>
                ) : null}
                {!increasesOnly && normalizedPriceSearch && visiblePrices.length === 0 ? <Text style={styles.empty}>No loaded paid prices match this search.</Text> : null}
                {props.initialPricesLoading ? <Text style={styles.note}>Refreshing paid price history…</Text> : null}
                {props.initialPricesError ? (
                  <View style={{ gap: 6 }}>
                    <Text style={styles.error}>Could not refresh paid price history: {props.initialPricesError}</Text>
                    {props.onRetryInitialPrices ? <Button label="Retry paid price history" secondary onPress={props.onRetryInitialPrices} /> : null}
                  </View>
                ) : null}
                {props.olderPricesAvailable && props.onLoadOlderPrices
                  ? <Button label="Load older paid prices" secondary onPress={props.onLoadOlderPrices} disabled={props.olderPricesLoading} /> : null}
                {props.olderPricesLoading ? <Text style={styles.note}>Loading older paid prices…</Text> : null}
                {props.olderPricesError ? <Text style={styles.error}>Could not load older paid prices: {props.olderPricesError}</Text> : null}
              </View>
            ) : null}
            {!props.statisticsOnly && !props.lotFocus ? (
              <View style={{ gap: 6 }}>
                <TextInput
                  accessibilityLabel="Search loaded household movements"
                  accessibilityHint="Filters product, movement type, reason and storage location within loaded household history"
                  placeholder="Search loaded movements"
                  value={movementSearch}
                  onChangeText={setMovementSearch}
                  autoCorrect={false}
                  style={styles.productSearch}
                />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {([["all", "All movements"], ["use", "Used"], ["discard", "Discarded"], ["other", "Other movements"]] as const).map(([category, label]) => (
                    <Button key={category} label={label} secondary={selectedMovementCategory !== category} onPress={() => setSelectedMovementCategory(category)} />
                  ))}
                </View>
                <Text style={styles.note}>{visibleMovements.length} of {props.movements.length} loaded household movements shown. Filters cover loaded records only.</Text>
                {movementSearch ? <Button label="Clear movement search" secondary onPress={() => setMovementSearch("")} /> : null}
                {(normalizedMovementSearch || selectedMovementCategory !== "all") && visibleMovements.length === 0
                  ? <Text style={styles.empty}>No loaded household movements match these filters.{props.olderMovementsAvailable ? " Older pages may contain matches." : ""}</Text> : null}
                <Text style={styles.note}>{props.movements.length} household movement{props.movements.length === 1 ? "" : "s"} currently loaded.</Text>
                {props.olderMovementsCount ? (
                  <Text style={styles.note}>{props.olderMovementsCount} older history movement{props.olderMovementsCount === 1 ? "" : "s"} loaded.</Text>
                ) : null}
                {props.olderMovementsLoading ? <Text style={styles.note}>Loading older movements…</Text> : null}
                {props.olderMovementsError ? <Text style={styles.error}>Could not load older movements: {props.olderMovementsError}</Text> : null}
                {props.olderMovementsAvailable && props.onLoadOlderMovements ? (
                  <Button label="Load older movements" secondary disabled={props.olderMovementsLoading} onPress={props.onLoadOlderMovements} />
                ) : null}
              </View>
            ) : null}
            {props.lotFocus && !props.statisticsOnly ? (
              <View style={{ gap: 8 }}>
                <Text style={styles.strong}>Recent movements for {props.lotFocus.displayName}</Text>
                <Text style={styles.note}>{lotMovements.length} movement{lotMovements.length === 1 ? "" : "s"} for this lot {props.focusedMovements ? "loaded from the lot ledger." : "in the loaded household history. Older records may be outside the latest 100 movements."}</Text>
                {props.focusedMovementsLoading ? <Text style={styles.note}>Loading lot movements…</Text> : null}
                {props.focusedMovementsError ? <Text style={styles.error}>Could not load lot movements: {props.focusedMovementsError}</Text> : null}
                {lotMovements.length === 0 && !props.focusedMovementsLoading && !props.focusedMovementsError
                  ? <Text style={styles.empty}>{props.focusedMovements ? "No recorded movements for this lot." : "No movements for this lot in the loaded recent history."}</Text>
                  : null}
                {props.nextLotMovementCursor && props.onLoadOlderLotMovements ? (
                  <Button label="Load older lot movements" secondary onPress={props.onLoadOlderLotMovements} disabled={props.focusedMovementsLoading} />
                ) : null}
                {props.focusedMovementsError && props.onLoadOlderLotMovements ? (
                  <Button label="Retry lot movement history" secondary onPress={props.onLoadOlderLotMovements} />
                ) : null}
                {props.onShowAllHistory ? <Button label="Show all history" secondary onPress={props.onShowAllHistory} /> : null}
              </View>
            ) : null}
            {props.message ? <Text style={styles.note}>{props.message}</Text> : null}
            {props.error ? <Text style={styles.error}>{props.error}</Text> : null}
            {!props.statisticsOnly && props.linkedMovementIds === null && !props.replacementLinksError
              ? <Text style={styles.note}>Checking existing replacement requests before offering new ones.</Text>
              : null}
            {!props.statisticsOnly && props.replacementLinksError ? (
              <View style={{ gap: 6 }}>
                <Text style={styles.error}>{props.replacementLinksError}</Text>
                {props.onRetryReplacementLinks
                  ? <Button label="Retry replacement check" secondary onPress={props.onRetryReplacementLinks} />
                  : null}
              </View>
            ) : null}
            {props.statistics || props.statisticsLoading || props.statisticsError ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>Recorded statistics</Text>
                {props.statistics ? (
                  <>
                    {props.statisticsOnly ? (
                      <StatisticsOverview
                        statistics={props.statistics}
                        pantry={props.pantry ?? []}
                        currentMemberId={props.currentMemberId}
                      />
                    ) : null}
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Receipt spend</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{euro(props.statistics.spending.receiptTotalMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Confirmed line total</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{euro(props.statistics.spending.confirmedLineTotalMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Receipt-line difference</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{euro(props.statistics.spending.receiptLineDifferenceMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Recorded purchases · confirmed lines</Text>
                      <Text style={[styles.strong, styles.metricValue]}>
                        {props.statistics.spending.purchaseCount} · {props.statistics.spending.confirmedLineCount}
                      </Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Food used</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{statisticQuantity(props.statistics.foodUse)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Food discarded</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{statisticQuantity(props.statistics.waste)}</Text>
                    </View>
                    {props.statistics.availableNutrition ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Available pantry nutrition</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticAvailableNutrition(props.statistics.availableNutrition)}</Text>
                      </View>
                    ) : null}
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Household meals</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{statisticMeals(props.statistics.meals.household)}</Text>
                    </View>
                    {props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Your meals</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticMeals(personalMeals)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.mealCost ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Household meal cost</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticMealCost(props.statistics.mealCost.household)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.mealCost && props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Your meal cost</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticMealCost(personalMealCost)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.nutrition ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Household nutrition</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticNutrition(props.statistics.nutrition.household)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.nutrition && props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={[styles.note, styles.metricLabel]}>Your nutrition</Text>
                        <Text style={[styles.strong, styles.metricValue]}>{statisticNutrition(personalNutrition)}</Text>
                      </View>
                    ) : null}
                    <Text style={styles.note}>
                      Totals use recorded household purchases, movements, current positive pantry remainder, and assigned meals. Available pantry nutrition uses product nutrition and quantity conversions for ordinary lots and immutable preparation evidence for prepared food. Meal cost and nutrition scale the immutable preparation evidence to each recorded meal. Incomplete or estimated contributions stay visible. Reversed use, discard, and meal records are excluded. Preparation use does not count as eating. The receipt-line difference can include pending lines or receipt-level adjustments.
                    </Text>
                  </>
                ) : null}
                {props.statisticsLoading ? <Text style={styles.note}>Refreshing statistics…</Text> : null}
                {props.statisticsError ? <Text style={styles.note}>Statistics refresh failed · {props.statisticsError}</Text> : null}
              </View>
            ) : null}
            {props.matchingMetrics ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>Matching quality</Text>
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>History-eligible lines</Text>
                  <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.repeatAliasEligible}</Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>History preselection hit rate</Text>
                  <Text style={[styles.strong, styles.metricValue]}>
                    {props.matchingMetrics.repeatAliasHitRate === null ? "Not measured" : `${Math.round(props.matchingMetrics.repeatAliasHitRate * 100)}% (${props.matchingMetrics.repeatAliasHits}/${props.matchingMetrics.repeatAliasEligible})`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>False preselection</Text>
                  <Text style={[styles.strong, styles.metricValue]}>
                    {props.matchingMetrics.falsePreselectionRate === null
                      ? `Not measured (${props.matchingMetrics.automaticPreselections} automatic matches)`
                      : `${Math.round(props.matchingMetrics.falsePreselectionRate * 100)}% (${props.matchingMetrics.wrongPreselections}/${props.matchingMetrics.automaticPreselections})`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>Corrections · barcode scans · online searches</Text>
                  <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.corrections} · {props.matchingMetrics.barcodeScans} · {props.matchingMetrics.externalSearches}</Text>
                </View>
                {props.matchingMetrics.lineAmountEdits !== undefined && props.matchingMetrics.printedTotalEdits !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={[styles.note, styles.metricLabel]}>Amount edits · printed-total edits</Text>
                    <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.lineAmountEdits} · {props.matchingMetrics.printedTotalEdits}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.confirmationActions !== undefined && props.matchingMetrics.recoveryPhotos !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={[styles.note, styles.metricLabel]}>Confirmation actions · recovery photos</Text>
                    <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.confirmationActions} · {props.matchingMetrics.recoveryPhotos}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.partialConfirmationActions !== undefined
                  && props.matchingMetrics.finalConfirmationActions !== undefined ? (
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Partial confirmations · final confirmations</Text>
                      <Text style={[styles.strong, styles.metricValue]}>
                        {props.matchingMetrics.partialConfirmationActions} · {props.matchingMetrics.finalConfirmationActions}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.trackedInterventions !== undefined
                  && medianTrackedInterventions(props.matchingMetrics) !== null ? (
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Tracked receipt interventions · median per receipt</Text>
                      <Text style={[styles.strong, styles.metricValue]}>
                        {props.matchingMetrics.trackedInterventions} · {medianTrackedInterventions(props.matchingMetrics)}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.reviewControlPresses !== undefined
                  && medianReviewControlPresses(props.matchingMetrics) !== null ? (
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Tracked actionable review-control presses · median per receipt</Text>
                      <Text style={[styles.strong, styles.metricValue]}>
                        {props.matchingMetrics.reviewControlPresses} · {medianReviewControlPresses(props.matchingMetrics)}
                      </Text>
                    </View>
                  ) : null}
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>Completed reviews · average review time</Text>
                  <Text style={[styles.strong, styles.metricValue]}>
                    {props.matchingMetrics.completedReviews} · {props.matchingMetrics.averageReviewDurationMs === null ? "—" : `${Math.round(props.matchingMetrics.averageReviewDurationMs / 1000)} s`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={[styles.note, styles.metricLabel]}>Manual product-search characters</Text>
                  <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.manualQueryCharacters}</Text>
                </View>
                {props.matchingMetrics.reviewTextEntryCharacters !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={[styles.note, styles.metricLabel]}>Committed receipt-review text characters</Text>
                    <Text style={[styles.strong, styles.metricValue]}>{props.matchingMetrics.reviewTextEntryCharacters}</Text>
                  </View>
                ) : null}
                {averageIntakeToReviewReady(props.matchingMetrics) !== null ? (
                  <View style={styles.metricRow}>
                    <Text style={[styles.note, styles.metricLabel]}>Average intake-to-review-ready wait</Text>
                    <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToReviewReady(props.matchingMetrics)}</Text>
                  </View>
                ) : null}
                {averageIntakeToConfirmation(props.matchingMetrics) !== null ? (
                  <View style={styles.metricRow}>
                    <Text style={[styles.note, styles.metricLabel]}>Average intake-to-confirmation time</Text>
                    <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToConfirmation(props.matchingMetrics)}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.retryActions !== undefined
                  && props.matchingMetrics.queuedReceiptRetryActions !== undefined
                  && props.matchingMetrics.recoveryPhotoDetectionRetryActions !== undefined ? (
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>User-triggered receipt retries · queued changes · package detection</Text>
                      <Text style={[styles.strong, styles.metricValue]}>
                        {props.matchingMetrics.retryActions} · {props.matchingMetrics.queuedReceiptRetryActions} · {props.matchingMetrics.recoveryPhotoDetectionRetryActions}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.retailerCohorts ? (
                  <>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · match corrections/session</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{matchingCorrectionsPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · match corrections/session</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{matchingCorrectionsPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.first) !== null
                      && trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · tracked receipt edits/session</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · tracked receipt edits/session</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · product-search characters/session</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{manualProductSearchCharactersPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · product-search characters/session</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{manualProductSearchCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.first) !== null
                      && reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · committed review text characters/session</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · committed review text characters/session</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {medianTrackedInterventions(props.matchingMetrics.retailerCohorts.first) !== null
                      && medianTrackedInterventions(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · median tracked interventions/receipt</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{medianTrackedInterventions(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · median tracked interventions/receipt</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{medianTrackedInterventions(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {medianReviewControlPresses(props.matchingMetrics.retailerCohorts.first) !== null
                      && medianReviewControlPresses(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · median actionable review-control presses/receipt</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{medianReviewControlPresses(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · median actionable review-control presses/receipt</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{medianReviewControlPresses(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · average review duration</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{averageReviewDuration(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · average review duration</Text>
                      <Text style={[styles.strong, styles.metricValue]}>{averageReviewDuration(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.first) !== null
                      && averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · average intake-to-review-ready wait</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · average intake-to-review-ready wait</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.first) !== null
                      && averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>First visit per retailer · average intake-to-confirmation time</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={[styles.note, styles.metricLabel]}>Repeat retailer visits · average intake-to-confirmation time</Text>
                            <Text style={[styles.strong, styles.metricValue]}>{averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                  </>
                ) : null}
                <Text style={styles.note}>False preselection counts only rejected automatic retailer/history matches. Retailer cohorts use the earliest matching session in each normalized retailer scope as the first visit. Match corrections cover product identity and recovery changes. Tracked receipt edits add durable amount and printed-total edits. Committed review text characters count changed amount and printed-total text saved through those durable edits. Tracked interventions count durable semantic actions for product decisions, duplicate decisions, edits, barcode scans, online searches, recovery evidence, confirmations and per-receipt package-detection retries. Initial capture/import and queued-change retry counts are reported separately. Literal tap count remains open. Product-search typing counts only recorded manual matching query characters. Other typing remains open. Review duration starts when matching metrics are initialized for the draft and ends when confirmation is recorded. Intake-to-review-ready wait starts when durable receipt intake is accepted and ends when the review draft is persisted, so queued and retry time is included when that intake later completes. Intake-to-confirmation time spans durable receipt intake acceptance through recorded confirmation. Confirmation type counts separate partial saves from actions that finish a receipt. Retry actions count explicit queued-change presses when receipt work is present and package-detection retry presses. Abandoned imports and other uninstrumented effort remain outside these counters. A zero-denominator result is not a passed gate.</Text>
              </View>
            ) : null}
          </>
        )}
        renderSectionHeader={({ section }) => (
          <Text style={styles.sectionTitle}>{section.title}</Text>
        )}
        renderItem={({ item }) => renderHistoryItem(item, {
          selectedPurchaseId,
          selectedPriceId,
          purchaseDetail,
          purchaseDetailLoading,
          purchaseDetailError,
          onTogglePurchase: (id) => {
            setSelectedPriceId(null);
            setSelectedPurchaseId((current) => current === id && !selectedPriceId ? null : id);
          },
          onTogglePriceSource: (priceId, purchaseId) => {
            setSelectedPriceId((current) => current === priceId ? null : priceId);
            setSelectedPurchaseId((current) => current === purchaseId && selectedPriceId === priceId ? null : purchaseId);
          },
          onRetryPurchase: () => setPurchaseDetailAttempt((current) => current + 1),
          onAddReplacement: props.linkedMovementIds === null
            || (props.lotFocus && !props.movements.some((movement) => movement.id === item.id))
            ? undefined : props.onAddReplacement,
          busy: props.busy,
          reversedIds,
          linkedIds,
          previousPriceLabels,
        })}
        ListFooterComponent={<Button label="Back to Kitchen" secondary onPress={props.onBack} />}
      />
    </View>
  );
}

export function StatisticsScreen(props: {
  statistics: HouseholdStatistics | null;
  statisticsLoading: boolean;
  statisticsError: string | null;
  currentMemberId: string;
  pantry: readonly PantryItem[];
  matchingMetrics: MatchingMetrics | null;
  onBack: () => void;
}) {
  return (
    <HistoryScreen
      statistics={props.statistics}
      statisticsLoading={props.statisticsLoading}
      statisticsError={props.statisticsError}
      currentMemberId={props.currentMemberId}
      pantry={props.pantry}
      matchingMetrics={props.matchingMetrics}
      purchases={[]}
      prices={[]}
      movements={[]}
      statisticsOnly
      onBack={props.onBack}
    />
  );
}
