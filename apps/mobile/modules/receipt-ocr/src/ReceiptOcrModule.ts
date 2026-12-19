import { Platform } from 'react-native';
import { requireOptionalNativeModule, type NativeModule } from 'expo';
import type { NativeReceiptOcrResult } from './ReceiptOcr.types';

type ReceiptOcrNativeModule = NativeModule & {
  recognizePrivateLabelAsync?(uri: string, region: number[]): Promise<{ label: string | null }>;
  recognizePrivateImageAsync(uri: string): Promise<NativeReceiptOcrResult>;
};

// Keep unsupported platforms and JS-only tests importable.
export async function recognizePrivateReceiptImage(uri: string): Promise<NativeReceiptOcrResult> {
  if (Platform.OS !== 'android') throw new Error('Local receipt recognition requires Android');
  const native = requireOptionalNativeModule<ReceiptOcrNativeModule>('ReceiptOcr');
  if (!native) throw new Error('Local receipt recognition is unavailable in this Android build');
  return native.recognizePrivateImageAsync(uri);
}

export async function recognizePrivateReceiptLabel(uri: string, region: number[]): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  const native = requireOptionalNativeModule<ReceiptOcrNativeModule>('ReceiptOcr');
  if (!native?.recognizePrivateLabelAsync) return null;
  return (await native.recognizePrivateLabelAsync(uri, region)).label;
}
