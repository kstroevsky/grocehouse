import { StatusBar } from "expo-status-bar";
import { SectionList, Text, View } from "react-native";
import type { MatchingMetrics, MovementItem, PriceHistoryItem, PurchaseItem } from "../api";
import { Button } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import { euro, priceBasisLabel, quantity } from "../ui/displayFormatting";

type HistoryItem = PurchaseItem | PriceHistoryItem | MovementItem;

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
  matchingMetrics: MatchingMetrics | null;
  purchases: PurchaseItem[];
  prices: PriceHistoryItem[];
  movements: MovementItem[];
  onBack: () => void;
}) {
  const sections = [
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
            <Text accessibilityRole="header" style={styles.title}>History</Text>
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
                <View style={styles.metricRow}>
                  <Text style={styles.note}>Completed reviews · average review time</Text>
                  <Text style={styles.strong}>
                    {props.matchingMetrics.completedReviews} · {props.matchingMetrics.averageReviewDurationMs === null ? "—" : `${Math.round(props.matchingMetrics.averageReviewDurationMs / 1000)} s`}
                  </Text>
                </View>
                <Text style={styles.note}>False preselection counts only rejected automatic retailer/history matches. A zero-denominator result is not a passed gate.</Text>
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
