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

test("mobile household lifecycle publishes local recovery before replay and remote refresh", async () => {
  const database = { name: "household" };
  const appState = createAppState("active");
  const events: string[] = [];
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let markStartupSyncComplete!: () => void;
  const startupSyncComplete = new Promise<void>((resolve) => {
    markStartupSyncComplete = resolve;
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
        markStartupSyncComplete();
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
  await startupSyncComplete;
  cleanup();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(events, [
    "open",
    "recover",
    "refresh-local",
    "ready",
    "replay",
    "refresh-local",
    "refresh-remote",
    "close",
  ]);
});

test("mobile household lifecycle defers close until post-publication replay settles", async () => {
  const database = { name: "household" };
  const appState = createAppState("active");
  const events: string[] = [];
  let releaseReplay!: () => void;
  const replay = new Promise<void>((resolve) => {
    releaseReplay = resolve;
  });
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const lifecycle = createMobileHouseholdLifecycle<TestDatabase, TestState>({
    openDatabase: async () => database,
    recoverInterruptedOperations: async () => undefined,
    createRuntime: () => ({
      refreshLocal: async () => undefined,
      replayQueuedOperations: async () => {
        events.push("replay-start");
        await replay;
        events.push("replay-end");
        return { succeeded: 0, failed: 0 };
      },
      refreshRemote: async () => undefined,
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
  });

  const cleanup = lifecycle.initialize();
  await ready;
  cleanup();
  await Promise.resolve();

  assert.deepEqual(events, ["ready", "replay-start"]);

  releaseReplay();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["ready", "replay-start", "replay-end", "close"]);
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

test("mobile household lifecycle waits for foreground synchronization before closing the database", async () => {
  const database = { name: "household" };
  const appState = createAppState("background");
  const events: string[] = [];
  let markReady!: () => void;
  let markStartupComplete!: () => void;
  let markSyncStarted!: () => void;
  let releaseSync!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const startupComplete = new Promise<void>((resolve) => { markStartupComplete = resolve; });
  const syncStarted = new Promise<void>((resolve) => { markSyncStarted = resolve; });
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });

  const lifecycle = createMobileHouseholdLifecycle<TestDatabase, TestState>({
    openDatabase: async () => database,
    recoverInterruptedOperations: async () => undefined,
    createRuntime: () => ({
      refreshLocal: async () => undefined,
      replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
      refreshRemote: async () => {
        markStartupComplete();
      },
      synchronizeHouseholdState: async () => {
        events.push("sync-start");
        markSyncStarted();
        await syncGate;
        events.push("sync-end");
        return { succeeded: 0, failed: 0 };
      },
    }),
    appState: appState.source,
    appStateRef: appState.ref,
    activeState: "active",
    closeDatabase: async () => {
      events.push("close");
    },
    onDatabase: () => markReady(),
    onError: (reason) => assert.fail(`Unexpected lifecycle error: ${String(reason)}`),
  });

  const cleanupInitialization = lifecycle.initialize();
  await Promise.all([ready, startupComplete]);
  const cleanupForeground = lifecycle.subscribeForeground(database);
  appState.emit("active");
  await syncStarted;

  cleanupForeground();
  cleanupInitialization();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["sync-start"]);

  releaseSync();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["sync-start", "sync-end", "close"]);
});
