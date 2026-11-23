import assert from "node:assert/strict";
import test from "node:test";
import {
  actionErrorMessage,
  createMobileActionFeedbackActions,
} from "../mobileActionFeedback";

test("busy action feedback clears stale feedback while work runs and resets busy after success", async () => {
  const state = {
    busy: false,
    message: "Previous message" as string | null,
    error: "Previous error" as string | null,
  };
  const actions = createMobileActionFeedbackActions({
    setBusy: (busy) => { state.busy = busy; },
    setMessage: (message) => { state.message = message; },
    setError: (error) => { state.error = error; },
  });

  const succeeded = await actions.runBusy(async () => {
    assert.equal(state.busy, true);
    assert.equal(state.message, null);
    assert.equal(state.error, null);
  });

  assert.equal(succeeded, true);
  assert.equal(state.busy, false);
  assert.equal(state.message, null);
  assert.equal(state.error, null);
});

test("busy action feedback captures failures and resets busy", async () => {
  const state = {
    busy: false,
    message: "Previous message" as string | null,
    error: null as string | null,
  };
  const actions = createMobileActionFeedbackActions({
    setBusy: (busy) => { state.busy = busy; },
    setMessage: (message) => { state.message = message; },
    setError: (error) => { state.error = error; },
  });

  const succeeded = await actions.runBusy(async () => {
    throw new Error("Request failed");
  });

  assert.equal(succeeded, false);
  assert.equal(state.busy, false);
  assert.equal(state.message, null);
  assert.equal(state.error, "Request failed");
});

test("busy remains active until every overlapping action has settled", async () => {
  const busyStates: boolean[] = [];
  let finishFirst!: () => void;
  let finishSecond!: () => void;
  const first = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const second = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });
  const actions = createMobileActionFeedbackActions({
    setBusy: (busy) => busyStates.push(busy),
    setMessage: () => undefined,
    setError: () => undefined,
  });

  const firstRun = actions.runBusy(() => first);
  const secondRun = actions.runBusy(() => second);
  finishFirst();
  await firstRun;

  assert.equal(busyStates.at(-1), true);

  finishSecond();
  await secondRun;

  assert.equal(busyStates.at(-1), false);
});

test("busy overlap survives action recreation across a React rerender", async () => {
  const busyStates: boolean[] = [];
  const activity = { activeBusyActions: 0 };
  const bindings = {
    setBusy: (busy: boolean) => busyStates.push(busy),
    setMessage: () => undefined,
    setError: () => undefined,
  };
  let finishFirst!: () => void;
  let finishSecond!: () => void;
  const first = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const second = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });

  const firstRenderActions = createMobileActionFeedbackActions(bindings, activity);
  const firstRun = firstRenderActions.runBusy(() => first);
  const secondRenderActions = createMobileActionFeedbackActions(bindings, activity);
  const secondRun = secondRenderActions.runBusy(() => second);

  finishFirst();
  await firstRun;
  assert.equal(busyStates.at(-1), true);

  finishSecond();
  await secondRun;
  assert.equal(busyStates.at(-1), false);
});

test("action error messages preserve Error messages and stringify other failures", () => {
  assert.equal(actionErrorMessage(new Error("Network unavailable")), "Network unavailable");
  assert.equal(actionErrorMessage("offline"), "offline");
  assert.equal(actionErrorMessage(503), "503");
});
