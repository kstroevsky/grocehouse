import assert from "node:assert/strict";
import test from "node:test";
import {
  initializeHouseholdDatabase,
  subscribeToForegroundSync,
  type AppStateChangeSource,
} from "../householdLifecycle";

type TestDatabase = { name: string };
type TestAppState = "active" | "background" | "inactive";

function createAppStateSource() {
  let listener: ((nextState: TestAppState) => void) | null = null;
  let removed = false;

  const source: AppStateChangeSource<TestAppState> = {
    addEventListener(_event, nextListener) {
      listener = nextListener;
      return {
        remove() {
          removed = true;
          listener = null;
        },
      };
    },
  };

  return {
    source,
    emit(nextState: TestAppState) {
      listener?.(nextState);
    },
    wasRemoved() {
      return removed;
    },
  };
}

test("database startup publishes recovered local state before replay and remote refresh", async () => {
  const database = { name: "household" };
  const events: string[] = [];

  await initializeHouseholdDatabase({
    openDatabase: async () => {
      events.push("open");
      return database;
    },
    isActive: () => true,
    recoverInterruptedOperations: async (openedDatabase) => {
      assert.equal(openedDatabase, database);
      events.push("recover");
    },
    refreshLocal: async () => {
      events.push("refresh-local");
    },
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 2, failed: 0 };
    },
    refreshRemote: async () => {
      events.push("refresh-remote");
    },
    onDatabase: (openedDatabase) => {
      assert.equal(openedDatabase, database);
      events.push("ready");
    },
    onError: (reason) => assert.fail(`Unexpected startup error: ${String(reason)}`),
  });

  assert.deepEqual(events, [
    "open",
    "recover",
    "refresh-local",
    "ready",
    "replay",
    "refresh-local",
    "refresh-remote",
  ]);
});

test("database startup becomes ready while replay is still stalled", async () => {
  let releaseReplay!: () => void;
  const replay = new Promise<void>((resolve) => {
    releaseReplay = resolve;
  });
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const events: string[] = [];

  const startup = initializeHouseholdDatabase({
    openDatabase: async () => ({ name: "household" }),
    isActive: () => true,
    recoverInterruptedOperations: async () => undefined,
    refreshLocal: async () => undefined,
    replayQueuedOperations: async () => {
      events.push("replay-start");
      await replay;
      events.push("replay-end");
      return { succeeded: 0, failed: 0 };
    },
    refreshRemote: async () => undefined,
    onDatabase: () => {
      events.push("ready");
      markReady();
    },
    onError: (reason) => assert.fail(`Unexpected startup error: ${String(reason)}`),
  });

  await ready;
  assert.deepEqual(events, ["ready", "replay-start"]);

  releaseReplay();
  await startup;
});

test("remote refresh failure is reported while the recovered local database becomes ready", async () => {
  const database = { name: "household" };
  const remoteFailure = new Error("Household service unavailable");
  const errors: unknown[] = [];
  let readyDatabase: TestDatabase | null = null;

  await initializeHouseholdDatabase({
    openDatabase: async () => database,
    isActive: () => true,
    recoverInterruptedOperations: async () => undefined,
    refreshLocal: async () => undefined,
    replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
    refreshRemote: async () => {
      throw remoteFailure;
    },
    onDatabase: (openedDatabase) => {
      readyDatabase = openedDatabase;
    },
    onError: (reason) => errors.push(reason),
  });

  assert.deepEqual(errors, [remoteFailure]);
  assert.equal(readyDatabase, database);
});

test("a failed local recovery step stops startup and reports the failure", async () => {
  const recoveryFailure = new Error("SQLite recovery failed");
  const errors: unknown[] = [];
  let replayed = false;
  let becameReady = false;
  let closed = false;

  await initializeHouseholdDatabase({
    openDatabase: async () => ({ name: "household" }),
    isActive: () => true,
    recoverInterruptedOperations: async () => {
      throw recoveryFailure;
    },
    refreshLocal: async () => undefined,
    replayQueuedOperations: async () => {
      replayed = true;
      return { succeeded: 0, failed: 0 };
    },
    refreshRemote: async () => undefined,
    closeDatabase: async () => {
      closed = true;
    },
    onDatabase: () => {
      becameReady = true;
    },
    onError: (reason) => errors.push(reason),
  });

  assert.deepEqual(errors, [recoveryFailure]);
  assert.equal(replayed, false);
  assert.equal(becameReady, false);
  assert.equal(closed, true);
});

test("database resolution after unmount does not start recovery or update UI state", async () => {
  const database = { name: "household" };
  let resolveDatabase!: (openedDatabase: TestDatabase) => void;
  const opening = new Promise<TestDatabase>((resolve) => {
    resolveDatabase = resolve;
  });
  let active = true;
  const events: string[] = [];

  const startup = initializeHouseholdDatabase({
    openDatabase: () => opening,
    isActive: () => active,
    recoverInterruptedOperations: async () => {
      events.push("recover");
    },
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
    closeDatabase: async () => {
      events.push("close");
    },
    onDatabase: () => events.push("ready"),
    onError: () => events.push("error"),
  });

  active = false;
  resolveDatabase(database);
  await startup;

  assert.deepEqual(events, ["close"]);
});

