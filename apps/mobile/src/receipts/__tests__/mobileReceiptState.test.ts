import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptLineCandidate } from "@groceries/domain";
import type { ReviewDraft } from "../../api";
import type { ReceiptSessionRow } from "../../localDb";
import { createMobileReceiptStateActions } from "../mobileReceiptState";

function session(id: string): ReceiptSessionRow {
  return {
    id,
    source_uri: `file://${id}.jpg`,
    source_name: `${id}.jpg`,
    fixture_id: null,
    server_draft_id: null,
    status: "selected",
    confirm_operation_id: null,
    updated_at: "2026-11-22T12:00:00.000Z",
  };
}

function line(id: string): ReceiptLineCandidate {
  return {
    id,
    sequence: 1,
    rawText: "Milk 1L",
    role: "stock",
    paidAmount: { minor: 199, currency: "EUR" },
  };
}

function draft(id: string): ReviewDraft {
  return {
    id,
    storeName: "Store",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: { minor: 199, currency: "EUR" },
    parser: { provider: "fixture", version: "1" },
    lines: [line(`${id}-line`)],
    integrityChecks: [],
    status: "review",
    reviewRevision: 1,
    productMatchRevision: 1,
  };
}

function stateSetter<T>(state: { current: T }): (update: T | ((current: T) => T)) => void {
  return (update) => {
    state.current = typeof update === "function"
      ? (update as (current: T) => T)(state.current)
      : update;
  };
}

test("active receipt session ownership advances the generation and keeps the active id synchronized", () => {
  const sessionState = { current: null as ReceiptSessionRow | null };
  const activeSessionIdRef = { current: null as string | null };
  const sessionGenerationRef = { current: 4 };
  const activeDraftIdRef = { current: null as string | null };
  const draftState = { current: null as ReviewDraft | null };
  const actions = createMobileReceiptStateActions({
    activeSessionIdRef,
    sessionGenerationRef,
    activeDraftIdRef,
    setSession: stateSetter(sessionState),
    setDraft: stateSetter(draftState),
  });

  const nextSession = session("session-2");
  actions.setActiveSession(nextSession);
  assert.equal(sessionGenerationRef.current, 5);
  assert.equal(activeSessionIdRef.current, "session-2");
  assert.equal(sessionState.current, nextSession);

  actions.setActiveSession(null);
  assert.equal(sessionGenerationRef.current, 6);
  assert.equal(activeSessionIdRef.current, null);
  assert.equal(sessionState.current, null);
});

test("active receipt draft ownership rejects stale draft updates after the active draft changes", () => {
  const sessionState = { current: null as ReceiptSessionRow | null };
  const activeSessionIdRef = { current: null as string | null };
  const sessionGenerationRef = { current: 0 };
  const activeDraftIdRef = { current: null as string | null };
  const firstDraft = draft("draft-1");
  const secondDraft = draft("draft-2");
  const staleFirstDraft = { ...firstDraft, reviewRevision: 2 };
  const currentSecondDraft = { ...secondDraft, reviewRevision: 3 };
  const draftState = { current: null as ReviewDraft | null };
  const actions = createMobileReceiptStateActions({
    activeSessionIdRef,
    sessionGenerationRef,
    activeDraftIdRef,
    setSession: stateSetter(sessionState),
    setDraft: stateSetter(draftState),
  });

  actions.setActiveDraft(firstDraft);
  assert.equal(activeDraftIdRef.current, "draft-1");
  assert.equal(draftState.current, firstDraft);

  actions.setActiveDraft(currentSecondDraft);
  actions.updateActiveDraft(staleFirstDraft);
  assert.equal(draftState.current, currentSecondDraft);

  actions.updateActiveDraft(secondDraft);
  assert.equal(draftState.current, currentSecondDraft);

  const newerSecondDraft = { ...currentSecondDraft, reviewRevision: 4 };
  actions.updateActiveDraft(newerSecondDraft);
  assert.equal(draftState.current, newerSecondDraft);
});
