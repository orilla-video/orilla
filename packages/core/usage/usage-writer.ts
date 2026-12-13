import pg, { type QueryResultRow } from "pg";
import type { UsageDatabase } from "./usage.js";

/** Separate, bounded write capacity so delivery accounting cannot fill the control pool. */
export function createUsageWriter(connectionString: string) {
  const connections = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 500,
    statement_timeout: 750,
    query_timeout: 1000,
    idleTimeoutMillis: 1000,
    application_name: "orilla-usage",
  });
  // An idle connection can fail independently of a request; pending receipts remain durable.
  connections.on("error", () => {});
  const active = new Set<Promise<unknown>>();
  let closed = false,
    stopping: Promise<boolean> | null = null;
  const database: UsageDatabase = {
    async query<Row extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: unknown[],
    ) {
      if (closed) throw new Error("usage_writer_closed");
      if (active.size >= 32) throw new Error("usage_write_capacity");
      const operation = connections.query<Row>(text, values);
      active.add(operation);
      try {
        return await operation;
      } finally {
        active.delete(operation);
      }
    },
  };
  function stop(): Promise<boolean> {
    if (stopping) return stopping;
    closed = true;
    const drain = Promise.allSettled([...active])
      .then(() => connections.end())
      .then(
        () => true,
        () => false,
      );
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), 1500);
    });
    stopping = Promise.race([drain, deadline]).finally(() =>
      clearTimeout(timer),
    );
    return stopping;
  }
  return { database, stop };
}