test("startup cleanup during recovery prevents later refresh, replay, remote sync, and publication", async () => {
  let active = true;
  let markRecoveryStarted!: () => void;
  let finishRecovery!: () => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    markRecoveryStarted = resolve;
  });
  const recovery = new Promise<void>((resolve) => {
    finishRecovery = resolve;
  });
  const events: string[] = [];

  const startup = initializeHouseholdDatabase({
    openDatabase: async () => ({ name: "household" }),
    isActive: () => active,
    recoverInterruptedOperations: () => {
      events.push("recover");
      markRecoveryStarted();
      return recovery;
    },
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
    closeDatabase: async () => {
      events.push("close");
    },
    onDatabase: () => events.push("ready"),
    onError: () => events.push("error"),
  });

  await recoveryStarted;
  active = false;
  finishRecovery();
  await startup;

  assert.deepEqual(events, ["recover", "close"]);
});

test("a startup failure after unmount is not reported to an inactive screen", async () => {
  const recoveryFailure = new Error("SQLite recovery failed");
  let active = true;
  let markRecoveryStarted!: () => void;
  let rejectRecovery!: (reason: Error) => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    markRecoveryStarted = resolve;
  });
  const recovery = new Promise<void>((_resolve, reject) => {
    rejectRecovery = reject;
  });
  const errors: unknown[] = [];

  const startup = initializeHouseholdDatabase({
    openDatabase: async () => ({ name: "household" }),
    isActive: () => active,
    recoverInterruptedOperations: () => {
      markRecoveryStarted();
      return recovery;
    },
    refreshLocal: async () => undefined,
    replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
    refreshRemote: async () => undefined,
    onDatabase: () => undefined,
    onError: (reason) => errors.push(reason),
  });

  await recoveryStarted;
  active = false;
  rejectRecovery(recoveryFailure);
  await startup;

  assert.deepEqual(errors, []);
});

test("a remote refresh failure after unmount does not report an error after local state was published", async () => {
  const remoteFailure = new Error("Household service unavailable");
  let active = true;
  let markRemoteStarted!: () => void;
  let rejectRemote!: (reason: Error) => void;
  const remoteStarted = new Promise<void>((resolve) => {
    markRemoteStarted = resolve;
  });
  const remoteRefresh = new Promise<void>((_resolve, reject) => {
    rejectRemote = reject;
  });
  const errors: unknown[] = [];
  let becameReady = false;

  const startup = initializeHouseholdDatabase({
    openDatabase: async () => ({ name: "household" }),
    isActive: () => active,
    recoverInterruptedOperations: async () => undefined,
    refreshLocal: async () => undefined,
    replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
    refreshRemote: () => {
      markRemoteStarted();
      return remoteRefresh;
    },
    onDatabase: () => {
      becameReady = true;
    },
    onError: (reason) => errors.push(reason),
  });

  await remoteStarted;
  active = false;
  rejectRemote(remoteFailure);
  await startup;

  assert.deepEqual(errors, []);
  assert.equal(becameReady, true);
});

test("foreground synchronization runs only when the app transitions into active", async () => {
  const database = { name: "household" };
  const appState = createAppStateSource();
  const appStateRef = { current: "active" as TestAppState };
  const synchronized: TestDatabase[] = [];
  const errors: unknown[] = [];

  const unsubscribe = subscribeToForegroundSync({
    appState: appState.source,
    appStateRef,
    activeState: "active",
    database,
    synchronize: async (openedDatabase) => {
      synchronized.push(openedDatabase);
    },
    onError: (reason) => errors.push(reason),
  });

  appState.emit("active");
  appState.emit("background");
  appState.emit("inactive");
  appState.emit("active");
  appState.emit("active");
  appState.emit("background");
  appState.emit("active");
  await Promise.resolve();

  unsubscribe();

  assert.deepEqual(synchronized, [database, database]);
  assert.deepEqual(errors, []);
  assert.equal(appStateRef.current, "active");
  assert.equal(appState.wasRemoved(), true);
});

test("foreground synchronization reports errors while the subscription is active", async () => {
  const failure = new Error("Foreground synchronization failed");
  const appState = createAppStateSource();
  const errors: unknown[] = [];

  const unsubscribe = subscribeToForegroundSync({
    appState: appState.source,
    appStateRef: { current: "background" as TestAppState },
    activeState: "active",
    database: { name: "household" },
    synchronize: async () => {
      throw failure;
    },
    onError: (reason) => errors.push(reason),
  });

  appState.emit("active");
  await Promise.resolve();
  unsubscribe();

  assert.deepEqual(errors, [failure]);
});

test("foreground synchronization suppresses stale errors after the subscription is removed", async () => {
  const failure = new Error("Foreground synchronization failed");
  const appState = createAppStateSource();
  let rejectSynchronization!: (reason: Error) => void;
  const synchronization = new Promise<void>((_resolve, reject) => {
    rejectSynchronization = reject;
  });
  const errors: unknown[] = [];

  const unsubscribe = subscribeToForegroundSync({
    appState: appState.source,
    appStateRef: { current: "background" as TestAppState },
    activeState: "active",
    database: { name: "household" },
    synchronize: () => synchronization,
    onError: (reason) => errors.push(reason),
  });

  appState.emit("active");
  unsubscribe();
  rejectSynchronization(failure);
  await Promise.resolve();

  assert.deepEqual(errors, []);
  assert.equal(appState.wasRemoved(), true);
});
