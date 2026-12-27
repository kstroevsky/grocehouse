import { Text, View } from "react-native";
import type {
  HouseholdStatistics,
  HouseholdStatisticsQuantity,
  PantryItem,
} from "../api";
import { styles } from "../ui/appStyles";
import { euro, quantity } from "../ui/displayFormatting";

type StatisticUnit = HouseholdStatisticsQuantity["unit"];

const statisticUnits: StatisticUnit[] = ["piece", "g", "ml"];
const monthNames = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function spendingMonthTitle(month: string): string {
  const [year, value] = month.split("-");
  const title = monthNames[Number(value) - 1];
  return title && year ? `${title} ${year}` : month;
}

type SpendingMonth = NonNullable<HouseholdStatistics["spending"]["monthly"]>[number];

function monthIndex(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return NaN;
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
}

function CompletedMonthComparison({ months }: { months: SpendingMonth[] }) {
  // The final server bucket was still in progress at snapshot time, even
  // if the phone has since crossed a calendar boundary while offline.
  if (months.length < 3) return null;
  const [previous, latest, open] = months.slice(-3);
  if (!previous || !latest || !open || monthIndex(latest.month) - monthIndex(previous.month) !== 1
    || monthIndex(open.month) - monthIndex(latest.month) !== 1) return null;
  if ([previous, latest].some(m => !Number.isSafeInteger(m.purchaseCount) || m.purchaseCount < 1
    || !Number.isSafeInteger(m.receiptTotalMinor) || m.receiptTotalMinor < 0)) return null;

  const change = latest.receiptTotalMinor - previous.receiptTotalMinor;
  const percent = previous.receiptTotalMinor > 0 ? Math.abs(change) * 100 / previous.receiptTotalMinor : null;
  const percentage = percent === null ? "" : percent < 0.05 ? " (less than 0.1%)"
    : ` (${percent.toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%)`;
  const count = (n: number) => `${n} receipt${n === 1 ? "" : "s"}`;
  const average = (m: SpendingMonth) => euro(Math.round(m.receiptTotalMinor / m.purchaseCount));
  return (
    <View style={styles.statisticOutcomeGroup}>
      <Text style={styles.strong}>{spendingMonthTitle(latest.month)} compared with {spendingMonthTitle(previous.month)}</Text>
      <Text style={styles.note}>{change === 0 ? "Recorded spending stayed the same."
        : `Recorded spending ${change > 0 ? "rose" : "fell"} by ${euro(Math.abs(change))}${percentage}.`}</Text>
      <Text style={styles.note}>{count(latest.purchaseCount)} · previously {count(previous.purchaseCount)}</Text>
      <Text style={styles.note}>Average receipt · {average(latest)} · previously {average(previous)}</Text>
    </View>
  );
}

function statisticUnitTitle(unit: StatisticUnit): string {
  if (unit === "piece") return "Pieces";
  if (unit === "g") return "Grams";
  return "Millilitres";
}

function wasteReasonTitle(reason: "spoilage" | "waste" | "other" | "unspecified"): string {
  if (reason === "spoilage") return "Spoiled";
  if (reason === "waste") return "Discarded as waste";
  if (reason === "other") return "Other reason";
  return "Reason not recorded";
}

function statisticOutcomeQuantity(value: number, unit: StatisticUnit): string {
  const formatted = quantity(value, unit);
  if (unit !== "piece") return formatted;
  return `${formatted.slice(0, -1)} piece${value === 1 ? "" : "s"}`;
}

function statisticBarWidth(value: number, maximum: number): `${number}%` {
  if (value <= 0 || maximum <= 0) return "0%";
  return `${Math.min(100, (value / maximum) * 100)}%`;
}

function StatisticBar(props: {
  label: string;
  displayValue: string;
  value: number;
  maximum: number;
  muted?: boolean;
}) {
  return (
    <View
      accessible
      accessibilityLabel={`${props.label}. ${props.displayValue}`}
      style={styles.statisticBar}
    >
      <View style={styles.statisticBarHeader}>
        <Text style={[styles.note, styles.statisticBarLabel]}>{props.label}</Text>
        <Text style={[styles.strong, styles.statisticBarValue]}>{props.displayValue}</Text>
      </View>
      <View style={styles.statisticBarTrack}>
        <View
          style={[
            styles.statisticBarFill,
            props.muted ? styles.statisticBarFillMuted : null,
            { width: statisticBarWidth(props.value, props.maximum) },
          ]}
        />
      </View>
    </View>
  );
}

