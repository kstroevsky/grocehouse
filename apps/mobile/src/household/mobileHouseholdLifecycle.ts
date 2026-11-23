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
  function initialize(): () => void {
    let active = true;
    let publishedDatabase: Database | null = null;
    void initializeHouseholdDatabase<Database>({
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
    });

    return () => {
      active = false;
      if (publishedDatabase !== null) {
        const database = publishedDatabase;
        publishedDatabase = null;
        void dependencies.closeDatabase(database).catch(() => undefined);
      }
    };
  }

  function subscribeForeground(database: Database): () => void {
    return subscribeToForegroundSync({
      appState: dependencies.appState,
      appStateRef: dependencies.appStateRef,
      activeState: dependencies.activeState,
      database,
      synchronize: (nextDatabase) => dependencies.createRuntime(nextDatabase).synchronizeHouseholdState(),
      onError: dependencies.onError,
    });
  }

  return { initialize, subscribeForeground };
}
