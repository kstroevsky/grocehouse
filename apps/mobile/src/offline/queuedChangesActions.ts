import type { OutboxRecord } from "./outbox";
import { queuedChangeLabel, type createQueuedChangesWorkflow } from "./queuedChangesWorkflow";

type QueuedChangesActionWorkflow<Row extends OutboxRecord> = ReturnType<typeof createQueuedChangesWorkflow<Row>>;

function recoveryMessage(message: string, result: { failed: number; pending: number; refreshed?: boolean }) {
  const { failed, pending, refreshed } = result;
  const parts = [message];
  if (failed) parts.push(`${failed} failed ${failed === 1 ? "change still needs" : "changes still need"} review`);
  if (pending) parts.push(`${pending} change${pending === 1 ? "" : "s"} still queued`);
  if (refreshed === false) parts.push("Household refresh incomplete. Sync again.");
  return parts.join(" · ");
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
      const result = await runtime.workflow.retryQueuedChanges();
      const count = result.recovered;
      runtime.setMessage(recoveryMessage(`Recovered ${count} queued change${count === 1 ? "" : "s"}`, result));
    });
  }

  async function discardFailedQueuedChange(row: Row): Promise<void> {
    await runtime.runBusy(async () => {
      const result = await runtime.workflow.discardFailedQueuedChange(row);
      if (result.status === "protected") return;
      const message = row.kind === "receipt_manual_intake_recover"
        ? "Discarded failed manual receipt recovery · restored receipt analysis"
        : `Discarded failed ${queuedChangeLabel(row.kind)}`;
      runtime.setMessage(recoveryMessage(
        result.recovered > 0
          ? `${message} · recovered ${result.recovered} queued change${result.recovered === 1 ? "" : "s"}`
          : message,
        result,
      ));
    });
  }

  async function syncHouseholdNow(): Promise<void> {
    await runtime.runBusy(async () => {
      const result = await runtime.workflow.syncHouseholdNow();
      runtime.setMessage(result.failed || result.pending
        ? recoveryMessage("Household refreshed", result) : "Household data synced");
    });
  }

  return {
    retryQueuedChanges,
    discardFailedQueuedChange,
    syncHouseholdNow,
  };
}
