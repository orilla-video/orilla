import type { Pool, PoolClient } from "pg";
import {
  inspectOperations,
  unavailableOperations,
  type OperationsReport,
} from "./operations-report.js";

/** Deadline includes acquisition; late acquisitions are destroyed rather than leaked. */
export async function collectOperationsMetrics(
  pool: Pick<Pool, "connect">,
  { timeoutMs = 8000 }: { timeoutMs?: number } = {},
): Promise<OperationsReport> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000)
    return unavailableOperations("INVALID_ARGUMENT");
  let client: PoolClient | undefined,
    expired = false,
    released = false;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<OperationsReport>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      if (client && !released) {
        released = true;
        client.release(true);
      }
      resolve(unavailableOperations("OBSERVATION_TIMEOUT"));
    }, timeoutMs);
    timer.unref();
  });
  const work = (async (): Promise<OperationsReport> => {
    try {
      const acquired = await pool.connect();
      if (expired) {
        acquired.release(true);
        return unavailableOperations("OBSERVATION_TIMEOUT");
      }
      client = acquired;
      return await inspectOperations(client);
    } catch {
      return unavailableOperations(
        client ? "OBSERVATION_FAILED" : "DATABASE_UNAVAILABLE",
      );
    } finally {
      if (client && !released) {
        released = true;
        client.release();
      }
    }
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
