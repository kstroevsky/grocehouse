import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakeSession } from "@groceries/domain";
import type { OutboxRow } from "../../localDb";
import {
  createMobileStocktakeActionsFromBindings,
  type MobileStocktakeData,
  type MobileStocktakeState,
} from "../mobileStocktake";

function row(operationId: string, overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    operation_id: operationId,
    kind: "stocktake_create",
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    next_retry_at: null,
    ...overrides,
  };
}

function stocktake(id = "stocktake-1"): StocktakeSession {
  return {
    id,
    state: "open",
    createdAt: "2026-11-22T12:00:00.000Z",
    items: [],
  };
}

test("mobile stocktake start keeps durable refresh and replay ordering through the feature boundary", async () => {
  const events: string[] = [];
  const ids = new Map<string, number>();
  const active = stocktake();

  const data: MobileStocktakeData = {
    unresolvedRows: async () => [],
    enqueueOperation: async (operation) => {
      events.push(`enqueue:${operation.operationId}`);
      return row(operation.operationId, { kind: operation.kind });
    },
    getOperation: async () => null,
    refreshOpenStocktakeCache: async () => {
      events.push("refresh-open-cache");
    },
  };
  const state: MobileStocktakeState = {
    runBusy: async (work) => {
      events.push("busy");
      await work();
      return true;
    },
    currentStocktake: () => null,
    stocktakeInput: () => "",
    replayThroughOperation: async (operationId) => {
      events.push(`replay:${operationId}`);
      return {
        kind: "stocktake_create",
        result: active,
        payload: { sessionId: active.id },
      };
    },
    refreshLocal: async () => {
      events.push("refresh-local");
    },
    refreshFailed: async () => undefined,
    refreshRemote: async () => undefined,
    setStocktake: (next) => events.push(`stocktake:${next.id}`),
    setStocktakeInput: (value) => events.push(`input:${value}`),
    setScreen: (screen) => events.push(`screen:${screen}`),
    setMessage: (message) => events.push(`message:${message}`),
    setError: (error) => events.push(`error:${error}`),
    nextOperationId: (prefix) => {
      const next = (ids.get(prefix) ?? 0) + 1;
      ids.set(prefix, next);
      return `${prefix}-${next}`;
    },
  };

  await createMobileStocktakeActionsFromBindings(data, state).start();

  assert.deepEqual(events, [
    "busy",
    "enqueue:stocktake-create-1",
    "refresh-local",
    "replay:stocktake-create-1",
    "refresh-local",
    "stocktake:stocktake-1",
    "input:",
    "screen:stocktake",
    "message:Stocktake started",
  ]);
});

test("mobile stocktake start refreshes the open-session cache when durable replay fails", async () => {
  const events: string[] = [];
  const failed = row("stocktake-create-1", { state: "failed", last_error: "stale" });
  const data: MobileStocktakeData = {
    unresolvedRows: async () => [],
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    getOperation: async () => failed,
    refreshOpenStocktakeCache: async () => {
      events.push("refresh-open-cache");
    },
  };
  const state: MobileStocktakeState = {
    runBusy: async (work) => {
      await work();
      return true;
    },
    currentStocktake: () => null,
    stocktakeInput: () => "",
    replayThroughOperation: async () => null,
    refreshLocal: async () => {
      events.push("refresh-local");
    },
    refreshFailed: async () => undefined,
    refreshRemote: async () => undefined,
    setStocktake: () => undefined,
    setStocktakeInput: () => undefined,
    setScreen: () => undefined,
    setMessage: (message) => events.push(`message:${message}`),
    setError: () => undefined,
    nextOperationId: (prefix) => `${prefix}-1`,
  };

  await createMobileStocktakeActionsFromBindings(data, state).start();

  assert.deepEqual(events, [
    "refresh-local",
    "refresh-local",
    "refresh-open-cache",
    "refresh-local",
    "message:Stocktake start needs review before it can be tried again.",
  ]);
});
