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

export interface StocktakePhotoLabelEnrichment {
  productId: string;
  fieldName: string;
  value: unknown;
  providerRecordId: string;
  fetchedAt: string;
  confidence: number;
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

export function resolveStocktakePhotoBarcodeFollowUp(
  analysis: StocktakePhotoAnalysis,
  args: {
    requestId: string;
    proposalId: string;
    barcode: string;
  },
): StocktakePhotoAnalysis {
  const followUp = analysis.followUps.find((candidate) => candidate.requestId === args.requestId);
  if (!followUp) throw new Error(`Stocktake photo follow-up ${args.requestId} was not found`);
  if (followUp.viewType !== "barcode") {
    throw new Error(`Stocktake photo follow-up ${args.requestId} is not a barcode request`);
  }
  if (!followUp.relatedProposalIds.includes(args.proposalId)) {
    throw new Error(`Stocktake photo follow-up ${args.requestId} does not reference proposal ${args.proposalId}`);
  }
  const proposal = analysis.proposals.find((candidate) => candidate.proposalId === args.proposalId);
  if (!proposal) throw new Error(`Stocktake photo proposal ${args.proposalId} was not found`);
  if (proposal.barcode && proposal.barcode !== args.barcode) {
    throw new Error(`Stocktake photo proposal ${args.proposalId} already has a different barcode`);
  }

  return {
    proposals: analysis.proposals.map((candidate) => (
      candidate.proposalId === args.proposalId
        ? { ...candidate, barcode: args.barcode }
        : candidate
    )),
    followUps: analysis.followUps.filter((candidate) => candidate.requestId !== args.requestId),
  };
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
  const observationViewTypes = new Map(
    input.observations.map((observation) => [observation.id, observation.viewType] as const),
  );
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
    const labelFactKeys = (proposal.labelFacts ?? []).map(
      (fact) => `${fact.fieldName}:${fact.evidenceObservationId}`,
    );
    if (hasDuplicates(labelFactKeys)) {
      throw new Error(`Stocktake photo proposal ${proposal.proposalId} repeated label fact evidence`);
    }
    for (const fact of proposal.labelFacts ?? []) {
      if (!proposal.evidenceObservationIds.includes(fact.evidenceObservationId)) {
        throw new Error(`Stocktake photo proposal ${proposal.proposalId} used label evidence outside the proposal`);
      }
      const viewType = observationViewTypes.get(fact.evidenceObservationId);
      if (viewType !== "label" && viewType !== "package") {
        throw new Error(`Stocktake photo proposal ${proposal.proposalId} used non-label evidence for a label fact`);
      }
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

export function collectStocktakePhotoLabelEnrichments(
  input: StocktakePhotoAnalysisInput,
  analysis: StocktakePhotoAnalysis,
  fallbackFetchedAt: string,
): StocktakePhotoLabelEnrichment[] {
  const observations = new Map(input.observations.map((observation) => [observation.id, observation] as const));
  const enrichments: StocktakePhotoLabelEnrichment[] = [];
  for (const proposal of analysis.proposals) {
    if (!proposal.productId) continue;
    for (const fact of proposal.labelFacts ?? []) {
      const observation = observations.get(fact.evidenceObservationId);
      enrichments.push({
        productId: proposal.productId,
        fieldName: fact.fieldName,
        value: fact.value,
        providerRecordId: `${input.sessionId}:${fact.evidenceObservationId}:${proposal.proposalId}`,
        fetchedAt: observation?.capturedAt ?? fallbackFetchedAt,
        confidence: fact.confidence,
      });
    }
  }
  return enrichments;
}
