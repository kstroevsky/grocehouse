import type { MovementItem, PantryItem, RecipeCookInput, RecipePreview } from "../api";
import { quantity } from "../ui/displayFormatting";

const EPSILON = 1e-9;

function ingredientPathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function reversedMovementIds(movements: readonly MovementItem[]): Set<string> {
  return new Set(
    movements
      .map((movement) => movement.reversesMovementId)
      .filter((movementId): movementId is string => Boolean(movementId)),
  );
}

export function eligiblePriorUseMovements(
  demand: RecipePreview["availability"]["demands"][number],
  movements: readonly MovementItem[],
  preparationTime = Date.now(),
): MovementItem[] {
  const reversed = reversedMovementIds(movements);
  return movements.filter((movement) =>
    movement.kind === "consume" &&
    movement.reason !== "prepared_dish_meal" &&
    !movement.isReversed &&
    !movement.linkedPreparationId &&
    movement.productId === demand.productId &&
    movement.unit === demand.required.unit &&
    movement.quantity > EPSILON &&
    movement.quantity - demand.required.value <= EPSILON &&
    Number.isFinite(Date.parse(movement.occurredAt)) &&
    Date.parse(movement.occurredAt) <= preparationTime &&
    !reversed.has(movement.id)
  );
}

export function reviewStock(
  preview: RecipePreview,
  pantry: PantryItem[],
  movements: readonly MovementItem[] = [],
  linkedMovementByPath: Readonly<Record<string, string>> = {},
  preparationTime = Date.now(),
  pending = false,
) {
  const byLot = new Map(pantry.map(item => [item.lotId, item]));
  const names = new Map(pantry.map(item => [item.productId, item.displayName]));
  const linked = new Set<string>();
  const inputs: RecipeCookInput[] = [];
  const drawn = new Map<string, number>();
  const seen = new Set<string>();
  const today = new Date(preparationTime).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
  const messages: string[] = [];
  const prioritized: string[] = [];
  let blocked = pending || preview.availability.issues.length > 0;
  let check = blocked;
  if (pending) messages.push("Sync pending kitchen changes");
  if (preview.availability.issues.length) messages.push("Check recipe ingredients");

  const details = preview.availability.demands.map(demand => {
    const { required, ingredientPath, productId } = demand;
    const name = names.get(productId) ?? productId;
    const show = (value: number) => quantity(value, required.unit);
    let needed = required.value;
    let stale = false;
    let estimated = demand.status === "estimated";
    let flagged = 0;
    const unknown = demand.missing === null;
    const link = linkedMovementByPath[ingredientPathKey(ingredientPath)];
    if (link) {
      const prior = eligiblePriorUseMovements(demand, movements, preparationTime).find(m => m.id === link);
      if (!prior || linked.has(link)) stale = true;
      else {
        linked.add(link);
        inputs.push({ ingredientPath: [...ingredientPath], linkedMovementId: link });
        needed -= prior.quantity;
      }
    }
    const outstanding = needed;
    for (const candidate of demand.candidateLots) {
      if (needed <= EPSILON) break;
      const { lotId, conversion, remaining } = candidate;
      const item = byLot.get(lotId);
      // Later ingredient paths see only the remainder of an earlier reservation.
      if (!item || item.productId !== productId || item.unit !== remaining.unit ||
          (!seen.has(lotId) && Math.abs(remaining.value - item.remaining) > EPSILON) ||
          item.freshnessAssessment?.assessment === "spoiled") {
        stale = true;
        continue;
      }
      seen.add(lotId);
      const output = conversion.output;
      if (!output || output.value <= EPSILON || remaining.value <= EPSILON || output.unit !== required.unit) {
        if (!unknown) stale = true;
        continue;
      }
      const factor = output.value / remaining.value;
      const used = drawn.get(lotId) ?? 0;
      const balance = item.remaining - used;
      const expiry = item.effectiveExpiry?.date ?? item.printedExpiry?.date;
      if (expiry && expiry < today) {
        flagged += balance * factor;
        continue;
      }
      const take = Math.min(needed / factor, balance);
      if (take <= EPSILON) continue;
      estimated ||= conversion.status !== "exact";
      drawn.set(lotId, used + take);
      inputs.push({ ingredientPath: [...ingredientPath], lotId, expectedRemaining: item.remaining,
        quantity: take, unit: item.unit });
      if (item.freshnessAssessment?.assessment === "use_soon") prioritized.push(item.displayName);
      needed -= take * factor;
    }

    let label = "Enough stock";
    if (pending || stale || (needed > EPSILON && !flagged && !unknown && demand.missing?.value === 0)) {
      blocked = check = true;
      label = "Refresh Kitchen and preview again";
      messages.push(`${name} · ${label}`);
    } else if (needed > EPSILON) {
      blocked = true;
      if (flagged > EPSILON) {
        check = true;
        label = `${show(outstanding - needed)} unflagged · ${show(flagged)} to check in Kitchen`;
        messages.push(`${name} · ${label}`);
      } else if (unknown) {
        check = true;
        label = "Missing amount unresolved";
        messages.push("Needs recipe or stock conversion evidence");
      } else {
        label = `Missing ${show(link ? needed : demand.missing!.value)}`;
        messages.push(`${label} ${name}`);
      }
    }
    if (estimated && !stale && !pending) {
      check = true;
      label = needed > EPSILON ? `${label} · estimated` : "Check estimated amount";
      messages.push(`${name} · estimated amount`);
    }
    return label;
  });
  const ready = !blocked && inputs.length > 0;
  return { details, check, prioritized: [...new Set(prioritized)],
    summary: [...new Set(messages)].join(" · ") || (ready ? "Enough stock" : "Check recipe ingredients"),
    inputs: ready ? inputs : null };
}

export function deriveCookInputs(...args: Parameters<typeof reviewStock>): RecipeCookInput[] | null {
  return reviewStock(...args).inputs;
}
