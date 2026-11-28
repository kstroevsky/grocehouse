import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import { BackHandler, Text, View } from "react-native";
import { Button } from "./appControls";
import { styles } from "./appStyles";

export interface ScannedBarcode {
  value: string;
  barcodeType?: "upc_e";
}

export function BarcodeScanner(props: {
  active: boolean;
  onClose(): void;
  onScanned(barcode: ScannedBarcode): void | Promise<void>;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [permissionDenied, setPermissionDenied] = useState(false);
  const scanLockedRef = useRef(false);
  const lastScannedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!props.active) {
      setPermissionDenied(false);
      scanLockedRef.current = false;
      lastScannedRef.current = null;
      return;
    }

    let mounted = true;
    const ensurePermission = async () => {
      const currentPermission = permission?.granted ? permission : await requestPermission();
      if (!mounted) return;
      setPermissionDenied(!currentPermission.granted);
    };
    void ensurePermission();

    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      props.onClose();
      return true;
    });
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, [permission, props.active, props.onClose, requestPermission]);

  function handleBarcodeScanned(result: BarcodeScanningResult) {
    const value = result.data.trim();
    if (!value || scanLockedRef.current || lastScannedRef.current === value) return;
    scanLockedRef.current = true;
    lastScannedRef.current = value;
    props.onClose();
    const barcodeType = result.type === "upc_e" ? "upc_e" as const : undefined;
    void Promise.resolve(props.onScanned({ value, ...(barcodeType ? { barcodeType } : {}) }))
      .finally(() => {
        scanLockedRef.current = false;
      });
  }

  if (!props.active) return null;

  return (
    <View style={styles.scannerCard}>
      {permissionDenied ? (
        <Text accessibilityRole="alert" style={styles.error}>
          Camera permission is required to scan a barcode.
        </Text>
      ) : permission?.granted ? (
        <CameraView
          style={styles.cameraPreview}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["ean13", "ean8", "upc_a", "upc_e", "itf14"] }}
          onBarcodeScanned={handleBarcodeScanned}
        />
      ) : null}
      <Text style={styles.note}>Center the product barcode in the camera view.</Text>
      <Button label="Close scanner" secondary onPress={props.onClose} />
    </View>
  );
}
