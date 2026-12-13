import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobWithMetadata } from "pg-boss";
import { WORKER_HEALTH_MAX_AGE_MS } from "../packages/core/infrastructure/worker-health.js";
import {
  startMediaPool,
  type MediaPool,
} from "../apps/worker/src/media-pool.js";

const pools: MediaPool[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-17T23:00:00Z"));
});
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.stop();
  vi.useRealTimers();
});
const flush = () => vi.advanceTimersByTimeAsync(0);
const job = (id: string, expiry = 100) =>
  ({
    id,
    retryCount: 2,
    expireInSeconds: expiry,
    startedOn: new Date(),
    heartbeatSeconds: null,
  }) as JobWithMetadata<never>;
function fixture(concurrency = 1) {
  const pending = new Map<string, JobWithMetadata<never>[]>();
  const started: Array<{
    name: string;
    job: JobWithMetadata<never>;
    release: () => void;
  }> = [];
  const boss = {
    fetch: vi.fn(async (name: string) => {
      const next = pending.get(name)?.shift();
      return next ? [next] : [];
    }),
    complete: vi.fn(async () => ({})),
    fail: vi.fn(async () => ({})),
    touch: vi.fn(async () => ({})),
  };
  const queues = [
    { name: "encode", weight: 2 },
    { name: "image" },
    { name: "static" },
  ].map((q) => ({
    ...q,
    run: vi.fn(
      (item: JobWithMetadata<never>) =>
        new Promise<void>((resolve) => {
          started.push({ name: q.name, job: item, release: resolve });
          item.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        }),
    ),
  }));
  const onError = vi.fn();
  const start = (admit?: () => Promise<boolean>) => {
    const pool = startMediaPool(boss, queues, {
      concurrency,
      pollMs: 20,
      stopTimeoutMs: 100,
      onError,
      admit,
    });
    pools.push(pool);
    return pool;
  };
  return { pending, started, boss, queues, start, onError };
}
it("keeps jobs unclaimed during admission pause and resumes without consuming retries", async () => {
  const f = fixture();
  f.pending.set("encode", [job("waiting")]);
  let allowed = false;
  const pool = f.start(async () => allowed);
  await flush();
  await vi.advanceTimersByTimeAsync(60);
  expect(f.started).toHaveLength(0);
  expect(f.pending.get("encode")).toHaveLength(1);
  expect(f.boss.fetch).not.toHaveBeenCalled();
  expect(f.boss.fail).not.toHaveBeenCalled();
  expect(pool.healthy()).toBe(true);
  allowed = true;
  await vi.advanceTimersByTimeAsync(20);
  expect(f.started.map((s) => s.job.id)).toEqual(["waiting"]);
  expect(f.started[0].job.retryCount).toBe(2);
});
it("rechecks admission for each claim even when another shared slot is free", async () => {
  const f = fixture(2);
  f.pending.set("encode", [job("first"), job("later")]);
  let checks = 0;
  f.start(async () => ++checks === 1);
  await flush();
  expect(f.started.map((s) => s.job.id)).toEqual(["first"]);
  expect(f.pending.get("encode")).toHaveLength(1);
  expect(f.boss.fetch).toHaveBeenCalledTimes(1);
});
it("preserves the weighted next queue while admission is paused", async () => {
  const f = fixture();
  for (const name of ["encode", "image", "static"])
    f.pending.set(name, [job(name + "1"), job(name + "2")]);
  let allowed = true;
  f.start(async () => allowed);
  await flush();
  expect(f.started[0].name).toBe("encode");
  allowed = false;
  f.started[0].release();
  await flush();
  await vi.advanceTimersByTimeAsync(20);
  allowed = true;
  await vi.advanceTimersByTimeAsync(20);
  expect(f.started.map((s) => s.name)).toEqual(["encode", "encode"]);
});
it("does not fetch after shutdown while an admission observation is pending", async () => {
  const f = fixture();
  f.pending.set("encode", [job("waiting")]);
  let resolve!: (value: boolean) => void;
  const pool = f.start(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await flush();
  expect(resolve).toBeTypeOf("function");
  const stopping = pool.stop();
  resolve(true);
  await stopping;
  expect(f.started).toHaveLength(0);
  expect(f.boss.fetch).not.toHaveBeenCalled();
  expect(f.pending.get("encode")).toHaveLength(1);
});
it("does not hide a stalled admission check behind a healthy active pipeline", async () => {
  const f = fixture(2);
  f.pending.set("encode", [job("active", 300), job("waiting")]);
  let checks = 0,
    resolve!: (value: boolean) => void;
  const pool = f.start(() =>
    ++checks === 1
      ? Promise.resolve(true)
      : new Promise((done) => {
          resolve = done;
        }),
  );
  await flush();
  expect(f.started).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(WORKER_HEALTH_MAX_AGE_MS + 1);
  expect(pool.healthy()).toBe(false);
  resolve(false);
  await flush();
});
it("only claims a job when a shared slot is free across different queues", async () => {
  const f = fixture(2);
  f.pending.set("encode", [job("encode1"), job("encode2"), job("encode3")]);
  f.pending.set("image", [job("image1")]);
  f.start();
  await flush();
  expect(f.started).toHaveLength(2);
  expect(f.boss.fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60);
  expect(f.boss.fetch).toHaveBeenCalledTimes(2);
  f.started[0].release();
  await flush();
  expect(f.started).toHaveLength(3);
  expect(f.started[2].name).toBe("image");
  expect(f.boss.complete).toHaveBeenCalledWith("encode", {
    id: "encode1",
    retryCount: 2,
  });
});
it("counts identical broker IDs from different queues as separate occupied slots", async () => {
  const f = fixture(2);
  f.pending.set("encode", [job("shared")]);
  f.pending.set("image", [job("shared")]);
  f.pending.set("static", [job("third")]);
  f.start();
  await flush();
  expect(f.started).toHaveLength(2);
  f.started[0].release();
  await flush();
  expect(f.started).toHaveLength(3);
});
it("gives primary encoding extra turns without starving images or static jobs", async () => {
  const f = fixture();
  for (const q of f.queues)
    f.pending.set(
      q.name,
      Array.from({ length: 6 }, (_, i) => job(q.name + i)),
    );
  f.start();
  await flush();
  for (let n = 0; n < 7; n++) {
    f.started[n].release();
    await flush();
  }
  expect(f.started.slice(0, 8).map((s) => s.name)).toEqual([
    "encode",
    "encode",
    "image",
    "static",
    "encode",
    "encode",
    "image",
    "static",
  ]);
});
it("settles failures against the fetched attempt and resumes the next queued job", async () => {
  const f = fixture();
  f.pending.set("encode", [job("failed"), job("next")]);
  f.queues[0].run.mockRejectedValueOnce(new Error("private payload"));
  f.start();
  await flush();
  expect(f.boss.fail).toHaveBeenCalledWith(
    "encode",
    { id: "failed", retryCount: 2 },
    { message: "Media processing failed" },
  );
  expect(f.started[0].job.id).toBe("next");
  expect(JSON.stringify(f.boss.fail.mock.calls)).not.toContain(
    "private payload",
  );
});
it("propagates execution timeout and never acknowledges the aborted attempt as completed", async () => {
  const f = fixture();
  f.pending.set("encode", [job("expires", 1)]);
  f.start();
  await flush();
  const signal = f.started[0].job.signal;
  await vi.advanceTimersByTimeAsync(1000);
  expect(signal.aborted).toBe(true);
  expect(f.boss.complete).not.toHaveBeenCalled();
  expect(f.boss.fail).toHaveBeenCalledWith(
    "encode",
    { id: "expires", retryCount: 2 },
    { message: "Media processing failed" },
  );
});
it("aborts on shutdown and drains before the caller closes queue/database connections", async () => {
  const f = fixture();
  f.pending.set("encode", [job("stop"), job("later")]);
  const pool = f.start();
  await flush();
  await pool.stop();
  expect(f.started[0].job.signal.aborted).toBe(true);
  expect(f.started).toHaveLength(1);
  expect(f.boss.fail).toHaveBeenCalledTimes(1);
  expect(pool.healthy()).toBe(false);
  await pool.stop();
  expect(f.boss.fail).toHaveBeenCalledTimes(1);
});
it("refuses a late fetch during shutdown without running or losing the claimed job", async () => {
  const f = fixture();
  let release!: (jobs: JobWithMetadata<never>[]) => void;
  f.boss.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pool = f.start();
  await flush();
  const stopping = pool.stop();
  release([job("late")]);
  await stopping;
  expect(f.started).toHaveLength(0);
  expect(f.boss.fail).toHaveBeenCalledWith(
    "encode",
    { id: "late", retryCount: 2 },
    { message: "Media processing failed" },
  );
});
it("reports fresh idle polling and long valid work, but rejects stale fetch progress", async () => {
  const f = fixture();
  const pool = f.start();
  await flush();
  expect(pool.healthy()).toBe(true);
  let release!: (jobs: JobWithMetadata<never>[]) => void;
  f.boss.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(46000);
  expect(pool.healthy()).toBe(false);
  release([]);
  await flush();
  expect(pool.healthy()).toBe(true);
  f.pending.set("encode", [job("long", 200)]);
  await vi.advanceTimersByTimeAsync(20);
  await vi.advanceTimersByTimeAsync(46000);
  expect(pool.healthy()).toBe(true);
});
it("refreshes broker heartbeats using the attempt identity and aborts if refresh fails", async () => {
  const f = fixture();
  const item = job("heartbeat");
  item.heartbeatSeconds = 1;
  f.pending.set("encode", [item]);
  f.boss.touch.mockRejectedValueOnce(new Error("Database unavailable"));
  f.start();
  await flush();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.boss.touch).toHaveBeenCalledWith("encode", {
    id: "heartbeat",
    retryCount: 2,
  });
  expect(f.started[0].job.signal.aborted).toBe(true);
  expect(f.onError).toHaveBeenCalled();
});
it("aborts a heartbeat-enabled job whose broker claim is no longer owned", async () => {
  const f = fixture();
  const item = job("lost");
  item.heartbeatSeconds = 1;
  f.pending.set("encode", [item]);
  f.boss.touch.mockResolvedValueOnce({ settled: [] });
  f.start();
  await flush();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.started[0].job.signal.aborted).toBe(true);
  expect(f.boss.complete).not.toHaveBeenCalled();
});
it("bounds shutdown even if broker settlement never resolves", async () => {
  const f = fixture();
  f.pending.set("encode", [job("blocked")]);
  f.boss.fail.mockImplementation(() => new Promise(() => {}));
  const pool = f.start();
  await flush();
  let stopped = false;
  const stopping = pool.stop().then(() => {
    stopped = true;
  });
  await vi.advanceTimersByTimeAsync(101);
  expect(stopped).toBe(true);
  await stopping;
});
it("does not let a valid long job mask a stalled fetch for a spare slot", async () => {
  const f = fixture(2);
  f.pending.set("encode", [job("long", 200)]);
  let release!: (jobs: JobWithMetadata<never>[]) => void;
  f.boss.fetch.mockImplementationOnce(async (name) => [
    f.pending.get(name)!.shift()!,
  ]);
  f.boss.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pool = f.start();
  await flush();
  await vi.advanceTimersByTimeAsync(46000);
  const ready = pool.healthy();
  release([]);
  await flush();
  expect(ready).toBe(false);
});
it("rejects invalid pool limits and queue schedules before fetching anything", () => {
  const f = fixture();
  for (const concurrency of [0, 9, NaN, 1.1])
    expect(() => startMediaPool(f.boss, f.queues, { concurrency })).toThrow();
  expect(() => startMediaPool(f.boss, [], { concurrency: 1 })).toThrow();
  expect(() =>
    startMediaPool(f.boss, [{ ...f.queues[0], weight: 0 }], { concurrency: 1 }),
  ).toThrow();
  expect(f.boss.fetch).not.toHaveBeenCalled();
});
