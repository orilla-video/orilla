import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type WorkerService = "video" | "webhooks";
export interface WorkerHeartbeat {
  beat(ready?: boolean): Promise<void>;
  stop(): Promise<void>;
}
export const WORKER_HEALTH_MAX_AGE_MS = 45_000;
const defaultDirectory = () =>
  process.env.WORKER_HEALTH_DIRECTORY ?? "/tmp/orilla-worker-health";
const unhealthy = () =>
  new Error(
    "Worker is not ready, its progress signal is stale, or its process is unavailable.",
  );

/** Local signal, not a job-success assertion. The caller must report real progress. */
export async function startWorkerHeartbeat(
  service: WorkerService,
  {
    directory = defaultDirectory(),
    now = Date.now,
    intervalMs = 10_000,
  }: { directory?: string; now?: () => number; intervalMs?: number } = {},
): Promise<WorkerHeartbeat> {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > 15_000
  )
    throw new Error("Invalid worker health update interval.");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, service + ".json");
  const instance = randomUUID();
  let stopping = false,
    pending = Promise.resolve(),
    lastWrite = -Infinity,
    lastState = "";
  const update = (state: string): Promise<void> => {
    const task = pending
      .catch(() => {})
      .then(async () => {
        if (stopping && state !== "stopping") return;
        const timestamp = now();
        if (
          state === lastState &&
          timestamp >= lastWrite &&
          timestamp - lastWrite < intervalMs
        )
          return;
        const temporary = path + "." + instance + ".tmp";
        try {
          await writeFile(
            temporary,
            JSON.stringify({
              version: 1,
              service,
              instance,
              pid: process.pid,
              state,
              updatedAt: timestamp,
            }),
            { mode: 0o600 },
          );
          await rename(temporary, path);
          lastWrite = timestamp;
          lastState = state;
        } catch {
          await rm(temporary, { force: true }).catch(() => {});
          throw new Error("Worker progress signal could not be saved.");
        }
      });
    pending = task;
    return task;
  };
  await update("starting");
  return {
    beat: (ready = true) =>
      stopping ? pending : update(ready ? "ready" : "not-ready"),
    stop: () => {
      if (stopping) return pending;
      stopping = true;
      return update("stopping");
    },
  };
}

export async function assertWorkerHealthy(
  service: WorkerService,
  {
    directory = defaultDirectory(),
    now = Date.now(),
    maxAgeMs = WORKER_HEALTH_MAX_AGE_MS,
  }: { directory?: string; now?: number; maxAgeMs?: number } = {},
): Promise<void> {
  try {
    const signal = JSON.parse(
      await readFile(join(directory, service + ".json"), "utf8"),
    );
    if (
      signal.version !== 1 ||
      signal.service !== service ||
      signal.state !== "ready" ||
      !Number.isSafeInteger(signal.pid) ||
      signal.pid < 1 ||
      !Number.isSafeInteger(signal.updatedAt) ||
      now - signal.updatedAt > maxAgeMs ||
      signal.updatedAt - now > 5000
    )
      throw unhealthy();
    process.kill(signal.pid, 0);
  } catch {
    throw unhealthy();
  }
}

/** A busy handler may legitimately encode for hours; idle pollers must stay fresh. */
export function queueWorkersHealthy(
  workers: Array<{
    name: string;
    state: string;
    count: number;
    lastFetchedOn: number | null;
    lastJobStartedOn: number | null;
    lastErrorOn: number | null;
  }>,
  required: readonly string[],
  now = Date.now(),
): boolean {
  return (
    required.length > 0 &&
    required.every((name) =>
      workers.some(
        (worker) =>
          worker.name === name &&
          worker.state === "active" &&
          ((worker.count > 0 &&
            worker.lastJobStartedOn !== null &&
            (worker.lastErrorOn === null ||
              worker.lastErrorOn < worker.lastJobStartedOn)) ||
            (worker.lastFetchedOn !== null &&
              now - worker.lastFetchedOn <= WORKER_HEALTH_MAX_AGE_MS &&
              worker.lastFetchedOn - now <= 5000)),
      ),
    )
  );
}
