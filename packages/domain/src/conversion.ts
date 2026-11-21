import type {
  ConversionProvenance,
  Quantity,
  QuantityConversionEdge,
  QuantityConversionResult,
  QuantityConversionStep,
  Unit,
} from "./model.js";

const metricProvenance: ConversionProvenance = { kind: "metric_definition" };

const metricEdges: QuantityConversionEdge[] = [
  {
    id: "metric:g:kg",
    fromUnit: "g",
    toUnit: "kg",
    factor: 0.001,
    status: "exact",
    provenance: metricProvenance,
  },
  {
    id: "metric:ml:l",
    fromUnit: "ml",
    toUnit: "l",
    factor: 0.001,
    status: "exact",
    provenance: metricProvenance,
  },
];

interface TraversalState {
  unit: Unit;
  value: number;
  estimatedEdges: number;
  path: QuantityConversionStep[];
}

function usableFactor(edge: QuantityConversionEdge): number | undefined {
  if (edge.status === "incomplete") return undefined;
  if (typeof edge.factor !== "number" || !Number.isFinite(edge.factor) || edge.factor <= 0) return undefined;
  return edge.factor;
}

function traversalSteps(edge: QuantityConversionEdge, unit: Unit): QuantityConversionStep[] {
  if (edge.status === "incomplete") return [];
  const factor = usableFactor(edge);
  if (factor === undefined) return [];
  const status = edge.status;
  if (edge.fromUnit === unit) {
    return [{
      edgeId: edge.id,
      fromUnit: edge.fromUnit,
      toUnit: edge.toUnit,
      factor,
      status,
      provenance: edge.provenance,
    }];
  }
  if (edge.toUnit === unit) {
    return [{
      edgeId: edge.id,
      fromUnit: edge.toUnit,
      toUnit: edge.fromUnit,
      factor: 1 / factor,
      status,
      provenance: edge.provenance,
    }];
  }
  return [];
}

function betterState(a: TraversalState, b: TraversalState): boolean {
  return compareStates(a, b) < 0;
}

function compareStates(a: TraversalState, b: TraversalState): number {
  const certainty = a.estimatedEdges - b.estimatedEdges;
  if (certainty !== 0) return certainty;
  const length = a.path.length - b.path.length;
  if (length !== 0) return length;
  const aKey = a.path.map((step) => `${step.edgeId}:${step.fromUnit}:${step.toUnit}`).join("|");
  const bKey = b.path.map((step) => `${step.edgeId}:${step.fromUnit}:${step.toUnit}`).join("|");
  if (aKey === bKey) return 0;
  return aKey < bKey ? -1 : 1;
}

export function convertQuantity(
  input: Quantity,
  targetUnit: Unit,
  productEdges: QuantityConversionEdge[] = [],
): QuantityConversionResult {
  if (!Number.isFinite(input.value) || input.value <= 0) {
    throw new Error("Quantity must be a positive finite number");
  }
  if (input.unit === targetUnit) {
    return { status: "exact", input: { ...input }, output: { ...input }, path: [] };
  }

  const seenEdgeIds = new Set(metricEdges.map((edge) => edge.id));
  for (const edge of productEdges) {
    validateConversionEdge(edge);
    if (seenEdgeIds.has(edge.id)) throw new Error(`Duplicate conversion edge id: ${edge.id}`);
    seenEdgeIds.add(edge.id);
  }

  const edges = [...metricEdges, ...productEdges];
  const frontier: TraversalState[] = [{ unit: input.unit, value: input.value, estimatedEdges: 0, path: [] }];
  const bestByUnit = new Map<Unit, TraversalState>();

  while (frontier.length > 0) {
    frontier.sort(compareStates);
    const current = frontier.shift()!;
    const known = bestByUnit.get(current.unit);
    if (known && !betterState(current, known)) continue;
    bestByUnit.set(current.unit, current);

    if (current.unit === targetUnit) {
      return {
        status: current.estimatedEdges > 0 ? "estimated" : "exact",
        input: { ...input },
        output: { value: current.value, unit: targetUnit },
        path: current.path,
      };
    }

    for (const edge of edges) {
      for (const step of traversalSteps(edge, current.unit)) {
        const next: TraversalState = {
          unit: step.toUnit,
          value: current.value * step.factor,
          estimatedEdges: current.estimatedEdges + (step.status === "estimated" ? 1 : 0),
          path: [...current.path, step],
        };
        const prior = bestByUnit.get(next.unit);
        if (!prior || betterState(next, prior)) frontier.push(next);
      }
    }
  }

  return { status: "incomplete", input: { ...input }, path: [] };
}

export function validateConversionEdge(edge: QuantityConversionEdge): void {
  if (edge.fromUnit === edge.toUnit) throw new Error("Conversion edge units must differ");
  if (!edge.id.trim()) throw new Error("Conversion edge id is required");
  if (!edge.provenance.kind.trim()) throw new Error("Conversion provenance kind is required");
  if (edge.status === "incomplete") {
    if (edge.factor !== undefined) throw new Error("Incomplete conversion edges cannot define a factor");
    return;
  }
  if (usableFactor(edge) === undefined) throw new Error("Complete conversion edges require a positive finite factor");
}
