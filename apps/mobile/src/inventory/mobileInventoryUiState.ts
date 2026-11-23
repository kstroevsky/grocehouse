import { useMemo, useState } from "react";
import type { MovementItem } from "../api";

type InventoryInputs = Record<string, string>;

export function currentUndoableMovement(movements: readonly MovementItem[]): MovementItem | null {
  const reversedMovementIds = new Set(
    movements
      .map((movement) => movement.reversesMovementId)
      .filter((id): id is string => Boolean(id)),
  );

  return movements.find(
    (movement) =>
      (movement.kind === "consume" || movement.kind === "discard" || movement.kind === "correction") &&
      !reversedMovementIds.has(movement.id),
  ) ?? null;
}

export function updateInventoryInput(
  current: InventoryInputs,
  lotId: string,
  value: string,
): InventoryInputs {
  return { ...current, [lotId]: value };
}

export function clearInventoryInput(current: InventoryInputs, lotId: string): InventoryInputs {
  if (!(lotId in current)) return current;
  const next = { ...current };
  delete next[lotId];
  return next;
}

export function useMobileInventoryUiState(movements: readonly MovementItem[]) {
  const [correctionInputs, setCorrectionInputs] = useState<InventoryInputs>({});
  const [expiryInputs, setExpiryInputs] = useState<InventoryInputs>({});
  const undoableMovement = useMemo(() => currentUndoableMovement(movements), [movements]);

  return {
    correctionInputs,
    expiryInputs,
    undoableMovement,
    updateCorrectionInput: (lotId: string, value: string) => {
      setCorrectionInputs((current) => updateInventoryInput(current, lotId, value));
    },
    updateExpiryInput: (lotId: string, value: string) => {
      setExpiryInputs((current) => updateInventoryInput(current, lotId, value));
    },
    clearCorrectionInput: (lotId: string) => {
      setCorrectionInputs((current) => clearInventoryInput(current, lotId));
    },
    clearExpiryInput: (lotId: string) => {
      setExpiryInputs((current) => clearInventoryInput(current, lotId));
    },
  };
}
