import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import type { OutboxRecord, ReplayDispatchResult } from "../offline/outbox";

type StocktakeOperationKind =
  | "stocktake_create"
  | "stocktake_item_update"
  | "stocktake_cancel"
  | "stocktake_apply";

interface EnqueueStocktakeOperation {
  operationId: string;
  kind: StocktakeOperationKind;
  payload: Record<string, unknown>;
}

export interface StocktakeWorkflowRuntime<Row extends OutboxRecord = OutboxRecord> {
  unresolvedRows(): Promise<Row[]>;
  enqueue(operation: EnqueueStocktakeOperation): Promise<Row>;
  replayThrough(operationId: string): Promise<ReplayDispatchResult | null>;
  getOperation(operationId: string): Promise<Row | null>;
  refreshLocal(): Promise<void>;
  refreshFailed(row: Row): Promise<void>;
  refreshOpenStocktakeCache(): Promise<void>;
  nextOperationId(prefix: string): string;
}

export type StartStocktakeOutcome =
  | { status: "blocked" }
  | { status: "queued" }
  | { status: "needs_review" }
  | { status: "active"; stocktake: StocktakeSession; resumed: boolean };

export type StocktakeItemOutcome = { status: "applied" | "queued" };
export type CancelStocktakeOutcome = { status: "cancelled" | "queued" };
export type ApplyStocktakeOutcome =
  | { status: "queued" }
  | { status: "applied"; correctionCount: number };

export function createStocktakeWorkflow<Row extends OutboxRecord>(runtime: StocktakeWorkflowRuntime<Row>) {
  async function start(locationScope?: string): Promise<StartStocktakeOutcome> {
    const unresolved = await runtime.unresolvedRows();
    const existingCreate = unresolved.find((row) => row.kind === "stocktake_create");
    if (existingCreate?.state === "failed") return { status: "blocked" };

    const sessionId = runtime.nextOperationId("stocktake");
    const queued = existingCreate ?? await runtime.enqueue({
      operationId: runtime.nextOperationId("stocktake-create"),
      kind: "stocktake_create",
      payload: { sessionId, ...(locationScope === undefined ? {} : { locationScope }) },
    });

    await runtime.refreshLocal();
    let dispatched: ReplayDispatchResult | null;
    try {
      dispatched = await runtime.replayThrough(queued.operation_id);
    } finally {
      await runtime.refreshLocal();
    }

    if (!dispatched) {
      const remaining = await runtime.getOperation(queued.operation_id);
      if (remaining?.state === "failed") {
        try {
          await runtime.refreshOpenStocktakeCache();
        } catch {
          // The durable failed row remains the recovery signal if the remote refresh also fails.
        }
        await runtime.refreshLocal();
        return { status: "needs_review" };
      }
      return { status: "queued" };
    }

    if (dispatched.kind !== "stocktake_create") {
      throw new Error("Unexpected stocktake start replay result");
    }
    const stocktake = dispatched.result as StocktakeSession;
    return {
      status: "active",
      stocktake,
      resumed: stocktake.id !== dispatched.payload.sessionId,
    };
  }

  async function reviewItem(args: {
    stocktakeId: string;
    item: StocktakeItem;
    action: "count" | "skip";
    countedRemaining?: number;
    afterEnqueue?: () => void;
  }): Promise<StocktakeItemOutcome> {
    const operationId = runtime.nextOperationId("stocktake-item");
    await runtime.enqueue({
      operationId,
      kind: "stocktake_item_update",
      payload: {
        sessionId: args.stocktakeId,
        itemId: args.item.id,
        action: args.action,
        ...(args.action === "count" ? { countedRemaining: args.countedRemaining } : {}),
        expectedState: args.item.state,
        ...(args.item.state === "counted" ? { expectedCountedRemaining: args.item.countedRemaining } : {}),
      },
    });
    args.afterEnqueue?.();

    await runtime.refreshLocal();
    const dispatched = await runtime.replayThrough(operationId);
    const remaining = await runtime.getOperation(operationId);
    if (remaining?.state === "failed") {
      await runtime.refreshFailed(remaining);
      await runtime.refreshLocal();
      throw new Error(remaining.last_error ?? `${args.item.displayName} stocktake update was rejected and needs recovery.`);
    }
    await runtime.refreshLocal();
    return { status: dispatched?.kind === "stocktake_item_update" ? "applied" : "queued" };
  }

  async function cancel(args: {
    stocktakeId: string;
    afterEnqueue?: () => void;
  }): Promise<CancelStocktakeOutcome> {
    const operationId = `stocktake-cancel:${args.stocktakeId}`;
    await runtime.enqueue({
      operationId,
      kind: "stocktake_cancel",
      payload: { sessionId: args.stocktakeId },
    });
    args.afterEnqueue?.();

    await runtime.refreshLocal();
    const dispatched = await runtime.replayThrough(operationId);
    const remaining = await runtime.getOperation(operationId);
    if (remaining?.state === "failed") {
      await runtime.refreshFailed(remaining);
      await runtime.refreshLocal();
      throw new Error(remaining.last_error ?? "Stocktake cancellation was rejected and needs recovery.");
    }
    await runtime.refreshLocal();
    return { status: dispatched?.kind === "stocktake_cancel" ? "cancelled" : "queued" };
  }

  async function apply(stocktakeId: string): Promise<ApplyStocktakeOutcome> {
    const operationId = `stocktake-apply:${stocktakeId}`;
    await runtime.enqueue({
      operationId,
      kind: "stocktake_apply",
      payload: { sessionId: stocktakeId },
    });
    await runtime.refreshLocal();
    const dispatched = await runtime.replayThrough(operationId);
    const remaining = await runtime.getOperation(operationId);
    if (remaining?.state === "failed") {
      await runtime.refreshFailed(remaining);
      await runtime.refreshLocal();
      if (remaining.last_error?.includes("snapshot is stale")) {
        throw new Error("Stock changed since this stocktake began. Cancel this stocktake and start a new one before applying changes.");
      }
      throw new Error(remaining.last_error ?? "Stocktake apply was rejected and needs recovery.");
    }

    await runtime.refreshLocal();
    if (!dispatched || dispatched.kind !== "stocktake_apply") return { status: "queued" };

    const applied = dispatched.result as { result: { corrections: unknown[] } };
    return { status: "applied", correctionCount: applied.result.corrections.length };
  }

  return { start, reviewItem, cancel, apply };
}
