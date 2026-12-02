import { StatusBar } from "expo-status-bar";
import { SectionList, Text, View } from "react-native";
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
} from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { euro, priceBasisLabel, quantity } from "../ui/displayFormatting";
import { StatisticsOverview } from "../statistics/statisticsOverview";

type HistoryItem = PurchaseItem | PriceHistoryItem | MovementItem;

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

function renderHistoryItem(item: HistoryItem) {
  if ("receiptDraftId" in item) {
    return (
      <View style={styles.card}>
        <Text style={styles.strong}>{item.storeName}</Text>
        <Text>{euro(item.printedTotalMinor)} · {item.lineCount} lines</Text>
      </View>
    );
  }

  if ("purchaseLineId" in item) {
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
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <Text style={styles.strong}>{item.kind} · {item.displayName}</Text>
      <Text>{quantity(item.quantity, item.unit)}</Text>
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
  prices: PriceHistoryItem[];
  movements: MovementItem[];
  statisticsOnly?: boolean;
  onBack: () => void;
}) {
  const personalMeals = props.statistics?.meals.members
    .find((member) => member.memberId === props.currentMemberId)?.quantities ?? [];
  const personalMealCost = props.statistics?.mealCost?.members
    .find((member) => member.memberId === props.currentMemberId);
  const personalNutrition = props.statistics?.nutrition?.members
    .find((member) => member.memberId === props.currentMemberId);
  const sections = props.statisticsOnly ? [] : [
    { title: "Purchases", data: props.purchases as HistoryItem[] },
    { title: "Paid prices", data: props.prices as HistoryItem[] },
    { title: "Movements", data: props.movements as HistoryItem[] },
  ];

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
                      <Text style={styles.note}>Receipt spend</Text>
                      <Text style={styles.strong}>{euro(props.statistics.spending.receiptTotalMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Confirmed line total</Text>
                      <Text style={styles.strong}>{euro(props.statistics.spending.confirmedLineTotalMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Receipt-line difference</Text>
                      <Text style={styles.strong}>{euro(props.statistics.spending.receiptLineDifferenceMinor)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Recorded purchases · confirmed lines</Text>
                      <Text style={styles.strong}>
                        {props.statistics.spending.purchaseCount} · {props.statistics.spending.confirmedLineCount}
                      </Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Food used</Text>
                      <Text style={styles.strong}>{statisticQuantity(props.statistics.foodUse)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Food discarded</Text>
                      <Text style={styles.strong}>{statisticQuantity(props.statistics.waste)}</Text>
                    </View>
                    {props.statistics.availableNutrition ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Available pantry nutrition</Text>
                        <Text style={styles.strong}>{statisticAvailableNutrition(props.statistics.availableNutrition)}</Text>
                      </View>
                    ) : null}
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Household meals</Text>
                      <Text style={styles.strong}>{statisticMeals(props.statistics.meals.household)}</Text>
                    </View>
                    {props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Your meals</Text>
                        <Text style={styles.strong}>{statisticMeals(personalMeals)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.mealCost ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Household meal cost</Text>
                        <Text style={styles.strong}>{statisticMealCost(props.statistics.mealCost.household)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.mealCost && props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Your meal cost</Text>
                        <Text style={styles.strong}>{statisticMealCost(personalMealCost)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.nutrition ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Household nutrition</Text>
                        <Text style={styles.strong}>{statisticNutrition(props.statistics.nutrition.household)}</Text>
                      </View>
                    ) : null}
                    {props.statistics.nutrition && props.currentMemberId ? (
                      <View style={styles.metricRow}>
                        <Text style={styles.note}>Your nutrition</Text>
                        <Text style={styles.strong}>{statisticNutrition(personalNutrition)}</Text>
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
                  <Text style={styles.note}>History-eligible lines</Text>
                  <Text style={styles.strong}>{props.matchingMetrics.repeatAliasEligible}</Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.note}>History preselection hit rate</Text>
                  <Text style={styles.strong}>
                    {props.matchingMetrics.repeatAliasHitRate === null ? "Not measured" : `${Math.round(props.matchingMetrics.repeatAliasHitRate * 100)}% (${props.matchingMetrics.repeatAliasHits}/${props.matchingMetrics.repeatAliasEligible})`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.note}>False preselection</Text>
                  <Text style={styles.strong}>
                    {props.matchingMetrics.falsePreselectionRate === null
                      ? `Not measured (${props.matchingMetrics.automaticPreselections} automatic matches)`
                      : `${Math.round(props.matchingMetrics.falsePreselectionRate * 100)}% (${props.matchingMetrics.wrongPreselections}/${props.matchingMetrics.automaticPreselections})`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.note}>Corrections · barcode scans · online searches</Text>
                  <Text style={styles.strong}>{props.matchingMetrics.corrections} · {props.matchingMetrics.barcodeScans} · {props.matchingMetrics.externalSearches}</Text>
                </View>
                {props.matchingMetrics.lineAmountEdits !== undefined && props.matchingMetrics.printedTotalEdits !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={styles.note}>Amount edits · printed-total edits</Text>
                    <Text style={styles.strong}>{props.matchingMetrics.lineAmountEdits} · {props.matchingMetrics.printedTotalEdits}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.confirmationActions !== undefined && props.matchingMetrics.recoveryPhotos !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={styles.note}>Confirmation actions · recovery photos</Text>
                    <Text style={styles.strong}>{props.matchingMetrics.confirmationActions} · {props.matchingMetrics.recoveryPhotos}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.partialConfirmationActions !== undefined
                  && props.matchingMetrics.finalConfirmationActions !== undefined ? (
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Partial confirmations · final confirmations</Text>
                      <Text style={styles.strong}>
                        {props.matchingMetrics.partialConfirmationActions} · {props.matchingMetrics.finalConfirmationActions}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.trackedInterventions !== undefined
                  && medianTrackedInterventions(props.matchingMetrics) !== null ? (
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Tracked receipt interventions · median per receipt</Text>
                      <Text style={styles.strong}>
                        {props.matchingMetrics.trackedInterventions} · {medianTrackedInterventions(props.matchingMetrics)}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.reviewControlPresses !== undefined
                  && medianReviewControlPresses(props.matchingMetrics) !== null ? (
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Tracked actionable review-control presses · median per receipt</Text>
                      <Text style={styles.strong}>
                        {props.matchingMetrics.reviewControlPresses} · {medianReviewControlPresses(props.matchingMetrics)}
                      </Text>
                    </View>
                  ) : null}
                <View style={styles.metricRow}>
                  <Text style={styles.note}>Completed reviews · average review time</Text>
                  <Text style={styles.strong}>
                    {props.matchingMetrics.completedReviews} · {props.matchingMetrics.averageReviewDurationMs === null ? "—" : `${Math.round(props.matchingMetrics.averageReviewDurationMs / 1000)} s`}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.note}>Manual product-search characters</Text>
                  <Text style={styles.strong}>{props.matchingMetrics.manualQueryCharacters}</Text>
                </View>
                {props.matchingMetrics.reviewTextEntryCharacters !== undefined ? (
                  <View style={styles.metricRow}>
                    <Text style={styles.note}>Committed receipt-review text characters</Text>
                    <Text style={styles.strong}>{props.matchingMetrics.reviewTextEntryCharacters}</Text>
                  </View>
                ) : null}
                {averageIntakeToReviewReady(props.matchingMetrics) !== null ? (
                  <View style={styles.metricRow}>
                    <Text style={styles.note}>Average intake-to-review-ready wait</Text>
                    <Text style={styles.strong}>{averageIntakeToReviewReady(props.matchingMetrics)}</Text>
                  </View>
                ) : null}
                {averageIntakeToConfirmation(props.matchingMetrics) !== null ? (
                  <View style={styles.metricRow}>
                    <Text style={styles.note}>Average intake-to-confirmation time</Text>
                    <Text style={styles.strong}>{averageIntakeToConfirmation(props.matchingMetrics)}</Text>
                  </View>
                ) : null}
                {props.matchingMetrics.retryActions !== undefined
                  && props.matchingMetrics.queuedReceiptRetryActions !== undefined
                  && props.matchingMetrics.recoveryPhotoDetectionRetryActions !== undefined ? (
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>User-triggered receipt retries · queued changes · package detection</Text>
                      <Text style={styles.strong}>
                        {props.matchingMetrics.retryActions} · {props.matchingMetrics.queuedReceiptRetryActions} · {props.matchingMetrics.recoveryPhotoDetectionRetryActions}
                      </Text>
                    </View>
                  ) : null}
                {props.matchingMetrics.retailerCohorts ? (
                  <>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>First visit per retailer · match corrections/session</Text>
                      <Text style={styles.strong}>{matchingCorrectionsPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Repeat retailer visits · match corrections/session</Text>
                      <Text style={styles.strong}>{matchingCorrectionsPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.first) !== null
                      && trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · tracked receipt edits/session</Text>
                            <Text style={styles.strong}>{trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · tracked receipt edits/session</Text>
                            <Text style={styles.strong}>{trackedReceiptEditsPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>First visit per retailer · product-search characters/session</Text>
                      <Text style={styles.strong}>{manualProductSearchCharactersPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Repeat retailer visits · product-search characters/session</Text>
                      <Text style={styles.strong}>{manualProductSearchCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.first) !== null
                      && reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · committed review text characters/session</Text>
                            <Text style={styles.strong}>{reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · committed review text characters/session</Text>
                            <Text style={styles.strong}>{reviewTextEntryCharactersPerSession(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {medianTrackedInterventions(props.matchingMetrics.retailerCohorts.first) !== null
                      && medianTrackedInterventions(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · median tracked interventions/receipt</Text>
                            <Text style={styles.strong}>{medianTrackedInterventions(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · median tracked interventions/receipt</Text>
                            <Text style={styles.strong}>{medianTrackedInterventions(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {medianReviewControlPresses(props.matchingMetrics.retailerCohorts.first) !== null
                      && medianReviewControlPresses(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · median actionable review-control presses/receipt</Text>
                            <Text style={styles.strong}>{medianReviewControlPresses(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · median actionable review-control presses/receipt</Text>
                            <Text style={styles.strong}>{medianReviewControlPresses(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>First visit per retailer · average review duration</Text>
                      <Text style={styles.strong}>{averageReviewDuration(props.matchingMetrics.retailerCohorts.first)}</Text>
                    </View>
                    <View style={styles.metricRow}>
                      <Text style={styles.note}>Repeat retailer visits · average review duration</Text>
                      <Text style={styles.strong}>{averageReviewDuration(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                    </View>
                    {averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.first) !== null
                      && averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · average intake-to-review-ready wait</Text>
                            <Text style={styles.strong}>{averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · average intake-to-review-ready wait</Text>
                            <Text style={styles.strong}>{averageIntakeToReviewReady(props.matchingMetrics.retailerCohorts.repeat)}</Text>
                          </View>
                        </>
                      ) : null}
                    {averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.first) !== null
                      && averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.repeat) !== null ? (
                        <>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>First visit per retailer · average intake-to-confirmation time</Text>
                            <Text style={styles.strong}>{averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.first)}</Text>
                          </View>
                          <View style={styles.metricRow}>
                            <Text style={styles.note}>Repeat retailer visits · average intake-to-confirmation time</Text>
                            <Text style={styles.strong}>{averageIntakeToConfirmation(props.matchingMetrics.retailerCohorts.repeat)}</Text>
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
        renderItem={({ item }) => renderHistoryItem(item)}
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
