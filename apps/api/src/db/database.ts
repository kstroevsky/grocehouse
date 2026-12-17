export interface DatabaseCursor<T extends Record<string, unknown>> extends AsyncIterable<T> {
  close(): Promise<void>;
}

export interface DatabaseCursorOptions {
  batchSize?: number;
  hold?: boolean;
}

export interface DatabaseSession {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  openCursor?<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    options?: DatabaseCursorOptions,
  ): Promise<DatabaseCursor<T>>;
  // Commit a transaction while keeping its connection alive for holdable cursors.
  commit?(): Promise<void>;
  kind: "postgres" | "pglite";
}

export interface Database extends DatabaseSession {
  transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
