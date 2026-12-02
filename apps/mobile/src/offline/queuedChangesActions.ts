import type { OutboxRecord } from "./outbox";
import { queuedChangeLabel } from "./queuedChangesWorkflow";

interface QueuedChangesActionWorkflow<Row extends OutboxRecord> {
  retryQueuedChanges(): Promise<{ recovered: number; failed: number }>;
  discardFailedQueuedChange(
    row: Row,
  ): Promise<{ status: "protected" } | { status: "discarded"; recovered: number }>;
  syncHouseholdNow(): Promise<{ failed: number; pending: number }>;
}

export interface QueuedChangesActionsRuntime<Row extends OutboxRecord = OutboxRecord> {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  beforeRetryQueuedChanges?(): Promise<void>;
  workflow: QueuedChangesActionWorkflow<Row>;
  setMessage(message: string): void;
}

export function createQueuedChangesActions<Row extends OutboxRecord>(runtime: QueuedChangesActionsRuntime<Row>) {
  async function retryQueuedChanges(): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.beforeRetryQueuedChanges?.();
      const { recovered, failed } = await runtime.workflow.retryQueuedChanges();
      runtime.setMessage(
        failed === 0
          ? `Recovered ${recovered} queued change${recovered === 1 ? "" : "s"}`
          : `Recovered ${recovered} · ${failed} failed change${failed === 1 ? "" : "s"} still need review`,
      );
    });
  }

  async function discardFailedQueuedChange(row: Row): Promise<void> {
    await runtime.runBusy(async () => {
      const result = await runtime.workflow.discardFailedQueuedChange(row);
      if (result.status === "protected") return;
      const message = row.kind === "receipt_manual_intake_recover"
        ? "Discarded failed manual receipt recovery · restored receipt analysis"
        : `Discarded failed ${queuedChangeLabel(row.kind)}`;
      runtime.setMessage(
        result.recovered > 0
          ? `${message} · recovered ${result.recovered} queued change${result.recovered === 1 ? "" : "s"}`
          : message,
      );
    });
  }

  async function syncHouseholdNow(): Promise<void> {
    await runtime.runBusy(async () => {
      const { failed, pending } = await runtime.workflow.syncHouseholdNow();
      runtime.setMessage(
        failed > 0
          ? `Household refreshed · ${failed} failed change${failed === 1 ? "" : "s"} still need review`
          : pending > 0
            ? `Household refreshed · ${pending} change${pending === 1 ? "" : "s"} still queued`
            : "Household data synced",
      );
    });
  }

  return {
    retryQueuedChanges,
    discardFailedQueuedChange,
    syncHouseholdNow,
  };
}
