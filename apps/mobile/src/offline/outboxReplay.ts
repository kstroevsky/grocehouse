import { receiptOriginalDigest } from "@groceries/contracts";
import { matchesNativeIntake } from "../receipts/intake/createNativeReceiptSubmission";
import {
  ApiRequestError,
  createShoppingIntent,
  updateShoppingIntent,
  createRecipeShoppingIntents,
  createDepletionShoppingIntent,
  resolveShoppingIntent,
  saveMinimumStockRule,
  removeMinimumStockRule,
  refreshMinimumStockSuggestions,
  fetchMinimumStockRules,
  fetchShoppingIntents,
  fetchRecurringShoppingSuggestions,

  cookRecipeVersion,
  eatPreparedDish,
  closePreparedDish,
  freezePreparedDish,
  fetchPantry,
  fetchPreparedDishes,
  applyStocktake,
  assignRecoveryCandidate,
  cancelStocktake,
  confirmDraft,
  chooseDraftLineSearchProduct,
  correctStock,
  createImageDraft,
  createNativeImageDraft,
  createManualReceiptDraft,
  fetchDraft,
  fetchRecoveryPhotos,
  ReceiptIntakePendingError,
  fetchReceiptIntakeStatus,
  recoverFailedReceiptIntake,
  createStocktake,
  lookupDraftLineBarcode,
  openLot,
  recordFreshnessAssessment,
  recordPrintedExpiry,
  recordReceiptReviewControlPress,
  recordReceiptRetryAction,
  rejectRecoveryCandidate,
  retryReceiptIntake,
  resolveDraftLineProduct,
  resolveDuplicateReview,
  stockAction,
  relocateLot,
  undoMovement,
  verifyReceiptPrices,
  updateDraftLineAmount,
  updateDraftLineQuantity,
  updateDraftPrintedTotal,
  updateDraftPurchaseDate,
  updateStocktakeItem,
  uploadRecoveryPhoto,
} from "../api";
import {
  dispatchOutboxOperation,
  InvalidOutboxOperationError,
  replayFailureState,
  replayOutboxRowsInOrder,
  type OutboxRecord,
  type ReplayDispatchResult,
  type ReplayTransport,
} from "./outbox";
import type { PreparedReceiptImageUpload } from "../receipts/intake/receiptSource";

interface MobileReplayTransportDependencies {
  createShoppingIntent: typeof createShoppingIntent;
  updateShoppingIntent: typeof updateShoppingIntent;
  createRecipeShoppingIntents: typeof createRecipeShoppingIntents;
  createDepletionShoppingIntent: typeof createDepletionShoppingIntent;
  resolveShoppingIntent: typeof resolveShoppingIntent;
  saveMinimumStockRule: typeof saveMinimumStockRule;
  removeMinimumStockRule: typeof removeMinimumStockRule;
  refreshMinimumStockSuggestions: typeof refreshMinimumStockSuggestions;
  fetchMinimumStockRules: typeof fetchMinimumStockRules;
  fetchShoppingIntents: typeof fetchShoppingIntents;
  fetchRecurringShoppingSuggestions: typeof fetchRecurringShoppingSuggestions;

  cookRecipeVersion: typeof cookRecipeVersion;
  eatPreparedDish: typeof eatPreparedDish;
  closePreparedDish: typeof closePreparedDish;
  freezePreparedDish: typeof freezePreparedDish;
  fetchPantry: typeof fetchPantry;
  fetchPreparedDishes: typeof fetchPreparedDishes;
  prepareReceiptUpload(source: { uri: string; originalName: string }): Promise<PreparedReceiptImageUpload>;
  receiptSourceAvailable(uri: string): boolean;
  retryAcceptedReceiptIntake(sessionId: string): Promise<unknown | null>;
  createImageDraft(args: Parameters<typeof createImageDraft>[0]): Promise<unknown>;
  createNativeImageDraft(args: Parameters<typeof createNativeImageDraft>[0]): Promise<unknown>;
  createManualReceiptDraft: typeof createManualReceiptDraft;
  fetchDraft: typeof fetchDraft;
  fetchRecoveryPhotos: typeof fetchRecoveryPhotos;
  verifyReceiptPrices: typeof verifyReceiptPrices;
  updateDraftLineQuantity: typeof updateDraftLineQuantity;
  fetchReceiptIntakeStatus: typeof fetchReceiptIntakeStatus;
  recoverFailedReceiptIntake: typeof recoverFailedReceiptIntake;
  uploadRecoveryPhoto(args: Parameters<typeof uploadRecoveryPhoto>[0]): Promise<unknown>;
}

