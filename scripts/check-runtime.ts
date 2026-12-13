import pg from "pg";
import { setTimeout as pause } from "node:timers/promises";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import {
  config,
  requireConfig,
} from "../packages/core/infrastructure/config.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import {
  assertWorkerHealthy,
  type WorkerService,
} from "../packages/core/infrastructure/worker-health.js";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    wait: { type: "boolean" },
    "allow-missing-bucket": { type: "boolean" },
    worker: { type: "string" },
  },
});
if (
  values.worker !== undefined &&
  values.worker !== "video" &&
  values.worker !== "webhooks"
)
  throw new Error("Use --worker=video or --worker=webhooks.");

requireConfig();
const database = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 1,
  connectionTimeoutMillis: 3000,
  query_timeout: 3000,
});
const waiting = values.wait;
const allowMissing = values["allow-missing-bucket"];
const deadline = Date.now() + (waiting ? 60_000 : 1);
let ready = false;
try {
  do {
    try {
      if (values.worker)
        await assertWorkerHealthy(values.worker as WorkerService);
      await database.query("SELECT 1");
      try {
        await s3.send(new HeadBucketCommand({ Bucket: config.bucket }), {
          abortSignal: AbortSignal.timeout(3000),
        });
      } catch (error) {
        if (
          !allowMissing ||
          (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode !== 404
        )
          throw error;
      }
      ready = true;
      break;
    } catch {
      if (!waiting) break;
      await pause(500);
    }
  } while (Date.now() < deadline);
} finally {
  await database.end();
  s3.destroy();
}
if (!ready) {
  console.error(
    values.worker
      ? "Worker progress or runtime dependencies are not ready."
      : "Runtime dependencies are not ready.",
  );
  process.exitCode = 1;
}