function mealEvidenceLabel(
  completeMealCount: number,
  mealCount: number,
  status: "exact" | "estimated" | "incomplete",
  estimatedMealCount = 0,
): string {
  if (mealCount === 0) return "No meals recorded";
  const estimated = estimatedMealCount > 0 ? ` · ${estimatedMealCount} estimated` : "";
  const incomplete = status === "incomplete" ? " · incomplete" : "";
  return `${completeMealCount}/${mealCount} meals complete${estimated}${incomplete}`;
}

function localCalendarDate(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function pantryFreshnessSummary(pantry: readonly PantryItem[]) {
  const today = localCalendarDate();
  let evidenceCount = 0;
  let attentionCount = 0;

  for (const item of pantry) {
    const hasEvidence = Boolean(item.effectiveExpiry || item.freshnessAssessment);
    if (hasEvidence) evidenceCount += 1;

    const assessment = item.freshnessAssessment?.assessment;
    const expired = Boolean(item.effectiveExpiry?.date && item.effectiveExpiry.date < today);
    if (expired || assessment === "use_soon" || assessment === "spoiled") attentionCount += 1;
  }

  return {
    totalCount: pantry.length,
    evidenceCount,
    attentionCount,
    unknownCount: pantry.length - evidenceCount,
  };
}

function missingInformationPrompts(statistics: HouseholdStatistics): string[] {
  const prompts: string[] = [];
  const spendingDifference = statistics.spending.receiptLineDifferenceMinor;
  if (spendingDifference !== 0) {
    prompts.push(
      `Review receipt lines or receipt-level adjustments to explain the ${euro(Math.abs(spendingDifference))} difference.`,
    );
  }

  const availableNutrition = statistics.availableNutrition;
  const missingNutritionLots = availableNutrition?.status === "incomplete"
    ? Math.max(0, availableNutrition.lotCount - availableNutrition.completeLotCount)
    : 0;
  if (missingNutritionLots > 0) {
    prompts.push(
      `Add nutrition information for ${missingNutritionLots} pantry lot${missingNutritionLots === 1 ? "" : "s"} to improve available-food nutrition.`,
    );
  }

  const mealCost = statistics.mealCost?.household;
  const missingMealCosts = mealCost?.status === "incomplete"
    ? Math.max(0, mealCost.mealCount - mealCost.completeMealCount)
    : 0;
  if (missingMealCosts > 0) {
    prompts.push(
      `Add cost evidence for ${missingMealCosts} recorded meal${missingMealCosts === 1 ? "" : "s"} to complete household meal costs.`,
    );
  }

  const nutrition = statistics.nutrition?.household;
  const missingMealNutrition = nutrition?.status === "incomplete"
    ? Math.max(0, nutrition.mealCount - nutrition.completeMealCount)
    : 0;
  if (missingMealNutrition > 0) {
    prompts.push(
      `Add nutrition evidence for ${missingMealNutrition} recorded meal${missingMealNutrition === 1 ? "" : "s"} to complete household meal nutrition.`,
    );
  }

  return prompts;
}

export function StatisticsOverview(props: {
  statistics: HouseholdStatistics;
  pantry: readonly PantryItem[];
  currentMemberId?: string;
}) {
  const spendingMaximum = Math.max(
    props.statistics.spending.receiptTotalMinor,
    props.statistics.spending.confirmedLineTotalMinor,
    0,
  );
  const spendingDifference = props.statistics.spending.receiptLineDifferenceMinor;
  const monthlySpending = props.statistics.spending.monthly;
  const monthlyMaximum = Math.max(0, ...(monthlySpending?.map((month) => month.receiptTotalMinor) ?? []));
  const storeSpending = props.statistics.spending.stores;
  const storeMaximum = Math.max(0, ...(storeSpending?.map((store) => store.receiptTotalMinor) ?? []));
  const productSpending = props.statistics.spending.products;
  const productMaximum = Math.max(0, ...(productSpending?.map((product) => product.paidTotalMinor) ?? []));
  const outcomeUnits = statisticUnits.filter((unit) => (
    props.statistics.foodUse.some((item) => item.unit === unit)
    || props.statistics.waste.some((item) => item.unit === unit)
  ));
  const personalMealCost = props.statistics.mealCost?.members
    .find((member) => member.memberId === props.currentMemberId);
  const personalNutrition = props.statistics.nutrition?.members
    .find((member) => member.memberId === props.currentMemberId);
  const hasMealEvidence = Boolean(props.statistics.mealCost || props.statistics.nutrition);
  const informationPrompts = missingInformationPrompts(props.statistics);
  const pantryFreshness = pantryFreshnessSummary(props.pantry);
  const differenceLabel = spendingDifference === 0
    ? "Receipt and confirmed-line totals agree."
    : `Receipt evidence differs by ${euro(Math.abs(spendingDifference))}. Pending lines or receipt-level adjustments may contribute.`;

  return (
    <View style={styles.statisticsOverview}>
      <View style={styles.statisticsSummaryCard}>
        <Text style={styles.strong}>Spending at a glance</Text>
        <StatisticBar
          label="Receipt spend"
          displayValue={euro(props.statistics.spending.receiptTotalMinor)}
          value={props.statistics.spending.receiptTotalMinor}
          maximum={spendingMaximum}
        />
        <StatisticBar
          label="Confirmed line total"
          displayValue={euro(props.statistics.spending.confirmedLineTotalMinor)}
          value={props.statistics.spending.confirmedLineTotalMinor}
          maximum={spendingMaximum}
          muted
        />
        <Text
          accessibilityLabel={differenceLabel}
          style={spendingDifference === 0 ? styles.note : styles.warningText}
        >
          {differenceLabel}
        </Text>
      </View>

      {monthlySpending ? (
        <View style={styles.statisticsSummaryCard}>
          <Text style={styles.strong}>Monthly receipt spending</Text>
          <Text style={styles.note}>Last six calendar months in UTC, using purchase dates. Includes receipts with recorded printed totals.</Text>
          {props.statistics.spending.currency === "EUR" ? <CompletedMonthComparison months={monthlySpending} /> : null}
          {monthlySpending.every((month) => month.purchaseCount === 0) ? (
            <Text style={styles.note}>No recorded receipt totals in the last six UTC calendar months.</Text>
          ) : monthlySpending.map((month) => {
            const title = spendingMonthTitle(month.month);
            const difference = month.receiptLineDifferenceMinor;
            return (
              <View key={month.month} style={styles.statisticOutcomeGroup}>
                <StatisticBar
                  label={`Receipt spend · ${title}`}
                  displayValue={`${euro(month.receiptTotalMinor)} · ${month.purchaseCount} receipt${month.purchaseCount === 1 ? "" : "s"}`}
                  value={month.receiptTotalMinor}
                  maximum={monthlyMaximum}
                />
                <Text
                  style={difference === 0 ? styles.note : styles.warningText}
                  accessibilityLabel={`${title}. Confirmed lines ${euro(month.confirmedLineTotalMinor)} from ${month.confirmedLineCount} line${month.confirmedLineCount === 1 ? "" : "s"}. Receipt and line difference ${euro(difference)}.`}
                >
                  {`Confirmed lines ${euro(month.confirmedLineTotalMinor)} · Difference ${euro(difference)}`}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {storeSpending ? (
        <View style={styles.statisticsSummaryCard}>
          <Text style={styles.strong}>Receipt spending by store</Text>
          <Text style={styles.note}>Last six UTC calendar months. Stores use recorded receipt names, so spelling variants stay separate. Top five names plus any remainder.</Text>
          {storeSpending.length === 0 ? (
            <Text style={styles.note}>No receipt spending by store in the last six UTC calendar months.</Text>
          ) : storeSpending.map((store, index) => {
            const title = store.isOther ? "Other stores" : store.storeName ?? "Store not recorded";
            const difference = store.receiptLineDifferenceMinor;
            return (
              <View key={store.isOther ? "other" : `store:${store.storeName ?? index}`} style={styles.statisticOutcomeGroup}>
                <StatisticBar
                  label={title}
                  displayValue={`${euro(store.receiptTotalMinor)} · ${store.purchaseCount} receipt${store.purchaseCount === 1 ? "" : "s"}`}
                  value={store.receiptTotalMinor}
                  maximum={storeMaximum}
                />
                <Text
                  style={difference === 0 ? styles.note : styles.warningText}
                  accessibilityLabel={`${title}. Confirmed lines ${euro(store.confirmedLineTotalMinor)} from ${store.confirmedLineCount} line${store.confirmedLineCount === 1 ? "" : "s"}. Receipt and line difference ${euro(difference)}.`}
                >
                  {`Confirmed lines ${euro(store.confirmedLineTotalMinor)} · Difference ${euro(difference)}`}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {productSpending ? (
        <View style={styles.statisticsSummaryCard}>
          <Text style={styles.strong}>Confirmed-line spending by product</Text>
          <Text style={styles.note}>Last six UTC calendar months. Uses product identities saved with purchase lines. Top five products, unmatched lines and any remaining products are separate. Amounts are confirmed-line evidence, which may differ from printed receipt totals.</Text>
          {productSpending.length === 0 ? (
            <Text style={styles.note}>No confirmed purchase lines in the last six UTC calendar months.</Text>
          ) : productSpending.map((product) => {
            const title = product.isOther ? "Other products" : product.displayName ?? "Unassigned receipt lines";
            return (
              <View key={product.isOther ? "other" : `product:${product.productId ?? "unassigned"}`} style={styles.statisticOutcomeGroup}>
                <StatisticBar
                  label={title}
                  displayValue={`${euro(product.paidTotalMinor)} · ${product.lineCount} line${product.lineCount === 1 ? "" : "s"}`}
                  value={product.paidTotalMinor}
                  maximum={productMaximum}
                />
                <Text
                  style={styles.note}
                  accessibilityLabel={`${title}. ${product.purchaseCount} receipt${product.purchaseCount === 1 ? "" : "s"} with these lines.`}
                >
                  {`${product.purchaseCount} receipt${product.purchaseCount === 1 ? "" : "s"} with these lines`}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={styles.statisticsSummaryCard}>
        <Text style={styles.strong}>Food outcomes</Text>
        {outcomeUnits.length === 0 ? (
          <Text accessibilityLabel="Food outcomes. No use or discard movements recorded." style={styles.note}>
            No use or discard movements recorded.
          </Text>
        ) : outcomeUnits.map((unit) => {
          const used = props.statistics.foodUse.find((item) => item.unit === unit);
          const discarded = props.statistics.waste.find((item) => item.unit === unit);
          const usedQuantity = used?.quantity ?? 0;
          const discardedQuantity = discarded?.quantity ?? 0;
          const maximum = Math.max(usedQuantity, discardedQuantity, 0);
          const title = statisticUnitTitle(unit);
          return (
            <View key={unit} style={styles.statisticOutcomeGroup}>
              <Text style={styles.note}>{title}</Text>
              <StatisticBar
                label={`Food used · ${title}`}
                displayValue={`${statisticOutcomeQuantity(usedQuantity, unit)} · ${used?.movementCount ?? 0} movement${(used?.movementCount ?? 0) === 1 ? "" : "s"}`}
                value={usedQuantity}
                maximum={maximum}
              />
              <StatisticBar
                label={`Food discarded · ${title}`}
                displayValue={`${statisticOutcomeQuantity(discardedQuantity, unit)} · ${discarded?.movementCount ?? 0} movement${(discarded?.movementCount ?? 0) === 1 ? "" : "s"}`}
                value={discardedQuantity}
                maximum={maximum}
                muted
              />
            </View>
          );
        })}
      </View>

      {props.statistics.wasteByReason ? (
        <View style={styles.statisticsSummaryCard}>
          <Text style={styles.strong}>Why food was discarded</Text>
          {props.statistics.wasteByReason.length === 0 ? (
            <Text style={styles.note}>No discard movements recorded.</Text>
          ) : statisticUnits.map((unit) => {
            const reasons = props.statistics.wasteByReason?.filter((item) => item.unit === unit) ?? [];
            if (reasons.length === 0) return null;
            const total = props.statistics.waste.find((item) => item.unit === unit)?.quantity ?? 0;
            return (
              <View key={unit} style={styles.statisticOutcomeGroup}>
                <Text style={styles.note}>{statisticUnitTitle(unit)}</Text>
                {reasons.map((item) => (
                  <StatisticBar
                    key={item.reason}
                    label={`${wasteReasonTitle(item.reason)} · ${statisticUnitTitle(unit)}`}
                    displayValue={`${statisticOutcomeQuantity(item.quantity, unit)} · ${item.movementCount} movement${item.movementCount === 1 ? "" : "s"}`}
                    value={item.quantity}
                    maximum={total}
                    muted
                  />
                ))}
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={styles.statisticsSummaryCard}>
        <Text style={styles.strong}>Pantry freshness</Text>
        {pantryFreshness.totalCount === 0 ? (
          <Text accessibilityLabel="Pantry freshness. No pantry stock available." style={styles.note}>
            No pantry stock available.
          </Text>
        ) : (
          <>
            <StatisticBar
              label="Freshness or expiry evidence"
              displayValue={`${pantryFreshness.evidenceCount}/${pantryFreshness.totalCount} lots covered`}
              value={pantryFreshness.evidenceCount}
              maximum={pantryFreshness.totalCount}
            />
            <StatisticBar
              label="Needs attention"
              displayValue={`${pantryFreshness.attentionCount}/${pantryFreshness.totalCount} lots`}
              value={pantryFreshness.attentionCount}
              maximum={pantryFreshness.totalCount}
              muted
            />
            {pantryFreshness.unknownCount > 0 ? (
              <Text
                accessibilityLabel={`Pantry freshness evidence missing for ${pantryFreshness.unknownCount} lot${pantryFreshness.unknownCount === 1 ? "" : "s"}.`}
                style={styles.note}
              >
                {pantryFreshness.unknownCount} lot{pantryFreshness.unknownCount === 1 ? " has" : "s have"} no freshness or expiry evidence.
              </Text>
            ) : (
              <Text accessibilityLabel="Pantry freshness evidence covers every current lot." style={styles.note}>
                Freshness or expiry evidence covers every current lot.
              </Text>
            )}
          </>
        )}
      </View>

      <View style={styles.statisticsSummaryCard}>
        <Text style={styles.strong}>Meal evidence</Text>
        {!hasMealEvidence ? (
          <Text accessibilityLabel="Meal evidence. No meal cost or nutrition evidence recorded." style={styles.note}>
            No meal cost or nutrition evidence recorded.
          </Text>
        ) : null}
        {props.statistics.mealCost ? (
          <StatisticBar
            label="Household meal cost evidence"
            displayValue={mealEvidenceLabel(
              props.statistics.mealCost.household.completeMealCount,
              props.statistics.mealCost.household.mealCount,
              props.statistics.mealCost.household.status,
            )}
            value={props.statistics.mealCost.household.completeMealCount}
            maximum={props.statistics.mealCost.household.mealCount}
          />
        ) : null}
        {props.statistics.mealCost && props.currentMemberId ? (
          <StatisticBar
            label="Your meal cost evidence"
            displayValue={personalMealCost
              ? mealEvidenceLabel(
                personalMealCost.completeMealCount,
                personalMealCost.mealCount,
                personalMealCost.status,
              )
              : "No meals recorded"}
            value={personalMealCost?.completeMealCount ?? 0}
            maximum={personalMealCost?.mealCount ?? 0}
            muted
          />
        ) : null}
        {props.statistics.nutrition ? (
          <StatisticBar
            label="Household nutrition evidence"
            displayValue={mealEvidenceLabel(
              props.statistics.nutrition.household.completeMealCount,
              props.statistics.nutrition.household.mealCount,
              props.statistics.nutrition.household.status,
              props.statistics.nutrition.household.estimatedMealCount,
            )}
            value={props.statistics.nutrition.household.completeMealCount}
            maximum={props.statistics.nutrition.household.mealCount}
          />
        ) : null}
        {props.statistics.nutrition && props.currentMemberId ? (
          <StatisticBar
            label="Your nutrition evidence"
            displayValue={personalNutrition
              ? mealEvidenceLabel(
                personalNutrition.completeMealCount,
                personalNutrition.mealCount,
                personalNutrition.status,
                personalNutrition.estimatedMealCount,
              )
              : "No meals recorded"}
            value={personalNutrition?.completeMealCount ?? 0}
            maximum={personalNutrition?.mealCount ?? 0}
            muted
          />
        ) : null}
      </View>

      {informationPrompts.length > 0 ? (
        <View style={styles.statisticsSummaryCard}>
          <Text style={styles.strong}>Missing information</Text>
          {informationPrompts.map((prompt) => (
            <Text key={prompt} style={styles.note}>• {prompt}</Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
