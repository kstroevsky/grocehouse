import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type ReceiptDraft,
} from "@groceries/domain";
import type { Database, DatabaseSession } from "./db/database.js";
import { searchOpenFoodFactsProducts } from "./products/productData.js";
import {
  historyLotMovements,
  historyMovements,
  historyMovementsPage,
  historyPrices,
  historyPricesPage,
  historyPurchases,
  historyPurchaseDetail,
  historyPurchasesPage,
  householdStatistics,
} from "./household/historyQueries.js";
import { matchingMetricsSummary } from "./matchingMetricsRead.js";
import { loadPantry } from "./household/pantryRead.js";
import { loadOpenStocktake, loadStocktake } from "./inventory/stocktakeRead.js";
import type { StocktakePhotoAnalyzer } from "./inventory/stocktakePhotoAnalysis.js";
import {
  createReceiptExtractionService,
  readReceiptIntakeStatus,
  type ReceiptExtractionStrategy,
  type ReceiptExtractor,
  type ReceiptExtractorIdentity,
} from "./receipts/receiptExtraction.js";
import {
  createReceiptRecoveryService,
  type RecoveryPhotoDetectionCandidate,
  type RecoveryPhotoDetector,
  type RecoveryPhotoDetectorIdentity,
} from "./receipts/receiptRecovery.js";
import type { ReceiptMediaStore } from "./receipts/receiptMediaStore.js";
import type { HouseholdTransferStore } from "./household/householdTransferStoreShared.js";
import {
  loadProducts,
  lookupExactOpenFoodFactsProduct,
  requireAccessibleProduct,
} from "./products/productCatalog.js";
import {
  isProvisionalProductId,
  requireUnresolvedProductLine,
  resolveDraftLineWithBarcode,
} from "./receipts/receiptProductMatching.js";
import { registerProductConversionRoutes } from "./routes/products/conversionRoutes.js";
import {
  registerExternalProductDataRoutes,
  registerProductCatalogRoutes,
  registerProductDetailRoutes,
} from "./routes/products/productRoutes.js";
import { registerRecipeRoutes } from "./routes/recipes/recipeRoutes.js";
import { registerPreparationRoutes } from "./routes/preparations/preparationRoutes.js";
import { registerShoppingRoutes } from "./routes/shopping/shoppingRoutes.js";
import { registerStockMovementRoutes } from "./routes/inventory/stockMovementRoutes.js";
import {
  registerHistoryRoutes,
  registerLotEventRoutes,
  registerPantryRoutes,
} from "./routes/inventory/inventoryRoutes.js";
import { registerHouseholdRoutes } from "./routes/household/householdRoutes.js";
import { registerHouseholdTransferRoutes } from "./routes/household/householdTransferRoutes.js";
import { registerSessionRoutes } from "./routes/household/sessionRoutes.js";
import { registerStocktakeRoutes } from "./routes/inventory/stocktakeRoutes.js";
import { registerReceiptReviewRoutes } from "./routes/receipts/receiptReviewRoutes.js";
import { registerReceiptRecoveryRoutes } from "./routes/receipts/receiptRecoveryRoutes.js";
import { registerReceiptConfirmationRoutes } from "./routes/receipts/receiptConfirmationRoutes.js";
import { registerManualReceiptDraftRoute, registerReceiptIntakeRoutes } from "./routes/receipts/receiptIntakeRoutes.js";
import {
  registerReceiptProductDecisionRoutes,
  registerReceiptProductLookupRoutes,
} from "./routes/receipts/receiptProductMatchingRoutes.js";
import {
  type AccessContext,
  requireRequestAccess,
} from "./household/accessContext.js";
import {
  createDeterministicFixtureDraft,
  createManualReceiptDraft,
  recoverFailedReceiptIntake,
  loadDraft,
  persistExtractedImageDraft,
  scopeProvisionalProductId,
} from "./receipts/receiptDraftPersistence.js";

export interface P1RouteDependencies {
  allowLegacyAccess?: boolean;
  requireAuthenticatedSession?: boolean;
  receiptExtractor?: ReceiptExtractor;
  receiptExtractorIdentity?: ReceiptExtractorIdentity;
  receiptFallbackExtractors?: ReceiptExtractionStrategy[];
  receiptExtractionDispatcher?: (access: AccessContext, intakeId: string) => Promise<void>;
  receiptMediaStore: ReceiptMediaStore;
  householdTransferStore?: HouseholdTransferStore;
  recoveryPhotoDetector?: RecoveryPhotoDetector;
  recoveryPhotoDetectorIdentity?: RecoveryPhotoDetectorIdentity;
  stocktakePhotoAnalyzer?: StocktakePhotoAnalyzer;
  lookupExactOpenFoodFactsProduct?: typeof lookupExactOpenFoodFactsProduct;
  searchOpenFoodFactsProducts?: typeof import("./products/productData.js").searchOpenFoodFactsProducts;
  processingOwner: string | (() => string);
  fixtureReceipts?: Readonly<Record<"edeka" | "kaufland", ReceiptDraft>>;
}

