import { render, screen } from "@testing-library/react-native";
import type { HouseholdStatistics, PantryItem } from "../../api";
import { StatisticsOverview } from "../statisticsOverview";

const currentMemberId = "member-statistics";

function statisticsFixture(): HouseholdStatistics {
  return {
    spending: {
      currency: "EUR",
      purchaseCount: 2,
      confirmedLineCount: 3,
      receiptTotalMinor: 1000,
      confirmedLineTotalMinor: 750,
      receiptLineDifferenceMinor: 250,
    },
    foodUse: [
      { unit: "piece", quantity: 2, movementCount: 1 },
      { unit: "g", quantity: 500, movementCount: 2 },
    ],
    waste: [
      { unit: "piece", quantity: 1, movementCount: 1 },
      { unit: "ml", quantity: 250, movementCount: 1 },
    ],
    wasteByReason: [
      { reason: "spoilage", unit: "piece", quantity: 1, movementCount: 1 },
      { reason: "waste", unit: "ml", quantity: 200, movementCount: 1 },
      { reason: "unspecified", unit: "ml", quantity: 50, movementCount: 1 },
    ],
    meals: {
      household: [{ unit: "piece", quantity: 3, mealCount: 3 }],
      members: [{
        memberId: currentMemberId,
        quantities: [{ unit: "piece", quantity: 1, mealCount: 1 }],
      }],
    },
    mealCost: {
      household: {
        currency: "EUR",
        mealCount: 3,
        completeMealCount: 2,
        status: "incomplete",
        knownMinor: 500,
        totalMinor: null,
      },
      members: [{
        memberId: currentMemberId,
        currency: "EUR",
        mealCount: 1,
        completeMealCount: 1,
        status: "exact",
        knownMinor: 200,
        totalMinor: 200,
      }],
    },
    nutrition: {
      household: {
        mealCount: 3,
        completeMealCount: 1,
        estimatedMealCount: 1,
        status: "incomplete",
        nutrients: [],
      },
      members: [{
        memberId: currentMemberId,
        mealCount: 1,
        completeMealCount: 0,
        estimatedMealCount: 1,
        status: "estimated",
        nutrients: [],
      }],
    },
  };
}

test("statistics overview keeps exact values and incomplete evidence visible", () => {
  render(
    <StatisticsOverview
      statistics={statisticsFixture()}
      pantry={[]}
      currentMemberId={currentMemberId}
    />,
  );

  expect(screen.getByLabelText(/^Receipt spend\. 10,00/)).toBeTruthy();
  expect(screen.getByLabelText(/^Confirmed line total\. 7,50/)).toBeTruthy();
  expect(screen.getByLabelText(/Receipt evidence differs by 2,50/)).toBeTruthy();
  expect(screen.getByLabelText("Food used · Pieces. 2 pieces · 1 movement")).toBeTruthy();
  expect(screen.getByLabelText("Food discarded · Pieces. 1 piece · 1 movement")).toBeTruthy();
  expect(screen.getByLabelText("Food used · Grams. 500 g · 2 movements")).toBeTruthy();
  expect(screen.getByLabelText("Food discarded · Grams. 0 g · 0 movements")).toBeTruthy();
  expect(screen.getByLabelText("Food used · Millilitres. 0 ml · 0 movements")).toBeTruthy();
  expect(screen.getByLabelText("Food discarded · Millilitres. 250 ml · 1 movement")).toBeTruthy();
  expect(screen.getByText("Why food was discarded")).toBeTruthy();
  expect(screen.getByLabelText("Spoiled · Pieces. 1 piece · 1 movement")).toBeTruthy();
  expect(screen.getByLabelText("Discarded as waste · Millilitres. 200 ml · 1 movement")).toBeTruthy();
  expect(screen.getByLabelText("Reason not recorded · Millilitres. 50 ml · 1 movement")).toBeTruthy();
  expect(screen.getByLabelText("Household meal cost evidence. 2/3 meals complete · incomplete")).toBeTruthy();
  expect(screen.getByLabelText("Your meal cost evidence. 1/1 meals complete")).toBeTruthy();
  expect(screen.getByLabelText("Household nutrition evidence. 1/3 meals complete · 1 estimated · incomplete")).toBeTruthy();
  expect(screen.getByLabelText("Your nutrition evidence. 0/1 meals complete · 1 estimated")).toBeTruthy();
  expect(screen.queryByLabelText(/Food outcomes total/i)).toBeNull();
});

