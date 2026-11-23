export interface AppStateSubscription {
  remove(): void;
}

export interface AppStateChangeSource<State extends string> {
  addEventListener(
    event: "change",
    listener: (nextState: State) => void,
  ): AppStateSubscription;
}

export interface MutableState<State> {
  current: State;
}

export interface HouseholdDatabaseBootstrap<Database> {
  openDatabase(): Promise<Database>;
  isActive(): boolean;
  recoverInterruptedOperations(database: Database): Promise<void>;
  refreshLocal(database: Database): Promise<void>;
  replayQueuedOperations(database: Database): Promise<unknown>;
  refreshRemote(database: Database): Promise<void>;
  closeDatabase?(database: Database): Promise<void>;
  onDatabase(database: Database): void;
  onError(reason: unknown): void;
}

export async function initializeHouseholdDatabase<Database>(
  dependencies: HouseholdDatabaseBootstrap<Database>,
): Promise<void> {
  let database: Database | null = null;
  let published = false;
  try {
    database = await dependencies.openDatabase();
    if (!dependencies.isActive()) return;

    await dependencies.recoverInterruptedOperations(database);
    if (!dependencies.isActive()) return;
    await dependencies.refreshLocal(database);
    if (!dependencies.isActive()) return;
    await dependencies.replayQueuedOperations(database);
    if (!dependencies.isActive()) return;
    await dependencies.refreshLocal(database);
    if (!dependencies.isActive()) return;

    try {
      await dependencies.refreshRemote(database);
    } catch (reason) {
      if (dependencies.isActive()) dependencies.onError(reason);
    }

    if (dependencies.isActive()) {
      dependencies.onDatabase(database);
      published = true;
    }
  } catch (reason) {
    if (dependencies.isActive()) dependencies.onError(reason);
  } finally {
    if (database !== null && !published && dependencies.closeDatabase) {
      try {
        await dependencies.closeDatabase(database);
      } catch (reason) {
        if (dependencies.isActive()) dependencies.onError(reason);
      }
    }
  }
}

export interface ForegroundSyncSubscription<Database, State extends string> {
  appState: AppStateChangeSource<State>;
  appStateRef: MutableState<State>;
  activeState: State;
  database: Database;
  synchronize(database: Database): Promise<unknown>;
  onError(reason: unknown): void;
}

export function subscribeToForegroundSync<Database, State extends string>(
  dependencies: ForegroundSyncSubscription<Database, State>,
): () => void {
  let active = true;
  const subscription = dependencies.appState.addEventListener("change", (nextState) => {
    if (!active) return;

    const becameActive = dependencies.appStateRef.current !== dependencies.activeState
      && nextState === dependencies.activeState;
    dependencies.appStateRef.current = nextState;
    if (!becameActive) return;

    void dependencies.synchronize(dependencies.database).catch((reason: unknown) => {
      if (active) dependencies.onError(reason);
    });
  });

  return () => {
    active = false;
    subscription.remove();
  };
}
