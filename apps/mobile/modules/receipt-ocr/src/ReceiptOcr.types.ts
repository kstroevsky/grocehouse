export interface NativeReceiptOcrBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface NativeReceiptOcrElement {
  id: string;
  text: string;
  bounds: NativeReceiptOcrBounds | null;
  corners: Array<{ x: number; y: number }> | null;
  confidence: number | null;
}

export interface NativeReceiptOcrLine {
  id: string;
  text: string;
  bounds: NativeReceiptOcrBounds | null;
  corners: Array<{ x: number; y: number }> | null;
  confidence: number | null;
  elements: NativeReceiptOcrElement[];
}

export interface NativeReceiptOcrResult {
  engine: 'mlkit-latin-bundled';
  imageWidth: number;
  imageHeight: number;
  rotationDegrees: number;
  coordinateSystem: 'mlkit-image-pixels';
  lines: NativeReceiptOcrLine[];
}