test("waste reason breakdown handles no movements and older server responses", () => {
  const statistics = statisticsFixture();
  statistics.wasteByReason = [];
  const view = render(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText("No discard movements recorded.")).toBeTruthy();

  delete statistics.wasteByReason;
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.queryByText("Why food was discarded")).toBeNull();
});

test("monthly receipt trend shows UTC year boundaries, empty months and exact line differences", () => {
  const statistics = statisticsFixture();
  statistics.spending.monthly = [
    {
      month: "2025-12", purchaseCount: 0, confirmedLineCount: 0,
      receiptTotalMinor: 0, confirmedLineTotalMinor: 0, receiptLineDifferenceMinor: 0,
    },
    {
      month: "2026-01", purchaseCount: 2, confirmedLineCount: 3,
      receiptTotalMinor: 1000, confirmedLineTotalMinor: 750, receiptLineDifferenceMinor: 250,
    },
  ];

  render(<StatisticsOverview statistics={statistics} pantry={[]} />);

  expect(screen.getByText("Monthly receipt spending")).toBeTruthy();
  expect(screen.getByText("Last six calendar months in UTC, using purchase dates. Includes receipts with recorded printed totals.")).toBeTruthy();
  expect(screen.getByLabelText(/^Receipt spend · December 2025\. 0,00.*0 receipts$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Receipt spend · January 2026\. 10,00.*2 receipts$/)).toBeTruthy();
  expect(screen.getByLabelText(/^January 2026\. Confirmed lines 7,50.*from 3 lines\. Receipt and line difference 2,50/)).toBeTruthy();
  expect(screen.getByLabelText(/^Receipt spend\. 10,00/)).toBeTruthy();
});

test("monthly trend handles empty evidence and older server responses", () => {
  const statistics = statisticsFixture();
  statistics.spending.monthly = [{
    month: "2026-12", purchaseCount: 0, confirmedLineCount: 0,
    receiptTotalMinor: 0, confirmedLineTotalMinor: 0, receiptLineDifferenceMinor: 0,
  }];
  const view = render(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText("No recorded receipt totals in the last six UTC calendar months.")).toBeTruthy();

  statistics.spending.monthly = [{
    month: "2026-12", purchaseCount: 1, confirmedLineCount: 1,
    receiptTotalMinor: 500, confirmedLineTotalMinor: 500, receiptLineDifferenceMinor: 0,
  }];
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByLabelText(/^December 2026\. Confirmed lines 5,00.*from 1 line\. /)).toBeTruthy();

  delete statistics.spending.monthly;
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.queryByText("Monthly receipt spending")).toBeNull();
});

test("spending by store distinguishes named, unknown and other groups with exact amounts", () => {
  const statistics = statisticsFixture();
  statistics.spending.stores = [
    {
      storeName: "Edeka", isOther: false, purchaseCount: 2, confirmedLineCount: 3,
      receiptTotalMinor: 1250, confirmedLineTotalMinor: 1100, receiptLineDifferenceMinor: 150,
    },
    {
      storeName: null, isOther: false, purchaseCount: 1, confirmedLineCount: 1,
      receiptTotalMinor: 500, confirmedLineTotalMinor: 500, receiptLineDifferenceMinor: 0,
    },
    {
      storeName: null, isOther: true, purchaseCount: 3, confirmedLineCount: 5,
      receiptTotalMinor: 700, confirmedLineTotalMinor: 650, receiptLineDifferenceMinor: 50,
    },
  ];
  const view = render(<StatisticsOverview statistics={statistics} pantry={[]} />);

  expect(screen.getByText("Receipt spending by store")).toBeTruthy();
  expect(screen.getByLabelText(/^Edeka\. 12,50.*2 receipts$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Store not recorded\. 5,00.*1 receipt$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Other stores\. 7,00.*3 receipts$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Edeka\. Confirmed lines 11,00.*from 3 lines\. Receipt and line difference 1,50/)).toBeTruthy();

  statistics.spending.stores = [];
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText("No receipt spending by store in the last six UTC calendar months.")).toBeTruthy();

  delete statistics.spending.stores;
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.queryByText("Receipt spending by store")).toBeNull();
});

