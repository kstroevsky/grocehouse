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

test("action error messages preserve Error messages and stringify other failures", () => {
  assert.equal(actionErrorMessage(new Error("Network unavailable")), "Network unavailable");
  assert.equal(actionErrorMessage("offline"), "offline");
  assert.equal(actionErrorMessage(503), "503");
});