async function retryAcceptedReceiptIntake(sessionId: string): Promise<unknown | null> {
  try {
    return await retryReceiptIntake(sessionId);
  } catch (reason) {
    if (reason instanceof ApiRequestError && reason.status === 404) return null;
    throw reason;
  }
}

async function prepareReceiptUpload(source: {
  uri: string;
  originalName: string;
}): Promise<PreparedReceiptImageUpload> {
  const receiptSource = await import("../receipts/intake/receiptSource");
  return receiptSource.prepareReceiptImageUpload(source);
}

export function createMobileReplayTransport(
  overrides: Partial<MobileReplayTransportDependencies> = {},
): ReplayTransport {
  const prepareUpload = overrides.prepareReceiptUpload ?? prepareReceiptUpload;
  const receiptSourceAvailable = overrides.receiptSourceAvailable ?? (() => true);
  const retryAcceptedIntake = overrides.retryAcceptedReceiptIntake ?? retryAcceptedReceiptIntake;
  const createReceiptDraft = overrides.createImageDraft ?? createImageDraft;
  const createNativeReceiptDraft = overrides.createNativeImageDraft ?? createNativeImageDraft;
  const uploadReceiptRecoveryPhoto = overrides.uploadRecoveryPhoto ?? uploadRecoveryPhoto;

  return {
    shoppingCommand: async (command) => {
      switch (command.action) {
        case "create": await (overrides.createShoppingIntent ?? createShoppingIntent)(command.request); break;
        case "edit": await (overrides.updateShoppingIntent ?? updateShoppingIntent)(command.intentId, command.request); break;
        case "recipe": await (overrides.createRecipeShoppingIntents ?? createRecipeShoppingIntents)(command.recipeId, command.recipeVersion, command.request); break;
        case "depletion": await (overrides.createDepletionShoppingIntent ?? createDepletionShoppingIntent)(command.movementId, command.request); break;
        case "resolve": await (overrides.resolveShoppingIntent ?? resolveShoppingIntent)(command.intentId, command.request); break;
        case "save_rule": await (overrides.saveMinimumStockRule ?? saveMinimumStockRule)(command.productId, command.request); break;
        case "remove_rule": await (overrides.removeMinimumStockRule ?? removeMinimumStockRule)(command.productId, command.request); break;
        case "refresh": await (overrides.refreshMinimumStockSuggestions ?? refreshMinimumStockSuggestions)(command.request); break;
      }
      // Rule changes also refresh derived intents with a stable server operation ID.
      if (command.action === "save_rule" || command.action === "remove_rule") {
        try {
          await (overrides.refreshMinimumStockSuggestions ?? refreshMinimumStockSuggestions)({
            operationId: `${command.request.operationId}:refresh`,
            eventAt: command.request.eventAt,
          });
        } catch (reason) {
          if (reason instanceof ApiRequestError && reason.status === 409) {
            throw new ApiRequestError("Rule change saved on server; derived refresh conflicted. Discard the failed queued change and reopen Shopping to refresh current rules.", 409);
          }
          throw new Error("Shopping change saved on server; refresh or current shopping state could not be completed", { cause: reason });
        }
      }
      try {
        const [rules, intents, recurringSuggestions] = await Promise.all([
          (overrides.fetchMinimumStockRules ?? fetchMinimumStockRules)(),
          (overrides.fetchShoppingIntents ?? fetchShoppingIntents)(),
          (overrides.fetchRecurringShoppingSuggestions ?? fetchRecurringShoppingSuggestions)(),
        ]);
        return { rules, intents, recurringSuggestions };
      } catch (reason) {
        throw new Error("Shopping change saved on server; refresh or current shopping state could not be completed", { cause: reason });
      }
    },
    preparationCommand: async (command) => {
      switch (command.action) {
        case "cook": await (overrides.cookRecipeVersion ?? cookRecipeVersion)(command.recipeId, command.recipeVersion, command.request); break;
        case "eat": await (overrides.eatPreparedDish ?? eatPreparedDish)(command.preparationId, command.request); break;
        case "close": await (overrides.closePreparedDish ?? closePreparedDish)(command.preparationId, command.request); break;
        case "freeze": await (overrides.freezePreparedDish ?? freezePreparedDish)(command.preparationId, command.request); break;
      }
      // The write response may be an earlier idempotent replay snapshot.
      try {
        const [pantry, preparedDishes] = await Promise.all([
          (overrides.fetchPantry ?? fetchPantry)(),
          (overrides.fetchPreparedDishes ?? fetchPreparedDishes)(),
        ]);
        return { pantry, preparedDishes };
      } catch (reason) {
        throw new Error("Preparation saved on server; current Kitchen and prepared dishes could not be loaded", { cause: reason });
      }
    },
    createManualReceiptDraft: async (args) => {
      const created = await (overrides.createManualReceiptDraft ?? createManualReceiptDraft)(args);
      // Idempotent creation replay returns its original snapshot. Load the
      // latest server revision before making the draft actionable.
      try {
        return await (overrides.fetchDraft ?? fetchDraft)(created.id);
      } catch (reason) {
        // Creation succeeded. Keep the same durable identity until review can be loaded.
        throw new Error("Manual purchase saved on server; review could not be loaded", { cause: reason });
      }
    },
    recoverFailedReceiptIntake: async ({ sessionId, uri, nativeSubmission, evidence }, operationId) => {
      const originalDigest = receiptOriginalDigest(uri);
      async function readIntake() {
        const intake = await (overrides.fetchReceiptIntakeStatus ?? fetchReceiptIntakeStatus)(sessionId);
        if (intake.intakeId !== sessionId) throw new Error("Recovered receipt intake identity changed");
        if (intake.originalSha256 !== originalDigest || (nativeSubmission && !matchesNativeIntake(nativeSubmission, intake))) {
          throw new InvalidOutboxOperationError("Accepted receipt differs from queued recovery evidence");
        }
        return intake;
      }

      // A retry or transferred command can arrive after another device completed the intake.
      const prior = nativeSubmission || originalDigest ? await readIntake() : undefined;
      let draftId: string;
      if (prior && prior.state !== "failed") {
        if (prior.state !== "completed" || !prior.draftId) throw new ReceiptIntakePendingError(prior);
        draftId = prior.draftId;
      } else {
        try {
          const recover = overrides.recoverFailedReceiptIntake ?? recoverFailedReceiptIntake;
          draftId = (await recover(sessionId, { ...evidence, operationId })).id;
        } catch (reason) {
          if (!(reason instanceof ApiRequestError) || reason.status !== 409) throw reason;
          const winner = await readIntake();
          if (winner.state !== "completed" || !winner.draftId) throw reason;
          draftId = winner.draftId;
        }
      }
      const draft = await (overrides.fetchDraft ?? fetchDraft)(draftId);
      if (draft.id !== draftId) throw new Error("Recovered receipt review identity changed");
      return draft;
    },
    confirmPurchase: ({ draftId, reviewRevision, productMatchRevision, lineIds, operationId, eventAt }) =>
      confirmDraft({ id: draftId, reviewRevision, productMatchRevision }, operationId, lineIds, eventAt),
    createReceiptDraft: async ({ sessionId, uri, originalName, nativeSubmission, operationId, attempts }) => {
      const originalDigest = receiptOriginalDigest(uri);
      if (attempts > 0 && (nativeSubmission || originalDigest)) {
        const intake = await (overrides.fetchReceiptIntakeStatus ?? fetchReceiptIntakeStatus)(sessionId)
          .catch((error: unknown) => {
            if (error instanceof ApiRequestError && error.status === 404) return null;
            throw error;
          });
        if (intake && (intake.intakeId !== sessionId || intake.originalSha256 !== originalDigest)) {
          throw new InvalidOutboxOperationError("Accepted receipt original differs from queued evidence");
        }
        if (intake && !nativeSubmission) {
          const accepted = await retryAcceptedIntake(sessionId);
          if (accepted) return accepted;
        }
        if (intake && nativeSubmission) {
          if (!matchesNativeIntake(nativeSubmission, intake)) {
            throw new InvalidOutboxOperationError("Accepted receipt differs from queued native evidence");
          }
          if (intake.state === "failed") throw new InvalidOutboxOperationError("Native receipt needs manual recovery");
          if (intake.state !== "completed" || !intake.draftId) throw new ReceiptIntakePendingError(intake);
          const draft = await (overrides.fetchDraft ?? fetchDraft)(intake.draftId);
          if (draft.id !== intake.draftId) throw new Error("Native receipt review identity changed");
          return draft;
        }
      }
      if (attempts > 0 && !nativeSubmission && !originalDigest) {
        const acceptedDraft = await retryAcceptedIntake(sessionId);
        if (acceptedDraft) return acceptedDraft;
      }
      if (!receiptSourceAvailable(uri) || (originalDigest && !receiptSourceAvailable(uri + ".heic"))) {
        throw new InvalidOutboxOperationError(`Retained media for queued operation ${operationId} is no longer available`);
      }
      if (nativeSubmission) {
        // The server fingerprints this immutable envelope, so an unknown
        // successful response is retried using exactly the saved evidence.
        return createNativeReceiptDraft({ uri, originalName, submission: nativeSubmission });
      }
      const prepared = await prepareUpload({ uri, originalName });
      try {
        return await createReceiptDraft({
          intakeId: sessionId,
          uri: prepared.uri,
          originalName: prepared.originalName,
          contentType: prepared.contentType,
        });
      } finally {
        prepared.release();
      }
    },
    resolveDuplicateReview: ({ draftId, action, reviewRevision, operationId, eventAt }) =>
      resolveDuplicateReview({ id: draftId, reviewRevision }, action, operationId, eventAt),
    verifyReceiptPrices: async (args) => {
      await (overrides.verifyReceiptPrices ?? verifyReceiptPrices)(args);
      try {
        // A replayed PATCH can return the snapshot from before a later edit.
        const current = await (overrides.fetchDraft ?? fetchDraft)(args.draftId);
        if (current.id !== args.draftId || current.reviewRevision <= args.reviewRevision) {
          throw new Error("Receipt review has not caught up");
        }
        return current;
      } catch (reason) {
        throw new Error("Prices saved on server. Current review could not be loaded", { cause: reason });
      }
    },
    updateDraftLineAmount: ({ draftId, lineId, paidMinor, textEntryCharacters, reviewedRole, reviewRevision, operationId, eventAt }) =>
      updateDraftLineAmount(
        { id: draftId, reviewRevision },
        lineId,
        paidMinor,
        operationId,
        eventAt,
        textEntryCharacters,
        reviewedRole,
      ),
    updateDraftLineQuantity: async (args) => {
      await (overrides.updateDraftLineQuantity ?? updateDraftLineQuantity)(args);
      try {
        const [draft, recoveryPhotos] = await Promise.all([
          (overrides.fetchDraft ?? fetchDraft)(args.draftId),
          (overrides.fetchRecoveryPhotos ?? fetchRecoveryPhotos)(args.draftId),
        ]);
        if (draft.id !== args.draftId) throw new Error("Receipt review identity changed");
        return { draft, recoveryPhotos };
      } catch (reason) {
        // The mutation committed. Retry with the same identity until reconciliation succeeds.
        throw new Error("Receipt quantity saved on server; review could not be loaded", { cause: reason });
      }
    },
    updateDraftPrintedTotal: ({ draftId, printedTotalMinor, textEntryCharacters, reviewRevision, operationId, eventAt }) =>
      updateDraftPrintedTotal(
        { id: draftId, reviewRevision },
        printedTotalMinor,
        operationId,
        eventAt,
        textEntryCharacters,
      ),
    updateDraftPurchaseDate: ({ draftId, purchasedAt, reviewRevision, operationId, eventAt }) =>
      updateDraftPurchaseDate({ id: draftId, reviewRevision }, purchasedAt, operationId, eventAt),
    resolveDraftLineProduct: ({
      draftId,
      lineId,
      action,
      productId,
      reviewRevision,
      productMatchRevision,
      operationId,
      eventAt,
    }) => resolveDraftLineProduct(
      { id: draftId, reviewRevision, productMatchRevision },
      lineId,
      action === "match" ? { action, productId: productId! } : { action },
      operationId,
      eventAt,
    ),
    lookupDraftLineBarcode: ({
      draftId,
      lineId,
      barcode,
      barcodeType,
      reviewRevision,
      productMatchRevision,
      operationId,
      eventAt,
    }) => lookupDraftLineBarcode(
      draftId,
      lineId,
      barcode,
      barcodeType,
      { operationId, eventAt, reviewRevision, productMatchRevision },
    ),
    chooseDraftLineSearchProduct: ({
      draftId,
      lineId,
      barcode,
      reviewRevision,
      productMatchRevision,
      operationId,
      eventAt,
    }) => chooseDraftLineSearchProduct(
      draftId,
      lineId,
      barcode,
      { operationId, eventAt, reviewRevision, productMatchRevision },
    ),
    uploadRecoveryPhoto: async ({ draftId, photoId, uri, originalName }) => {
      const prepared = await prepareUpload({ uri, originalName });
      try {
        return await uploadReceiptRecoveryPhoto({
          draftId,
          photoId,
          uri: prepared.uri,
          originalName: prepared.originalName,
          contentType: prepared.contentType,
        });
      } finally {
        prepared.release();
      }
    },
    assignRecoveryCandidate: ({
    draftId,
    photoId,
    candidateId,
    assignmentId,
    lineId,
    productId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
    }) => assignRecoveryCandidate({
    draftId,
    photoId,
    candidateId,
    assignmentId,
    lineId,
    productId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
    }),
    rejectRecoveryCandidate: ({
    draftId,
    photoId,
    candidateId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
    }) => rejectRecoveryCandidate({
    draftId,
    photoId,
    candidateId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
    }),
    recordReceiptRetryAction: (args) => recordReceiptRetryAction(args),
    recordReceiptReviewControlPress: (args) => recordReceiptReviewControlPress(args),
    createStocktake: ({ sessionId, locationScope }) => createStocktake({ sessionId, locationScope }),
    applyStocktake: (args) => applyStocktake(args),
    cancelStocktake: ({ sessionId }) => cancelStocktake(sessionId),
    updateStocktakeItem: (args) => updateStocktakeItem(args),
    stockAction: (args) => stockAction(args),
    relocateLot: (args) => relocateLot(args),
    correctStock: (args) => correctStock(args),
    undoMovement: ({ movementId, operationId, eventAt }) => undoMovement(movementId, operationId, eventAt),
    openLot: (args) => openLot(args),
    recordPrintedExpiry: (args) => recordPrintedExpiry(args),
    recordFreshnessAssessment: (args) => recordFreshnessAssessment(args),
  };
}