test("spending by confirmed product distinguishes mapped, unassigned and remainder lines", () => {
  const statistics = statisticsFixture();
  statistics.spending.products = [
    { productId: "coffee", displayName: "Coffee", isOther: false, purchaseCount: 2, lineCount: 3, paidTotalMinor: 1250 },
    { productId: null, displayName: null, isOther: false, purchaseCount: 1, lineCount: 2, paidTotalMinor: 400 },
    { productId: null, displayName: null, isOther: true, purchaseCount: 2, lineCount: 4, paidTotalMinor: 650 },
  ];
  const view = render(<StatisticsOverview statistics={statistics} pantry={[]} />);

  expect(screen.getByText("Confirmed-line spending by product")).toBeTruthy();
  expect(screen.getByLabelText(/^Coffee\. 12,50.*3 lines$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Unassigned receipt lines\. 4,00.*2 lines$/)).toBeTruthy();
  expect(screen.getByLabelText(/^Other products\. 6,50.*4 lines$/)).toBeTruthy();
  expect(screen.getByLabelText("Coffee. 2 receipts with these lines.")).toBeTruthy();
  expect(screen.getByLabelText("Unassigned receipt lines. 1 receipt with these lines.")).toBeTruthy();

  statistics.spending.products = [];
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText("No confirmed purchase lines in the last six UTC calendar months.")).toBeTruthy();

  delete statistics.spending.products;
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.queryByText("Confirmed-line spending by product")).toBeNull();
});

test("statistics overview requests missing information without replacing partial results", () => {
  const statistics = statisticsFixture();
  statistics.availableNutrition = {
    lotCount: 3,
    completeLotCount: 2,
    estimatedLotCount: 1,
    status: "incomplete",
    nutrients: [],
  };

  render(
    <StatisticsOverview
      statistics={statistics}
      pantry={[]}
      currentMemberId={currentMemberId}
    />,
  );

  expect(screen.getByText("Missing information")).toBeTruthy();
  expect(screen.getByText(/Review receipt lines or receipt-level adjustments to explain the 2,50/)).toBeTruthy();
  expect(screen.getByText("• Add nutrition information for 1 pantry lot to improve available-food nutrition.")).toBeTruthy();
  expect(screen.getByText("• Add cost evidence for 1 recorded meal to complete household meal costs.")).toBeTruthy();
  expect(screen.getByText("• Add nutrition evidence for 2 recorded meals to complete household meal nutrition.")).toBeTruthy();
  expect(screen.getByLabelText("Household meal cost evidence. 2/3 meals complete · incomplete")).toBeTruthy();
});

test("statistics overview has explicit zero states without invented completeness", () => {
  const statistics = statisticsFixture();
  statistics.spending = {
    currency: "EUR",
    purchaseCount: 0,
    confirmedLineCount: 0,
    receiptTotalMinor: 0,
    confirmedLineTotalMinor: 0,
    receiptLineDifferenceMinor: 0,
  };
  statistics.foodUse = [];
  statistics.waste = [];
  statistics.meals = { household: [], members: [] };
  delete statistics.mealCost;
  delete statistics.nutrition;

  render(
    <StatisticsOverview
      statistics={statistics}
      pantry={[]}
      currentMemberId={currentMemberId}
    />,
  );

  expect(screen.getByLabelText(/^Receipt spend\. 0,00/)).toBeTruthy();
  expect(screen.getByLabelText(/^Confirmed line total\. 0,00/)).toBeTruthy();
  expect(screen.getByLabelText("Receipt and confirmed-line totals agree.")).toBeTruthy();
  expect(screen.getByLabelText("Food outcomes. No use or discard movements recorded.")).toBeTruthy();
  expect(screen.getByLabelText("Meal evidence. No meal cost or nutrition evidence recorded.")).toBeTruthy();
  expect(screen.queryByText(/0\/0 meals complete/)).toBeNull();
  expect(screen.queryByText("Missing information")).toBeNull();
});

