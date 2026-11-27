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

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

export function validateStocktakePhotoAnalysis(
  input: StocktakePhotoAnalysisInput,
  analysis: unknown,
): StocktakePhotoAnalysis {
  const parsed = stocktakePhotoAnalysisSchema.parse(analysis);
  const observationIds = new Set(input.observations.map((observation) => observation.id));
  const itemIds = new Set(input.items.map((item) => item.id));
  const proposalIds = parsed.proposals.map((proposal) => proposal.proposalId);

  if (hasDuplicates(proposalIds)) {
    throw new Error("Stocktake photo analysis returned duplicate proposal IDs");
  }

  const proposalIdSet = new Set(proposalIds);
  const followUpIds = parsed.followUps.map((followUp) => followUp.requestId);
  if (hasDuplicates(followUpIds)) {
    throw new Error("Stocktake photo analysis returned duplicate follow-up IDs");
  }

  for (const proposal of parsed.proposals) {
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

  for (const followUp of parsed.followUps) {
    if (hasDuplicates(followUp.relatedProposalIds)) {
      throw new Error(`Stocktake photo follow-up ${followUp.requestId} repeated a proposal`);
    }
    if (followUp.relatedProposalIds.some((id) => !proposalIdSet.has(id))) {
      throw new Error(`Stocktake photo follow-up ${followUp.requestId} referenced an unknown proposal`);
    }
  }

  return parsed;
}
