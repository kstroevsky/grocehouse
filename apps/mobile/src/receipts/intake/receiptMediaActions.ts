import type { ManualRecoveryCheck, PendingRecoveryUpload, ReceiptImageAsset } from "./receiptIntakeWorkflow";

import type { ManualReceiptEvidence } from "../../offline/outbox";

interface ReceiptMediaPickerResult {
  canceled: boolean;
  assets?: ReceiptImageAsset[] | null;
}

interface ReceiptMediaIntake {
  startReceiptSession(asset: ReceiptImageAsset): Promise<void>;
  restoreReceiptSource(asset: ReceiptImageAsset): Promise<void>;
  enqueueRecoveryUpload(asset: ReceiptImageAsset): Promise<void>;
  submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<void>;
  analyzeReceipt(purchaseDay?: string): Promise<void>;
  submitManualPurchase(evidence: ManualReceiptEvidence): Promise<void>;
  retryManualPurchase(): Promise<void>;
  checkManualRecovery(): Promise<ManualRecoveryCheck | null>;
}

export interface ReceiptMediaActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  hasDraft(): boolean;
  requestCameraPermission(): Promise<{ granted: boolean }>;
  chooseImage(): Promise<ReceiptMediaPickerResult>;
  takeImage(): Promise<ReceiptMediaPickerResult>;
  intake: ReceiptMediaIntake;
}

export function createReceiptMediaActions(runtime: ReceiptMediaActionsRuntime) {
  async function chooseReceipt(): Promise<boolean> {
    return runtime.runBusy(async () => {
      const result = await runtime.chooseImage();
      if (result.canceled || !result.assets?.[0]) return;
      await runtime.intake.startReceiptSession(result.assets[0]);
    });
  }

  async function takeReceipt(): Promise<boolean> {
    return runtime.runBusy(async () => {
      const permission = await runtime.requestCameraPermission();
      if (!permission.granted) throw new Error("Camera permission is required to take a receipt photo.");
      const result = await runtime.takeImage();
      if (result.canceled || !result.assets?.[0]) return;
      await runtime.intake.startReceiptSession(result.assets[0]);
    });
  }

  async function chooseReceiptReplacement(): Promise<boolean> {
    return runtime.runBusy(async () => {
      const result = await runtime.chooseImage();
      if (result.canceled || !result.assets?.[0]) return;
      await runtime.intake.restoreReceiptSource(result.assets[0]);
    });
  }

  async function submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<boolean> {
    return runtime.runBusy(() => runtime.intake.submitRecoveryUpload(upload));
  }

  async function chooseRecoveryPhoto(): Promise<boolean> {
    if (!runtime.hasDraft()) return false;
    return runtime.runBusy(async () => {
      const result = await runtime.chooseImage();
      if (result.canceled || !result.assets?.[0]) return;
      await runtime.intake.enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function takeRecoveryPhoto(): Promise<boolean> {
    if (!runtime.hasDraft()) return false;
    return runtime.runBusy(async () => {
      const permission = await runtime.requestCameraPermission();
      if (!permission.granted) throw new Error("Camera permission is required to take a package photo.");
      const result = await runtime.takeImage();
      if (result.canceled || !result.assets?.[0]) return;
      await runtime.intake.enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function analyzeReceipt(purchaseDay?: string): Promise<boolean> {
    return runtime.runBusy(() => runtime.intake.analyzeReceipt(purchaseDay));
  }

  return {
    chooseReceipt,
    takeReceipt,
    chooseReceiptReplacement,
    submitRecoveryUpload,
    chooseRecoveryPhoto,
    takeRecoveryPhoto,
    analyzeReceipt,
    submitManualPurchase: (evidence: ManualReceiptEvidence) => runtime.runBusy(() => runtime.intake.submitManualPurchase(evidence)),
    retryManualPurchase: () => runtime.runBusy(() => runtime.intake.retryManualPurchase()),
    checkManualRecovery: async (): Promise<ManualRecoveryCheck | null> => {
      let available: ManualRecoveryCheck | null = null;
      const completed = await runtime.runBusy(async () => { available = await runtime.intake.checkManualRecovery(); });
      return completed ? available : null;
    },
  };
}