export const mobileReplayTransport: ReplayTransport = createMobileReplayTransport();

export interface OutboxReplayRuntime<Row extends OutboxRecord = OutboxRecord> {
  pendingRows(options?: { includeScheduled: boolean }): Promise<Row[]>;
  claim(operationId: string): Promise<boolean>;
  dispatch(row: Row): Promise<ReplayDispatchResult>;
  serializeLocalMutation?<T>(work: () => Promise<T>): Promise<T>;
  apply(dispatched: ReplayDispatchResult, row: Row): Promise<void | (() => void)>;
  clear(operationId: string): Promise<void>;
  markFailed(operationId: string, error: string): Promise<void>;
  markPending(operationId: string, error: string): Promise<void>;
  releaseRecoveryPhotoSource(uri: string): void;
}

export interface OutboxReplayDrainResult {
  succeeded: number;
  failed: number;
  dispatchedByOperation: Map<string, ReplayDispatchResult>;
}

export interface OutboxReplayCoordination {
  activeReplay: Promise<OutboxReplayDrainResult> | null;
  requestVersion: number;
  bulkRequested: false | "automatic" | "retry";
  targetOperationIds: Set<string>;
  dispatchedByOperation: Map<string, ReplayDispatchResult>;
  targetWaiters: Map<
    string,
    Set<{
      resolve(result: ReplayDispatchResult | null): void;
      reject(reason: unknown): void;
    }>
  >;
}

