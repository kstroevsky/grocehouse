import { useEffect, useRef, useState } from "react";
import { Image, Text, View } from "react-native";
import { Button, SmallButton } from "../ui/appControls";
import { styles } from "../ui/appStyles";
import type { PackagePanel } from "./packagePanel";

export function PackagePanelReview(props: {
  product: string;
  identity: string;
  busy: boolean;
  capture(source: "camera" | "gallery"): Promise<PackagePanel | null>;
  onUse(rows: PackagePanel["rows"]): void;
}) {
  const active = useRef(true);
  const owned = useRef<PackagePanel | null>(null);
  const pending = useRef(false);
  const [reading, setReading] = useState(false);
  const [panel, setPanel] = useState<PackagePanel | null>(null);
  const [visible, setVisible] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      owned.current?.release();
      owned.current = null;
    };
  }, []);
  async function capture(source: "camera" | "gallery") {
    if (pending.current || owned.current) return;
    pending.current = true;
    setReading(true);
    setMessage("");
    try {
      const result = await props.capture(source);
      if (!active.current) return result?.release();
      owned.current = result;
      setPanel(result);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (active.current) setMessage(/^(Camera permission|No private image|Choose a smaller|Include a clear)/.test(reason)
        ? reason : "Could not read the panel on this phone. Enter the values manually or try again.");
    } finally {
      pending.current = false;
      if (active.current) setReading(false);
    }
  }
  function discard() {
    owned.current?.release();
    owned.current = null;
    setPanel(null);
    setConfirmed(false);
    setVisible(false);
    setSelected([]);
  }
  if (!panel) return (
    <View>
      <Text style={styles.note}>Photograph the panel straight on. Include the per 100 g heading and nutrient names. The image stays on this phone.</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <SmallButton label="Photograph nutrition panel" text="Take photo" disabled={props.busy || reading} onPress={() => void capture("camera")} />
        <SmallButton label="Choose nutrition panel" text="Choose photo" disabled={props.busy || reading} onPress={() => void capture("gallery")} />
      </View>
      {reading ? <Text style={styles.note}>Reading on device…</Text> : null}
      {message ? <Text accessibilityRole="alert" style={styles.note}>{message}</Text> : null}
    </View>
  );
  return (
    <View>
      <Text style={styles.strong}>{props.product} · {props.identity}</Text>
      <Image onLoad={() => setVisible(true)} onError={() => {
        discard();
        setMessage("The label preview could not be displayed. Try another photo.");
      }} source={{ uri: panel.uri }} accessibilityLabel="Nutrition panel crop" resizeMode="contain"
        style={{ width: "100%", aspectRatio: panel.crop.width / panel.crop.height }} />
      <Text style={styles.note}>Read as “{panel.heading}”. Check the package, units and each decimal before selecting rows.</Text>
      {panel.adjacentHeading ? (
        <Text style={styles.note}>Check the left column. The “{panel.adjacentHeading}” column on the right is excluded.</Text>
      ) : null}
      <Button label={confirmed ? "Product and package confirmed" : "Confirm this product and package"}
        disabled={!visible || confirmed || props.busy} onPress={() => setConfirmed(true)} />
      {panel.rows.map(row => {
        const picked = selected.includes(row.key);
        const unit = row.key === "energy-kcal_100g" ? "kcal" : "g";
        return (
          <View key={row.key}>
            <Text style={styles.note}>{row.text} → {row.value} {unit} per 100 g</Text>
            <SmallButton label={`${picked ? "Remove" : "Select"} ${row.text}`} text={picked ? "Remove" : "Select"}
              disabled={!confirmed || props.busy} onPress={() => setSelected(old => picked
                ? old.filter(key => key !== row.key) : [...old, row.key])} />
          </View>
        );
      })}
      <Button label="Copy selected values to editor" disabled={props.busy || !confirmed || !selected.length}
        onPress={() => {
          props.onUse(panel.rows.filter(row => selected.includes(row.key)));
          discard();
        }} />
      <Button label="Discard panel photo" secondary onPress={discard} />
    </View>
  );
}
