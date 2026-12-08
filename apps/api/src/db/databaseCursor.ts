import type { DatabaseCursor, DatabaseCursorOptions } from "./database.js";

type QueryRows = <T extends Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

let nextCursorId = 0;

export async function openDatabaseCursor<T extends Record<string, unknown>>(
  query: QueryRows,
  sql: string,
  params: unknown[] = [],
  options: DatabaseCursorOptions = {},
): Promise<DatabaseCursor<T>> {
  const batchSize = options.batchSize ?? 64;
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0 || batchSize > 1_000) {
    throw new RangeError("Database cursor batch size must be an integer between 1 and 1000");
  }

  const cursorName = `grocehouse_cursor_${++nextCursorId}`;
  const quotedCursorName = `"${cursorName}"`;
  const holdClause = options.hold ? " WITH HOLD" : "";
  await query(`DECLARE ${quotedCursorName} NO SCROLL CURSOR${holdClause} FOR ${sql}`, params);

  let closed = false;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let operationTail: Promise<void> = Promise.resolve();

  async function withCursorLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async function close(): Promise<void> {
    if (closed) return;
    if (closePromise) return closePromise;
    closing = true;
    closePromise = withCursorLock(async () => {
      if (closed) return;
      await query(`CLOSE ${quotedCursorName}`);
      closed = true;
    });
    try {
      await closePromise;
    } finally {
      closePromise = undefined;
      if (!closed) closing = false;
    }
  }

  return {
    close,
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      let failed = false;
      try {
        while (!closed) {
          const result = await withCursorLock(async () => {
            if (closed || closing) return { rows: [] as T[] };
            return query<T>(`FETCH FORWARD ${batchSize} FROM ${quotedCursorName}`);
          });
          if (result.rows.length === 0) break;
          for (const row of result.rows) {
            if (closed || closing) break;
            yield row;
          }
          if (closed || closing) break;
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!closed) {
          try {
            await close();
          } catch (error) {
            if (!failed) throw error;
          }
        }
      }
    },
  };
}

export function trackDatabaseCursor<T extends Record<string, unknown>>(
  cursor: DatabaseCursor<T>,
  onClose: (error?: unknown) => void | Promise<void>,
): DatabaseCursor<T> {
  let closed = false;
  let closePromise: Promise<void> | undefined;

  async function close(): Promise<void> {
    if (closePromise) return closePromise;
    if (closed) return;
    closePromise = (async () => {
      let closeFailed = false;
      let closeError: unknown;
      try {
        await cursor.close();
      } catch (error) {
        closeFailed = true;
        closeError = error;
      }
      closed = true;
      let callbackError: unknown;
      try {
        await onClose(closeFailed ? closeError : undefined);
      } catch (error) {
        callbackError = error;
      }
      if (closeFailed && callbackError !== undefined) {
        throw new AggregateError([closeError, callbackError], "Database cursor cleanup failed");
      }
      if (closeFailed) throw closeError;
      if (callbackError !== undefined) throw callbackError;
    })();
    try {
      await closePromise;
    } finally {
      closePromise = undefined;
    }
  }

  return {
    close,
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      if (closed) return;
      let iterationFailed = false;
      let iterationError: unknown;
      try {
        for await (const row of cursor) yield row;
      } catch (error) {
        iterationFailed = true;
        iterationError = error;
        throw error;
      } finally {
        try {
          await close();
        } catch (closeError) {
          if (iterationFailed) {
            throw new AggregateError([iterationError, closeError], "Database cursor iteration and cleanup failed");
          }
          throw closeError;
        }
      }
    },
  };
}