export function createOutboxReplayCoordination(): OutboxReplayCoordination {
  return {
    activeReplay: null,
    requestVersion: 0,
    bulkRequested: false,
    targetOperationIds: new Set<string>(),
    dispatchedByOperation: new Map<string, ReplayDispatchResult>(),
    targetWaiters: new Map(),
  };
}

export function createOutboxReplayCoordinator<Row extends OutboxRecord>(
  runtime: OutboxReplayRuntime<Row>,
  coordination = createOutboxReplayCoordination(),
) {
  const serializeLocalMutation = runtime.serializeLocalMutation ?? (async <T>(work: () => Promise<T>) => work());

  function resolveTargetWaiters(operationId: string, result: ReplayDispatchResult | null): void {
    const waiters = coordination.targetWaiters.get(operationId);
    if (!waiters) return;
    coordination.targetWaiters.delete(operationId);
    coordination.targetOperationIds.delete(operationId);
    for (const waiter of waiters) waiter.resolve(result);
  }

  function rejectTargetWaiters(operationId: string, reason: unknown): void {
    const waiters = coordination.targetWaiters.get(operationId);
    if (!waiters) return;
    coordination.targetWaiters.delete(operationId);
    coordination.targetOperationIds.delete(operationId);
    for (const waiter of waiters) waiter.reject(reason);
  }

  async function sendQueuedOperation(row: Row): Promise<ReplayDispatchResult> {
    const claimed = await runtime.claim(row.operation_id);
    if (!claimed) throw new Error(`Queued operation ${row.operation_id} is no longer pending`);
    try {
      async function applyAndClear(dispatched: ReplayDispatchResult): Promise<ReplayDispatchResult> {
        const cleanup = await runtime.apply(dispatched, row);
        await runtime.clear(row.operation_id);
        cleanup?.();
        return dispatched;
      }
      // Keep preparation reconciliation in the same mutation generation as its
      // write, so an overlapping household refresh cannot apply a newer snapshot
      // before this command applies an older one.
      const dispatched = row.kind === "preparation_command" || row.kind === "shopping_command"
        ? await serializeLocalMutation(async () => applyAndClear(await runtime.dispatch(row)))
        : await runtime.dispatch(row).then(result => serializeLocalMutation(() => applyAndClear(result)));
      if (dispatched.kind === "receipt_recovery_photo_upload") {
        runtime.releaseRecoveryPhotoSource(dispatched.payload.uri);
      }
      return dispatched;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      await serializeLocalMutation(async () => {
        const manualRejection = row.kind === "receipt_manual_draft_create"
          && !(reason instanceof InvalidOutboxOperationError)
          && !(row.attempts === 0 && reason instanceof ApiRequestError && [400, 422].includes(reason.status));
        const ambiguousRecovery = row.kind === "receipt_manual_intake_recover" && !(reason instanceof InvalidOutboxOperationError);
        const durableCommandAccessFailure = (row.kind === "preparation_command" || row.kind === "shopping_command") && row.attempts > 0
          && reason instanceof ApiRequestError && [401, 403].includes(reason.status);
        if (!manualRejection && !ambiguousRecovery && !durableCommandAccessFailure && replayFailureState(reason) === "failed") {
          await runtime.markFailed(row.operation_id, message);
        } else {
          await runtime.markPending(row.operation_id, message);
        }
      });
      throw reason;
    }
  }

  function requestedReplay(): Promise<OutboxReplayDrainResult> {
    if (coordination.activeReplay) return coordination.activeReplay;

    coordination.dispatchedByOperation.clear();
    const replay = (async (): Promise<OutboxReplayDrainResult> => {
      let succeeded = 0;
      try {
        while (true) {
          const requestVersion = coordination.requestVersion;
          const pendingRows = await runtime.pendingRows({
            includeScheduled: coordination.bulkRequested === "retry" || coordination.targetOperationIds.size > 0,
          });
          const rows = coordination.bulkRequested
            ? pendingRows
            : pendingRows.slice(0, pendingRows.reduce((lastTargetIndex, row, index) => (
              coordination.targetOperationIds.has(row.operation_id) ? index + 1 : lastTargetIndex
            ), 0));
          const result = await replayOutboxRowsInOrder(rows, async (row) => {
            const dispatched = await sendQueuedOperation(row);
            // Retry and review telemetry still replay in order but do not represent household changes.
            if (row.kind !== "receipt_retry_action" && row.kind !== "receipt_review_control_press") succeeded++;
            coordination.dispatchedByOperation.set(row.operation_id, dispatched);
            coordination.targetOperationIds.delete(row.operation_id);
            resolveTargetWaiters(row.operation_id, dispatched);
          });
          if (result.failed > 0) {
            return { succeeded, failed: result.failed, dispatchedByOperation: coordination.dispatchedByOperation };
          }
          if (!coordination.bulkRequested && coordination.targetOperationIds.size === 0) {
            return { succeeded, failed: 0, dispatchedByOperation: coordination.dispatchedByOperation };
          }
          if (coordination.requestVersion === requestVersion) {
            return { succeeded, failed: 0, dispatchedByOperation: coordination.dispatchedByOperation };
          }
        }
      } finally {
        coordination.activeReplay = null;
        coordination.bulkRequested = false;
        coordination.targetOperationIds.clear();
      }
    })();
    coordination.activeReplay = replay;
    return replay;
  }

  function replayQueuedOperations(mode?: "retry"): Promise<{ succeeded: number; failed: number }> {
    coordination.requestVersion += 1;
    // A concurrent background refresh must not downgrade an explicit retry.
    if (coordination.bulkRequested !== "retry") coordination.bulkRequested = mode ?? "automatic";
    return requestedReplay().then(({ succeeded, failed }) => ({ succeeded, failed }));
  }

  function replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null> {
    if (coordination.activeReplay) {
      const dispatched = coordination.dispatchedByOperation.get(operationId);
      if (dispatched) return Promise.resolve(dispatched);
    }

    coordination.requestVersion += 1;
    coordination.targetOperationIds.add(operationId);
    const targeted = new Promise<ReplayDispatchResult | null>((resolve, reject) => {
      const waiters = coordination.targetWaiters.get(operationId) ?? new Set();
      waiters.add({ resolve, reject });
      coordination.targetWaiters.set(operationId, waiters);
    });
    requestedReplay().then(
      () => resolveTargetWaiters(operationId, null),
      (reason) => rejectTargetWaiters(operationId, reason),
    );
    return targeted;
  }

  return { replayQueuedOperations, replayThroughOperation };
}

export function dispatchMobileOutboxOperation(
  row: OutboxRecord,
  transport: ReplayTransport = mobileReplayTransport,
): Promise<ReplayDispatchResult> {
  return dispatchOutboxOperation(row, transport);
}
