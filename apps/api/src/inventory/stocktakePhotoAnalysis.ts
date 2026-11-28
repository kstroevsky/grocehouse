import { stocktakePhotoAnalysisSchema, type StocktakePhotoAnalysis } from "@groceries/contracts";
import type { StocktakeItem, StocktakeObservationViewType } from "@groceries/domain";

export interface StocktakePhotoAnalysisObservation {
  id: string;
  viewType: StocktakeObservationViewType;
  contentType: "image/png" | "image/jpeg";
  capturedAt?: string;
  image: Buffer;
}

export interface StocktakePhotoAnalysisInput {
  sessionId: string;
  locationScope?: string;
  items: StocktakeItem[];
  observations: StocktakePhotoAnalysisObservation[];
}

export type StocktakePhotoAnalyzer = (
  input: StocktakePhotoAnalysisInput,
) => Promise<StocktakePhotoAnalysis>;

export type StocktakeBarcodeProductResolver = (barcode: string) => Promise<string | undefined>;

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

export function validateStocktakePhotoAnalysis(
  input: StocktakePhotoAnalysisInput,
  analysis: unknown,
): StocktakePhotoAnalysis {
  const parsed = stocktakePhotoAnalysisSchema.parse(analysis);
  const sanitized = {
    ...parsed,
    proposals: parsed.proposals.map(({ productId: _untrustedProductId, ...proposal }) => proposal),
  };
  const observationIds = new Set(input.observations.map((observation) => observation.id));
  const itemIds = new Set(input.items.map((item) => item.id));
  const proposalIds = sanitized.proposals.map((proposal) => proposal.proposalId);

  if (hasDuplicates(proposalIds)) {
    throw new Error("Stocktake photo analysis returned duplicate proposal IDs");
  }

  const proposalIdSet = new Set(proposalIds);
  const followUpIds = parsed.followUps.map((followUp) => followUp.requestId);
  if (hasDuplicates(followUpIds)) {
    throw new Error("Stocktake photo analysis returned duplicate follow-up IDs");
  }

  for (const proposal of sanitized.proposals) {
    if (hasDuplicates(proposal.evidenceObservationIds)) {
      throw new Error(`Stocktake photo proposal ${proposal.proposalId} repeated an evidence observation`);
    }
    if (proposal.evidenceObservationIds.some((id) => !observationIds.has(id))) {
      throw new Error(`Stocktake photo proposal ${proposal.proposalId} referenced unknown evidence`);
    }
    if (proposal.stocktakeItemId && !itemIds.has(proposal.stocktakeItemId)) {
      throw new Error(`Stocktake photo proposal ${proposal.proposalId} referenced an unknown stocktake item`);
    }
  }

  for (const followUp of sanitized.followUps) {
    if (hasDuplicates(followUp.relatedProposalIds)) {
      throw new Error(`Stocktake photo follow-up ${followUp.requestId} repeated a proposal`);
    }
    if (followUp.relatedProposalIds.some((id) => !proposalIdSet.has(id))) {
      throw new Error(`Stocktake photo follow-up ${followUp.requestId} referenced an unknown proposal`);
    }
  }

  return sanitized;
}

export async function enrichStocktakePhotoAnalysisProducts(
  input: StocktakePhotoAnalysisInput,
  analysis: StocktakePhotoAnalysis,
  resolveBarcodeProduct: StocktakeBarcodeProductResolver,
): Promise<StocktakePhotoAnalysis> {
  const itemProductIds = new Map(input.items.map((item) => [item.id, item.productId] as const));
  const barcodeProductIds = new Map<string, string | undefined>();
  const proposals: StocktakePhotoAnalysis["proposals"] = [];

  for (const proposal of analysis.proposals) {
    const matchedProductId = proposal.stocktakeItemId
      ? itemProductIds.get(proposal.stocktakeItemId)
      : undefined;
    if (matchedProductId) {
      proposals.push({ ...proposal, productId: matchedProductId });
      continue;
    }
    if (!proposal.barcode) {
      proposals.push(proposal);
      continue;
    }

    let productId = barcodeProductIds.get(proposal.barcode);
    if (!barcodeProductIds.has(proposal.barcode)) {
      try {
        productId = await resolveBarcodeProduct(proposal.barcode);
      } catch {
        productId = undefined;
      }
      barcodeProductIds.set(proposal.barcode, productId);
    }
    proposals.push(productId ? { ...proposal, productId } : proposal);
  }

  return stocktakePhotoAnalysisSchema.parse({ ...analysis, proposals });
}
