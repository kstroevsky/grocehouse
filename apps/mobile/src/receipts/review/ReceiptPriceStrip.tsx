import { useEffect, useState } from "react";
import { Image, Text, View } from "react-native";
import type { ReceiptLineCandidate } from "@groceries/domain";
import { styles } from "../../ui/appStyles";
import { receiptPriceLayout } from "../intake/recoveryCrop";

export function ReceiptPriceStrip({ uri, line, onReady }: { uri: string; line: Pick<ReceiptLineCandidate, "sequence" | "rawText" | "sourceRegion">; onReady?(ready: boolean): void }) {
  const [width, setWidth] = useState(0);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void Image.getSize(uri).then((value) => {
      if (active) setSize(value);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [uri]);

  const region = line.sourceRegion;
  if (!region?.price || region.page !== 0 || region.price.page !== 0) return null;
  const layout = size && width > 0 ? receiptPriceLayout(size, region, region.price, width) : undefined;
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={{ marginVertical: 8 }}>
      {failed || (width > 0 && size && !layout) ? (
        <Text style={styles.note}>Check this price on the full receipt above.</Text>
      ) : layout ? (
        <View style={[styles.recoveryCrop, { width: layout.crop.viewportWidth, height: layout.crop.viewportHeight }]}>
          <Image
            accessibilityLabel={`Receipt image for row ${line.sequence}, ${line.rawText}`}
            source={{ uri }} resizeMode="stretch" resizeMethod="resize"
            onLoad={() => onReady?.(true)}
            onError={() => { setFailed(true); onReady?.(false); }}
            style={{
              position: "absolute", left: layout.crop.imageLeft, top: layout.crop.imageTop,
              width: layout.crop.imageWidth, height: layout.crop.imageHeight,
            }}
          />
          <View pointerEvents="none" style={[layout.highlight, {
            position: "absolute", borderWidth: 2, borderRadius: 4, borderColor: "#006651",
          }]} />
        </View>
      ) : <Text style={styles.note}>Loading receipt image…</Text>}
    </View>
  );
}
