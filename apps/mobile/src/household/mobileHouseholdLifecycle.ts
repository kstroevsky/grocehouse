import {
  initializeHouseholdDatabase,
  subscribeToForegroundSync,
  type AppStateChangeSource,
  type MutableState,
} from "./householdLifecycle";

export interface MobileHouseholdLifecycleRuntime {
  refreshLocal(): Promise<void>;
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  refreshRemote(): Promise<void>;
  synchronizeHouseholdState(): Promise<{ succeeded: number; failed: number }>;
}

export interface MobileHouseholdLifecycleDependencies<Database, State extends string> {
  openDatabase(): Promise<Database>;
  recoverInterruptedOperations(database: Database): Promise<void>;
  createRuntime(database: Database): MobileHouseholdLifecycleRuntime;
  appState: AppStateChangeSource<State>;
  appStateRef: MutableState<State>;
  activeState: State;
  closeDatabase(database: Database): Promise<void>;
  onDatabase(database: Database): void;
  onError(reason: unknown): void;
}

export function createMobileHouseholdLifecycle<Database, State extends string>(
  dependencies: MobileHouseholdLifecycleDependencies<Database, State>,
) {
  const activeWork = new Set<Promise<unknown>>();
  let databaseToClose: Database | null = null;
  let closeStarted = false;
  let closePromise: Promise<void> | null = null;
  let cleanupInitialization: (() => void) | null = null;

  function closeWhenIdle(): void {
    if (databaseToClose === null || closeStarted || activeWork.size > 0) return;
    const database = databaseToClose;
    databaseToClose = null;
    closeStarted = true;
    closePromise = dependencies.closeDatabase(database).catch(() => undefined);
  }

  function trackWork<Result>(work: Promise<Result>): Promise<Result> {
    let tracked!: Promise<Result>;
    tracked = work.finally(() => {
      activeWork.delete(tracked);
      closeWhenIdle();
    });
    activeWork.add(tracked);
    return tracked;
  }

  function requestClose(database: Database): void {
    if (databaseToClose === null && !closeStarted) databaseToClose = database;
    closeWhenIdle();
  }

  function initialize(): () => void {
    let active = true;
    let publishedDatabase: Database | null = null;
    void trackWork(initializeHouseholdDatabase<Database>({
      openDatabase: dependencies.openDatabase,
      isActive: () => active,
      recoverInterruptedOperations: dependencies.recoverInterruptedOperations,
      refreshLocal: (database) => dependencies.createRuntime(database).refreshLocal(),
      replayQueuedOperations: (database) => dependencies.createRuntime(database).replayQueuedOperations(),
      refreshRemote: (database) => dependencies.createRuntime(database).refreshRemote(),
      closeDatabase: dependencies.closeDatabase,
      onDatabase: (database) => {
        publishedDatabase = database;
        dependencies.onDatabase(database);
      },
      onError: dependencies.onError,
    }));

    const cleanup = () => {
      active = false;
      if (publishedDatabase !== null) {
        const database = publishedDatabase;
        publishedDatabase = null;
        requestClose(database);
      }
    };
    cleanupInitialization = cleanup;
    return cleanup;
  }

  function subscribeForeground(database: Database): () => void {
    return subscribeToForegroundSync({
      appState: dependencies.appState,
      appStateRef: dependencies.appStateRef,
      activeState: dependencies.activeState,
      database,
      synchronize: (nextDatabase) => {
        if (databaseToClose !== null || closeStarted) return Promise.resolve();
        return trackWork(dependencies.createRuntime(nextDatabase).synchronizeHouseholdState());
      },
      onError: dependencies.onError,
    });
  }

  async function shutdown(): Promise<void> {
    cleanupInitialization?.();
    await Promise.allSettled([...activeWork]);
    closeWhenIdle();
    if (closePromise) await closePromise;
  }

  return { initialize, subscribeForeground, shutdown };
}