test("statistics overview keeps personal no-meal evidence explicit", () => {
  const statistics = statisticsFixture();
  if (statistics.mealCost) statistics.mealCost.members = [];
  if (statistics.nutrition) statistics.nutrition.members = [];

  render(
    <StatisticsOverview
      statistics={statistics}
      pantry={[]}
      currentMemberId={currentMemberId}
    />,
  );

  expect(screen.getByLabelText("Your meal cost evidence. No meals recorded")).toBeTruthy();
  expect(screen.getByLabelText("Your nutrition evidence. No meals recorded")).toBeTruthy();
});

test("statistics overview keeps pantry freshness coverage and attention evidence explicit", () => {
  const pantry: PantryItem[] = [
    {
      lotId: "lot-expired",
      productId: "product-expired",
      displayName: "Expired example",
      remaining: 1,
      acquired: 1,
      unit: "piece",
      effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] },
    },
    {
      lotId: "lot-use-soon",
      productId: "product-use-soon",
      displayName: "Use soon example",
      remaining: 1,
      acquired: 1,
      unit: "piece",
      freshnessAssessment: {
        assessment: "use_soon",
        assessedAt: "2026-12-01T10:00:00.000Z",
      },
    },
    {
      lotId: "lot-unknown",
      productId: "product-unknown",
      displayName: "Unknown example",
      remaining: 1,
      acquired: 1,
      unit: "piece",
    },
  ];

  render(
    <StatisticsOverview
      statistics={statisticsFixture()}
      pantry={pantry}
      currentMemberId={currentMemberId}
    />,
  );

  expect(screen.getByText("Pantry freshness")).toBeTruthy();
  expect(screen.getByLabelText("Freshness or expiry evidence. 2/3 lots covered")).toBeTruthy();
  expect(screen.getByLabelText("Needs attention. 2/3 lots")).toBeTruthy();
  expect(screen.getByLabelText("Pantry freshness evidence missing for 1 lot.")).toBeTruthy();
});

test("compares the two finished UTC months, including year rollover and receipt averages", () => {
  const statistics = statisticsFixture();
  const month = (month: string, purchaseCount: number, receiptTotalMinor: number) => ({
    month, purchaseCount, receiptTotalMinor, confirmedLineCount: purchaseCount,
    confirmedLineTotalMinor: receiptTotalMinor, receiptLineDifferenceMinor: 0,
  });
  const december = month("2025-12", 2, 3000);
  const january = month("2026-01", 3, 3600);
  const february = month("2026-02", 1, 150);
  statistics.spending.monthly = [december, january, february];
  const view = render(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText("January 2026 compared with December 2025")).toBeTruthy();
  expect(screen.getByText(/Recorded spending rose by 6,00.*20,0%/)).toBeTruthy();
  expect(screen.getByText(/Average receipt · 12,00.*previously 15,00/)).toBeTruthy();
  expect(screen.getByText(/3 receipts · previously 2 receipts/)).toBeTruthy();
  statistics.spending.monthly = [month("2025-12", 1, 0), january, february];
  view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
  expect(screen.getByText(/Recorded spending rose by 36,00/).props.children).not.toContain("%");
  for (const older of [month("2025-12", 0, 0), month("2025-11", 1, 3000)]) {
    statistics.spending.monthly = [older, january, february];
    view.rerender(<StatisticsOverview statistics={statistics} pantry={[]} />);
    expect(screen.queryByText(/compared with/)).toBeNull();
  }
});
