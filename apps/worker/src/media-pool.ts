import type { PgBoss, JobWithMetadata } from "pg-boss";
import { WORKER_HEALTH_MAX_AGE_MS } from "../../../packages/core/infrastructure/worker-health.js";

export type MediaQueue = {
  name: string;
  weight?: number;
  run: (job: JobWithMetadata<never>) => Promise<void>;
};
export type MediaPool = { healthy: () => boolean; stop: () => Promise<void> };
/** Claim only available capacity. Waiting jobs keep their broker state and deadlines. */
export function startMediaPool(
  boss: Pick<PgBoss, "fetch" | "complete" | "fail" | "touch">,
  queues: readonly MediaQueue[],
  {
    concurrency,
    pollMs = 2000,
    stopTimeoutMs = 30_000,
    onError,
    admit,
  }: {
    concurrency: number;
    pollMs?: number;
    stopTimeoutMs?: number;
    onError?: () => void;
    admit?: () => Promise<boolean>;
  },
): MediaPool {
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 8 ||
    !Number.isInteger(pollMs) ||
    pollMs < 1 ||
    pollMs > 60_000 ||
    !Number.isInteger(stopTimeoutMs) ||
    stopTimeoutMs < 1 ||
    stopTimeoutMs > 60_000 ||
    !queues.length ||
    new Set(queues.map((q) => q.name)).size !== queues.length ||
    queues.some(
      (q) =>
        !q.name ||
        !Number.isInteger(q.weight ?? 1) ||
        (q.weight ?? 1) < 1 ||
        (q.weight ?? 1) > 8,
    )
  )
    throw new Error("Invalid media pool configuration.");
  const schedule = queues.flatMap((q) =>
    Array.from({ length: q.weight ?? 1 }, () => q),
  );
  const active = new Map<
    string,
    {
      controller: AbortController;
      deadline: number;
      task: Promise<void>;
      queue: string;
      attempt: { id: string; retryCount: number };
    }
  >();
  let cursor = 0,
    stopping = false,
    lastPoll = -Infinity,
    brokerError = false;
  let pumping: Promise<void> | undefined, stopped: Promise<void> | undefined;
  let fetchingSince: number | undefined;
  const report = () => {
    brokerError = true;
    try {
      onError?.();
    } catch {
      /* logging must not strand a claim */
    }
  };
  const fail = async (
    name: string,
    attempt: { id: string; retryCount: number },
  ) => {
    try {
      await boss.fail(name, attempt, { message: "Media processing failed" });
    } catch {
      report(); /* The broker retains the active attempt for expiry/retry. */
    }
  };
  const launch = (queue: MediaQueue, job: JobWithMetadata<never>) => {
    const controller = new AbortController();
    const deadline =
      new Date(job.startedOn).getTime() + job.expireInSeconds * 1000;
    const attempt = { id: job.id, retryCount: job.retryCount };
    const key = `${queue.name}:${job.id}:${job.retryCount}`;
    const entry = {
      controller,
      deadline,
      task: Promise.resolve(),
      queue: queue.name,
      attempt,
    };
    active.set(key, entry);
    const remaining = deadline - Date.now();
    if (stopping || !Number.isFinite(remaining) || remaining <= 0)
      controller.abort();
    const expiry = setTimeout(
      () => controller.abort(),
      Math.min(2_147_483_647, Math.max(0, remaining)),
    );
    let refreshing = false;
    const heartbeat = job.heartbeatSeconds
      ? setInterval(
          async () => {
            if (refreshing || controller.signal.aborted) return;
            refreshing = true;
            try {
              const touched = (await boss.touch(queue.name, attempt)) as {
                settled?: string[];
              };
              if (
                Array.isArray(touched.settled) &&
                !touched.settled.includes(job.id)
              )
                controller.abort();
            } catch {
              report();
              controller.abort();
            } finally {
              refreshing = false;
            }
          },
          Math.max(1, job.heartbeatSeconds * 500),
        )
      : undefined;
    const clearTimers = () => {
      clearTimeout(expiry);
      if (heartbeat) clearInterval(heartbeat);
    };
    controller.signal.addEventListener("abort", clearTimers, { once: true });
    if (controller.signal.aborted) clearTimers();
    entry.task = (async () => {
      try {
        controller.signal.throwIfAborted();
        await queue.run({ ...job, signal: controller.signal });
        controller.signal.throwIfAborted();
        try {
          await boss.complete(queue.name, attempt);
        } catch {
          report();
          await fail(queue.name, attempt);
        }
      } catch {
        await fail(queue.name, attempt);
      } finally {
        clearTimers();
        controller.signal.removeEventListener("abort", clearTimers);
        active.delete(key);
        wake();
      }
    })();
  };
  async function cycle() {
    while (!stopping && active.size < concurrency) {
      let found = false;
      const checked = new Set<string>();
      try {
        for (let n = 0; n < schedule.length; n++) {
          const queue = schedule[cursor % schedule.length];
          if (checked.has(queue.name)) {
            cursor++;
            continue;
          }
          if (admit) {
            fetchingSince = Date.now();
            const allowed = await admit();
            fetchingSince = undefined;
            if (!allowed) {
              // Capacity pause is valid polling progress; no broker attempt or
              // execution deadline has started. Keep cleanup consumers separate.
              lastPoll = Date.now();
              return;
            }
            if (stopping) return;
          }
          checked.add(queue.name);
          cursor++;
          fetchingSince = Date.now();
          const jobs = await boss.fetch<never>(queue.name, {
            includeMetadata: true,
            batchSize: 1,
          });
          fetchingSince = undefined;
          if (jobs.length) {
            found = true;
            launch(queue, jobs[0]);
            break;
          }
          if (stopping) break;
        }
        lastPoll = Date.now();
        brokerError = false;
      } catch {
        fetchingSince = undefined;
        report();
        return;
      }
      if (!found) return;
    }
  }
  function wake() {
    if (stopping || pumping) return;
    pumping = cycle().finally(() => {
      pumping = undefined;
    });
  }
  const timer = setInterval(wake, pollMs);
  timer.unref();
  wake();
  return {
    healthy: () => {
      if (stopping || brokerError) return false;
      const now = Date.now();
      if (
        fetchingSince !== undefined &&
        (now - fetchingSince > WORKER_HEALTH_MAX_AGE_MS ||
          fetchingSince - now > 5000)
      )
        return false;
      return (
        [...active.values()].some(
          (e) => !e.controller.signal.aborted && e.deadline > now,
        ) ||
        (now - lastPoll <= WORKER_HEALTH_MAX_AGE_MS && lastPoll - now <= 5000)
      );
    },
    stop: () => {
      if (stopped) return stopped;
      stopping = true;
      clearInterval(timer);
      for (const e of active.values()) e.controller.abort();
      stopped = (async () => {
        const deadline = Date.now() + stopTimeoutMs;
        const bounded = (task: Promise<unknown>, ms: number) =>
          new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, ms);
            void task.then(
              () => {
                clearTimeout(timeout);
                resolve();
              },
              () => {
                clearTimeout(timeout);
                report();
                resolve();
              },
            );
          });
        const drain = (async () => {
          await pumping;
          await Promise.all([...active.values()].map((e) => e.task));
        })();
        // Reserve the tail of the same budget for best-effort attempt abandonment.
        await bounded(drain, Math.max(1, Math.floor(stopTimeoutMs * 0.9)));
        if (active.size) {
          await bounded(
            Promise.all(
              [...active.values()].map((e) => fail(e.queue, e.attempt)),
            ),
            Math.max(1, deadline - Date.now()),
          );
        }
      })();
      return stopped;
    },
  };
}