export type P1RouteDependencyOverrides = Partial<P1RouteDependencies>;

export type { ReceiptExtractionStrategy } from "./receipts/receiptExtraction.js";
export type {
  RecoveryPhotoDetectionCandidate,
  RecoveryPhotoDetector,
  RecoveryPhotoDetectorIdentity,
} from "./receipts/receiptRecovery.js";

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
}

function reviewedDraftContent(draft: ReceiptDraft) {
  return {
    id: draft.id,
    storeName: draft.storeName,
    purchasedAt: draft.purchasedAt,
    currency: draft.currency,
    printedTotal: draft.printedTotal,
    parser: draft.parser,
    lines: draft.lines.map((line) => ({ ...line, confirmationState: undefined })),
    duplicateReview: draft.duplicateReview ?? null,
  };
}

function isHouseholdOwnedProductId(productId: string): boolean {
  return isProvisionalProductId(productId) || productId.startsWith("product:") || productId.startsWith("generic:");
}

export function registerP1Routes(app: FastifyInstance, db: Database, dependencies: P1RouteDependencies) {
  if ((dependencies.receiptExtractor === undefined) !== (dependencies.receiptExtractorIdentity === undefined)) {
    throw new Error("Receipt extractor and identity must be configured together");
  }
  const receiptExtractionStrategies: ReceiptExtractionStrategy[] = dependencies.receiptExtractor
    && dependencies.receiptExtractorIdentity
    ? [
        { extractor: dependencies.receiptExtractor, identity: dependencies.receiptExtractorIdentity },
        ...(dependencies.receiptFallbackExtractors ?? []),
      ]
    : [];
  const receiptMediaStore = dependencies.receiptMediaStore;
  const householdTransferStore = dependencies.householdTransferStore;
  const recoveryPhotoDetector = dependencies.recoveryPhotoDetector;
  const recoveryPhotoDetectorIdentity = dependencies.recoveryPhotoDetectorIdentity;
  if ((recoveryPhotoDetector === undefined) !== (recoveryPhotoDetectorIdentity === undefined)) {
    throw new Error("Recovery photo detector and identity must be configured together");
  }
  const processingOwner = dependencies.processingOwner;
  const receiptExtraction = createReceiptExtractionService({
    db,
    mediaStore: receiptMediaStore,
    strategies: receiptExtractionStrategies,
    processingOwner,
    loadDraft,
    persistExtractedDraft: persistExtractedImageDraft,
  });
  const receiptRecovery = createReceiptRecoveryService({
    db,
    mediaStore: receiptMediaStore,
    detector: recoveryPhotoDetector,
    detectorIdentity: recoveryPhotoDetectorIdentity,
    requireAccessibleProduct,
    isProvisionalProductId,
  });
  const accessOptions = {
    allowLegacyAccess: dependencies.allowLegacyAccess ?? true,
    requireAuthenticatedSession: dependencies.requireAuthenticatedSession ?? false,
  };
  const accessByRequest = new WeakMap<FastifyRequest, AccessContext>();
  app.addHook("preHandler", async (request) => {
    if (request.method === "POST" && request.url === "/session/invitation") return;
    if (request.url === "/session/join" && (request.method === "POST" || request.method === "DELETE")) return;
    if (request.url === "/health" || request.url === "/ready") return;
    accessByRequest.set(request, await requireRequestAccess(db, request, accessOptions));
  });
  const accessFor = (request: FastifyRequest): AccessContext => {
    const access = accessByRequest.get(request);
    if (!access) throw apiError(500, "Request access context was not initialized");
    return access;
  };

  // Recheck after storage I/O. Only writes need to lock the session through commit.
  const recheckAccess = async (request: FastifyRequest, tx?: DatabaseSession) => {
    const expected = accessFor(request);
    const current = await requireRequestAccess(tx ?? db, request, { ...accessOptions, lockForWrite: Boolean(tx) });
    if (current.householdId !== expected.householdId || current.memberId !== expected.memberId) {
      throw apiError(401, "Household access changed during the request");
    }
  };

  registerManualReceiptDraftRoute(app, {
    accessFor,
    apiError,
    createManualDraft: (access, body) => createManualReceiptDraft(db, access, body),
    readIntake: (householdId, intakeId) => readReceiptIntakeStatus(db, householdId, intakeId),
    recoverFailedIntake: (request, intakeId, body) => recoverFailedReceiptIntake(
      db, receiptMediaStore, accessFor(request), intakeId, body,
      tx => recheckAccess(request, tx),
    ),
  });

  const fixtureReceipts = dependencies.fixtureReceipts;
  registerReceiptIntakeRoutes(app, {
    accessFor,
    apiError,
    receiptExtraction,
    enableImageIntake: receiptExtractionStrategies.length > 0,
    dispatchReceiptExtraction: dependencies.receiptExtractionDispatcher,
    ...(fixtureReceipts
      ? {
          createFixtureDraft: (access, body) => createDeterministicFixtureDraft(
            db,
            access,
            fixtureReceipts,
            body,
          ),
        }
      : {}),
  });

  registerReceiptRecoveryRoutes(app, {
    db,
    accessFor,
    apiError,
    receiptMediaStore,
    detectRecoveryPhoto: receiptRecovery.detectRecoveryPhoto,
    startRecoveryPhotoDetectionRetry: receiptRecovery.startRecoveryPhotoDetectionRetry,
    loadRecoveryPhotos: receiptRecovery.loadRecoveryPhotos,
    requireEditableRecoveryDraft: receiptRecovery.requireEditableRecoveryDraft,
    requireRecoveryPhoto: receiptRecovery.requireRecoveryPhoto,
    persistRecoveryCandidate: receiptRecovery.persistRecoveryCandidate,
    loadDraft,
    requireAccessibleProduct,
    requireUnresolvedProductLine,
  });

  registerReceiptReviewRoutes(app, {
    db,
    accessFor,
    apiError,
    loadDraft,
    requireRecoveryPhoto: receiptRecovery.requireRecoveryPhoto,
    supersedeRecoveryAssignmentsForLine: receiptRecovery.supersedeRecoveryAssignmentsForLine,
  });

  registerReceiptProductDecisionRoutes(app, {
    db,
    accessFor,
    apiError,
    loadDraft,
    scopeProvisionalProductId,
    supersedeRecoveryAssignmentsForLine: receiptRecovery.supersedeRecoveryAssignmentsForLine,
  });

  registerReceiptConfirmationRoutes(app, {
    db,
    accessFor,
    apiError,
    loadDraft,
    loadPantry,
    reviewedDraftContent,
    isHouseholdOwnedProductId,
    lookupExactOpenFoodFactsProduct: dependencies.lookupExactOpenFoodFactsProduct ?? lookupExactOpenFoodFactsProduct,
  });

  registerReceiptProductLookupRoutes(app, {
    db,
    accessFor,
    apiError,
    requireUnresolvedProductLine,
    resolveDraftLineWithBarcode,
  });

  registerProductDetailRoutes(app, { db, accessFor, requireAccessibleProduct, apiError });

  registerProductConversionRoutes(app, { db, accessFor, requireAccessibleProduct, apiError });

  registerRecipeRoutes(app, { db, accessFor, loadPantry, apiError });

  registerShoppingRoutes(app, { db, accessFor, apiError });

  registerHouseholdRoutes(app, {
    db,
    accessFor,
    apiError,
    loadPantry,
    loadOpenStocktake,
    historyMovements,
    historyPurchases,
    historyPrices,
    loadProducts,
    matchingMetricsSummary,
  });

  if (householdTransferStore) {
    registerHouseholdTransferRoutes(app, {
      db,
      recheckAccess,
      accessFor,
      apiError,
      receiptMediaStore,
      transferStore: householdTransferStore,
    });
  }

  registerSessionRoutes(app, { db, apiError });

  registerPreparationRoutes(app, { db, accessFor, loadPantry, apiError });

  registerExternalProductDataRoutes(app, { db, accessFor, apiError });

  registerPantryRoutes(app, { db, accessFor, loadPantry });

  registerStocktakeRoutes(app, {
    db,
    accessFor,
    apiError,
    loadStocktake,
    loadOpenStocktake,
    loadPantry,
    mediaStore: receiptMediaStore,
    photoAnalyzer: dependencies.stocktakePhotoAnalyzer,
  });

  registerProductCatalogRoutes(app, {
    db,
    accessFor,
    loadProducts,
    matchingMetricsSummary,
    lookupExactOpenFoodFactsProduct: dependencies.lookupExactOpenFoodFactsProduct ?? lookupExactOpenFoodFactsProduct,
    searchOpenFoodFactsProducts: dependencies.searchOpenFoodFactsProducts ?? searchOpenFoodFactsProducts,
    apiError,
  });
  registerHistoryRoutes(app, {
    db,
    accessFor,
    historyPurchases,
    historyPurchaseDetail,
    historyPurchasesPage,
    historyMovements,
    historyMovementsPage,
    historyLotMovements,
    historyPricesPage,
    householdStatistics,
    apiError,
  });
  registerLotEventRoutes(app, { db, accessFor, apiError, iso, jsonValue, loadPantry });

  registerStockMovementRoutes(app, { db, accessFor, apiError, jsonValue, loadPantry });
}
