import pg from "pg";
import { parseArgs } from "node:util";
import {
  inspectOperations,
  unavailableOperations,
  type OperationsReport,
} from "../packages/core/infrastructure/operations-report.js";
import {
  assertWorkerHealthy,
  type WorkerService,
} from "../packages/core/infrastructure/worker-health.js";

async function run(): Promise<OperationsReport> {
  let maxWaitSeconds: number, worker: WorkerService | undefined;
  try {
    const { values } = parseArgs({
      options: {
        "max-wait-seconds": { type: "string", default: "300" },
        worker: { type: "string" },
      },
    });
    if (
      !/^\d+$/.test(values["max-wait-seconds"]) ||
      !Number.isSafeInteger(Number(values["max-wait-seconds"])) ||
      Number(values["max-wait-seconds"]) > 86400 ||
      (values.worker !== undefined &&
        values.worker !== "video" &&
        values.worker !== "webhooks")
    )
      return unavailableOperations("INVALID_ARGUMENT");
    maxWaitSeconds = Number(values["max-wait-seconds"]);
    worker = values.worker;
  } catch {
    return unavailableOperations("INVALID_ARGUMENT");
  }
  let database: pg.Pool | undefined;
  try {
    const { config } = await import(
      "../packages/core/infrastructure/config.js"
    );
    database = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 1,
      connectionTimeoutMillis: 3000,
      query_timeout: 3000,
    });
    database.on("error", () => {});
    const client = await database.connect();
    let report: OperationsReport;
    try {
      report = await inspectOperations(client, { maxWaitSeconds });
    } finally {
      client.release();
    }
    if (worker && report.collection_status === "complete") {
      let ready = false;
      try {
        await assertWorkerHealthy(worker);
        ready = true;
      } catch {
        /* Local progress is unavailable. */
      }
      report.worker_progress = { scope: "local", service: worker, ready };
      if (!ready)
        report.signals.push({
          code: "LOCAL_WORKER_NOT_READY",
          service: worker,
        });
    }
    return report;
  } catch {
    return unavailableOperations(
      database ? "DATABASE_UNAVAILABLE" : "CONFIGURATION_UNAVAILABLE",
    );
  } finally {
    await database?.end().catch(() => {});
  }
}
const report = await run();
console.log(JSON.stringify(report));
process.exitCode =
  report.collection_status === "unavailable"
    ? 2
    : report.signals.length
      ? 1
      : 0;
