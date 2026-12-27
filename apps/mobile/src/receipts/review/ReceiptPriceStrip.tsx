import { useEffect, useState } from "react";
import { Image, Text, View } from "react-native";
import type { ReceiptLineCandidate } from "@groceries/domain";
import { styles } from "../../ui/appStyles";
import { SmallButton } from "../../ui/appControls";
import { priceDetailLayout, receiptPriceLayout, type RecoveryCropRegion } from "../intake/recoveryCrop";

export function ReceiptPriceStrip({ uri, line, onReady, discount = false, initiallyEnlarged = false }: {
  uri: string;
  line: Pick<ReceiptLineCandidate, "sequence" | "rawText" | "sourceRegion"> & { weightRegion?: RecoveryCropRegion };
  discount?: boolean;
  initiallyEnlarged?: boolean;
  onReady?(ready: boolean): void;
}) {
  const [width, setWidth] = useState(0);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [loaded, setLoaded] = useState(false);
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
  const layout = size && width > 0 ? receiptPriceLayout(size, region, region.price, width, line.weightRegion) : undefined;
  const detail = layout && priceDetailLayout(layout.crop, region.price, width);
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={{ marginVertical: 8 }}>
      {failed || (width > 0 && size && !layout) ? (
        <Text style={styles.note}>Check this price on the full receipt above.</Text>
      ) : layout ? (
        <View style={{ gap: 6 }}>
          <View style={[styles.recoveryCrop, { width: layout.crop.viewportWidth, height: layout.crop.viewportHeight }]}>
            <Image
              accessibilityLabel={`Receipt image for row ${line.sequence}, ${line.rawText}`}
              source={{ uri }} resizeMode="stretch" resizeMethod="resize"
              onLoad={() => { setLoaded(true); onReady?.(true); }}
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
          {loaded && detail ? (
            <PriceDetail key={JSON.stringify([uri, line.sequence, region.price])} uri={uri}
              sequence={line.sequence} discount={discount} crop={layout.crop} detail={detail} initiallyEnlarged={initiallyEnlarged} />
          ) : null}
        </View>
      ) : <Text style={styles.note}>Loading receipt image…</Text>}
    </View>
  );
}

function PriceDetail({ uri, sequence, crop, detail, initiallyEnlarged, discount }: {
  discount: boolean;
  initiallyEnlarged: boolean;
  uri: string;
  sequence: number;
  crop: { imageWidth: number; imageHeight: number };
  detail: NonNullable<ReturnType<typeof priceDetailLayout>>;
}) {
  const [open, setOpen] = useState(initiallyEnlarged);
  const [failed, setFailed] = useState(false);
  const kind = discount ? "discount" : "price";
  const label = open ? `Hide enlarged ${kind}` : `Enlarge ${kind}`;
  if (failed) return <Text style={styles.note}>Could not enlarge this price. Check the original receipt.</Text>;
  return (
    <>
      <SmallButton label={`${label} for row ${sequence}`} text={label} onPress={() => setOpen(!open)} />
      {open ? (
        <View style={[styles.recoveryCrop, { width: detail.viewportWidth, height: detail.viewportHeight }]}>
          <Image accessibilityLabel={`Enlarged ${kind} for row ${sequence}`}
            source={{ uri }} resizeMode="stretch" resizeMethod="resize" onError={() => setFailed(true)}
            style={{
              position: "absolute", left: detail.left, top: detail.top,
              width: crop.imageWidth, height: crop.imageHeight, transform: [{ scale: detail.scale }],
            }} />
        </View>
      ) : null}
    </>
  );
}
