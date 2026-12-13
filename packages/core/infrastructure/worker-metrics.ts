import { isIP } from "node:net";
import type { Server } from "node:http";
import { assertWorkerHealthy, type WorkerService } from "./worker-health.js";
import {
  createPrivateMetricsServer,
  readMetricsBearerFile,
} from "./private-metrics-server.js";
import {
  createTemporaryStorageMetrics,
  type TemporaryStorageObserver,
} from "./worker-temporary-storage.js";
import { config } from "./config.js";
export interface WorkerMetrics {
  stop(): Promise<void>;
}
function metrics(service: WorkerService, ready: boolean) {
  return (
    "# HELP orilla_worker_progress_ready Whether the local worker progress predicate passes, excluding dependency probes.\n# TYPE orilla_worker_progress_ready gauge\n" +
    `orilla_worker_progress_ready{service="${service}"} ${Number(ready)}\n`
  );
}
export async function workerProgressMetrics(
  service: WorkerService,
  options: { directory?: string; now?: number } = {},
) {
  if (service !== "video" && service !== "webhooks")
    throw Error("Invalid worker metrics service.");
  let ready = false;
  try {
    await assertWorkerHealthy(service, options);
    ready = true;
  } catch {
    /* Predicate did not pass; do not echo the local file or error. */
  }
  return metrics(service, ready);
}
/** Optional observation must never prevent media/webhook work from starting. */
export async function startWorkerMetrics(
  service: WorkerService,
  {
    observeTemporaryStorage,
  }: { observeTemporaryStorage?: TemporaryStorageObserver } = {},
): Promise<WorkerMetrics | undefined> {
  const tokenFile = process.env.WORKER_METRICS_TOKEN_FILE;
  if (!tokenFile) return undefined;
  let server: Server | undefined;
  try {
    const host = process.env.WORKER_METRICS_HOST ?? "127.0.0.1",
      port = Number(process.env.WORKER_METRICS_PORT ?? "9465");
    if (!isIP(host) || !Number.isSafeInteger(port) || port < 1 || port > 65535)
      throw Error("Invalid worker metrics listener.");
    const token = await readMetricsBearerFile(tokenFile);
    const temporaryStorage = createTemporaryStorageMetrics(service, {
      observe: observeTemporaryStorage,
      floors:
        service === "video"
          ? {
              minimumBytes: config.workerMinimumTemporaryBytes,
              minimumInodes: config.workerMinimumTemporaryInodes,
            }
          : undefined,
    });
    server = createPrivateMetricsServer({
      token,
      cacheMs: 1000,
      collect: async () => {
        const observations = await Promise.all([
          workerProgressMetrics(service),
          temporaryStorage(),
        ]);
        return observations.join("");
      },
      unavailableBody: metrics(service, false),
    });
    const listener = server;
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      listener.once("error", failed);
      listener.listen(port, host, () => {
        listener.off("error", failed);
        resolve();
      });
    });
    listener.on("error", () => {
      console.error("Worker metrics endpoint unavailable.");
      listener.close(() => {});
    });
    listener.unref();
    let stopped: Promise<void> | undefined;
    return {
      stop: () =>
        (stopped ??= new Promise<void>((resolve) => {
          listener.close(() => resolve());
          // A stalled monitoring client must not spend the worker's drain budget.
          listener.closeAllConnections();
        })),
    };
  } catch {
    server?.close(() => {});
    console.error("Worker metrics endpoint unavailable.");
    return undefined;
  }
}
