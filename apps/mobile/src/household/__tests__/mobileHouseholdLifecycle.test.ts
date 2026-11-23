import assert from "node:assert/strict";
import test from "node:test";
import {
  createMobileHouseholdLifecycle,
  type MobileHouseholdLifecycleDependencies,
} from "../mobileHouseholdLifecycle";

type TestDatabase = { name: string };
type TestState = "active" | "background";

function createAppState(initial: TestState) {
  let listener: ((state: TestState) => void) | null = null;
  let removed = false;
  return {
    ref: { current: initial },
    source: {
      addEventListener: (_event: "change", nextListener: (state: TestState) => void) => {
        listener = nextListener;
        return {
          remove: () => {
            removed = true;
          },
        };
      },
    },
    emit: (state: TestState) => listener?.(state),
    removed: () => removed,
  };
}

test("mobile household lifecycle preserves startup recovery, replay, refresh, and publish ordering", async () => {
  const database = { name: "household" };
  const appState = createAppState("active");
  const events: string[] = [];
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const dependencies: MobileHouseholdLifecycleDependencies<TestDatabase, TestState> = {
    openDatabase: async () => {
      events.push("open");
      return database;
    },
    recoverInterruptedOperations: async () => {
      events.push("recover");
    },
    createRuntime: () => ({
      refreshLocal: async () => {
        events.push("refresh-local");
      },
      replayQueuedOperations: async () => {
        events.push("replay");
        return { succeeded: 1, failed: 0 };
      },
      refreshRemote: async () => {
        events.push("refresh-remote");
      },
      synchronizeHouseholdState: async () => ({ succeeded: 0, failed: 0 }),
    }),
    appState: appState.source,
    appStateRef: appState.ref,
    activeState: "active",
    closeDatabase: async () => {
      events.push("close");
    },
    onDatabase: () => {
      events.push("ready");
      markReady();
    },
    onError: (reason) => assert.fail(`Unexpected lifecycle error: ${String(reason)}`),
  };

  const cleanup = createMobileHouseholdLifecycle(dependencies).initialize();
  await ready;
  cleanup();

  assert.deepEqual(events, [
    "open",
    "recover",
    "refresh-local",
    "replay",
    "refresh-local",
    "refresh-remote",
    "ready",
    "close",
  ]);
});

test("mobile household lifecycle cleanup during recovery suppresses later runtime work and publication", async () => {
  const database = { name: "household" };
  const appState = createAppState("active");
  const events: string[] = [];
  let markRecoveryStarted!: () => void;
  let finishRecovery!: () => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    markRecoveryStarted = resolve;
  });
  const recovery = new Promise<void>((resolve) => {
    finishRecovery = resolve;
  });

  const lifecycle = createMobileHouseholdLifecycle<TestDatabase, TestState>({
    openDatabase: async () => {
      events.push("open");
      return database;
    },
    recoverInterruptedOperations: () => {
      events.push("recover");
      markRecoveryStarted();
      return recovery;
    },
    createRuntime: () => ({
      refreshLocal: async () => {
        events.push("refresh-local");
      },
      replayQueuedOperations: async () => {
        events.push("replay");
        return { succeeded: 0, failed: 0 };
      },
      refreshRemote: async () => {
        events.push("refresh-remote");
      },
      synchronizeHouseholdState: async () => ({ succeeded: 0, failed: 0 }),
    }),
    appState: appState.source,
    appStateRef: appState.ref,
    activeState: "active",
    closeDatabase: async () => {
      events.push("close");
    },
    onDatabase: () => events.push("ready"),
    onError: () => events.push("error"),
  });

  const cleanup = lifecycle.initialize();
  await recoveryStarted;
  cleanup();
  finishRecovery();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ["open", "recover", "close"]);
});

test("mobile household lifecycle routes foreground activation through the shared household runtime", async () => {
  const database = { name: "household" };
  const appState = createAppState("background");
  const events: string[] = [];
  let markSynchronized!: () => void;
  const synchronized = new Promise<void>((resolve) => {
    markSynchronized = resolve;
  });

  const lifecycle = createMobileHouseholdLifecycle<TestDatabase, TestState>({
    openDatabase: async () => database,
    recoverInterruptedOperations: async () => undefined,
    createRuntime: (nextDatabase) => ({
      refreshLocal: async () => undefined,
      replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
      refreshRemote: async () => undefined,
      synchronizeHouseholdState: async () => {
        events.push(`synchronize:${nextDatabase.name}`);
        markSynchronized();
        return { succeeded: 1, failed: 0 };
      },
    }),
    appState: appState.source,
    appStateRef: appState.ref,
    activeState: "active",
    closeDatabase: async () => undefined,
    onDatabase: () => undefined,
    onError: (reason) => assert.fail(`Unexpected lifecycle error: ${String(reason)}`),
  });

  const cleanup = lifecycle.subscribeForeground(database);
  appState.emit("active");
  await synchronized;
  cleanup();

  assert.deepEqual(events, ["synchronize:household"]);
  assert.equal(appState.removed(), true);
});
