import { pathToFileURL } from "node:url";
import { requireConfig } from "../../../packages/core/infrastructure/config.js";
import { pool } from "../../../packages/core/infrastructure/db.js";
import {
  boss,
  startQueue,
} from "../../../packages/core/infrastructure/queue.js";
import {
  registerWorkerJobs,
  jobControllerSets,
  backgroundWorkerQueues,
} from "./queue-registration.js";
import type { MediaPool } from "./media-pool.js";
import { createTemporaryStorageObserver } from "../../../packages/core/infrastructure/worker-temporary-storage.js";
import {
  startWorkerMetrics,
  type WorkerMetrics,
} from "../../../packages/core/infrastructure/worker-metrics.js";
import {
  startWorkerHeartbeat,
  queueWorkersHealthy,
  type WorkerHeartbeat,
} from "../../../packages/core/infrastructure/worker-health.js";

// Retain the established worker entrypoint exports for callers and integration tests.
export { processEncoding } from "./jobs/encoding.js";
export { processCleanup } from "./jobs/cleanup.js";

export async function startWorker() {
  requireConfig();
  const observeTemporaryStorage = createTemporaryStorageObserver();
  let health: WorkerHeartbeat;
  let media: MediaPool | undefined;
  let metrics: WorkerMetrics | undefined;
  const stopInfrastructure = async () => {
    const deadline = Date.now() + 30_000;
    try {
      await media?.stop();
    } finally {
      try {
        await boss.stop({
          graceful: true,
          timeout: Math.max(1, deadline - Date.now()),
        });
      } finally {
        await pool.end();
      }
    }
  };
  try {
    await startQueue();
    media = await registerWorkerJobs({ observeTemporaryStorage });
    health = await startWorkerHeartbeat("video");
    metrics = await startWorkerMetrics("video", { observeTemporaryStorage });
  } catch (error) {
    for (const controllers of jobControllerSets)
      for (const controller of controllers) controller.abort();
    await stopInfrastructure().catch(() => {});
    throw error;
  }
  console.log(
    "Video worker listening for encoding, static rendition and cleanup jobs",
  );
  let stopping = false,
    publishing = false;
  const publishHealth = async () => {
    if (stopping || publishing) return;
    publishing = true;
    try {
      await health.beat(
        media?.healthy() === true &&
          queueWorkersHealthy(boss.getWipData(), backgroundWorkerQueues),
      );
    } catch {
      console.error("Video worker progress signal could not be updated.");
    } finally {
      publishing = false;
    }
  };
  const healthTimer = setInterval(() => void publishHealth(), 10_000);
  healthTimer.unref();
  await publishHealth();
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(healthTimer);
    await health
      .stop()
      .catch(() =>
        console.error("Video worker stop signal could not be saved."),
      );
    await metrics?.stop();
    for (const controller of jobControllerSets.flatMap((controllers) => [
      ...controllers,
    ]))
      controller.abort();
    await stopInfrastructure();
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  startWorker().catch(() => {
    console.error("Worker startup failed");
    process.exitCode = 1;
  });
