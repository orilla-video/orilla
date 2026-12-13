import { afterEach, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { EventEmitter } from "node:events";
import { createReadinessProbe } from "../packages/core/infrastructure/readiness.js";

afterEach(() => vi.useRealTimers());
function fixture(options: { timeoutMs?: number; cacheMs?: number } = {}) {
  const query = vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] });
  const release = vi.fn();
  const client = Object.assign(new EventEmitter(), {
    query,
    release,
  }) as unknown as PoolClient;
  const connect = vi.fn().mockResolvedValue(client);
  const headBucket = vi.fn().mockResolvedValue({});
  const probe = createReadinessProbe({
    database: { connect } as unknown as Pick<Pool, "connect">,
    headBucket,
    timeoutMs: 100,
    cacheMs: 0,
    ...options,
  });
  return { ...probe, query, release, client, connect, headBucket };
}
it("requires database and bucket readiness, releasing the database before storage", async () => {
  const p = fixture();
  p.headBucket.mockImplementation(async (signal: AbortSignal) => {
    expect(p.release).toHaveBeenCalledTimes(1);
    expect(p.release.mock.calls[0][0]).not.toBe(true);
    expect(signal.aborted).toBe(false);
  });
  expect(await p.check()).toBe(true);
  expect(p.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
  expect(p.release).toHaveBeenCalledTimes(1);
});
it.each(["connect", "query", "bucket"])(
  "fails closed on %s failure",
  async (step) => {
    const p = fixture();
    if (step === "connect") p.connect.mockRejectedValue(Error("PRIVATE"));
    if (step === "query") p.query.mockRejectedValue(Error("PRIVATE"));
    if (step === "bucket") p.headBucket.mockRejectedValue(Error("PRIVATE"));
    expect(await p.check()).toBe(false);
    if (step !== "bucket") expect(p.headBucket).not.toHaveBeenCalled();
    if (step === "query")
      expect(p.release).toHaveBeenCalledExactlyOnceWith(true);
  },
);
it("coalesces concurrent checks rather than acquiring more database connections", async () => {
  const p = fixture();
  let finish!: () => void;
  p.query.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = Array.from({ length: 20 }, () => p.check());
  await Promise.resolve();
  expect(p.connect).toHaveBeenCalledTimes(1);
  finish();
  expect(await Promise.all(pending)).toEqual(Array(20).fill(true));
});
it.each([true, false])(
  "caches a %s result briefly and refreshes afterward",
  async (healthy) => {
    vi.useFakeTimers();
    const p = fixture({ cacheMs: 1000 });
    if (!healthy) p.headBucket.mockRejectedValue(Error("PRIVATE"));
    expect(await p.check()).toBe(healthy);
    await vi.advanceTimersByTimeAsync(999);
    expect(await p.check()).toBe(healthy);
    expect(p.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    p.headBucket.mockResolvedValue({});
    expect(await p.check()).toBe(true);
    expect(p.connect).toHaveBeenCalledTimes(2);
  },
);
it("times out acquisition, retains one pending check and destroys a late acquired connection", async () => {
  vi.useFakeTimers();
  const p = fixture();
  let acquired!: (client: PoolClient) => void;
  p.connect.mockImplementationOnce(
    () =>
      new Promise<PoolClient>((resolve) => {
        acquired = resolve;
      }),
  );
  const pending = p.check();
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBe(false);
  expect(await p.check()).toBe(false);
  expect(p.connect).toHaveBeenCalledTimes(1);
  acquired(p.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(p.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(p.query).not.toHaveBeenCalled();
  expect(p.headBucket).not.toHaveBeenCalled();
  expect(await p.check()).toBe(true);
});
it("destroys a timed-out query connection and does not start storage work afterward", async () => {
  vi.useFakeTimers();
  const p = fixture();
  let queried!: () => void;
  p.query.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        queried = resolve;
      }),
  );
  const pending = p.check();
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBe(false);
  expect(p.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(await p.check()).toBe(false);
  queried();
  await vi.advanceTimersByTimeAsync(0);
  expect(p.release).toHaveBeenCalledTimes(1);
  expect(p.headBucket).not.toHaveBeenCalled();
  expect(await p.check()).toBe(true);
});
it("shares one deadline across query and bucket work and never credits late bucket success", async () => {
  vi.useFakeTimers();
  const p = fixture();
  p.query.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(resolve, 60)),
  );
  let completed!: () => void, signal!: AbortSignal;
  p.headBucket.mockImplementationOnce((received: AbortSignal) => {
    signal = received;
    return new Promise<void>((resolve) => {
      completed = resolve;
    });
  });
  const pending = p.check();
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBe(false);
  expect(signal.aborted).toBe(true);
  expect(p.release).toHaveBeenCalledTimes(1);
  expect(p.release.mock.calls[0][0]).not.toBe(true);
  expect(await p.check()).toBe(false);
  expect(p.headBucket).toHaveBeenCalledTimes(1);
  completed();
  await vi.advanceTimersByTimeAsync(0);
  expect(await p.check()).toBe(true);
});
it("aborts on close and does not restart checks or leak late connections", async () => {
  const p = fixture();
  let acquired!: (c: PoolClient) => void;
  p.connect.mockImplementationOnce(
    () =>
      new Promise<PoolClient>((resolve) => {
        acquired = resolve;
      }),
  );
  const pending = p.check();
  p.close();
  p.close();
  expect(await pending).toBe(false);
  acquired(p.client);
  await Promise.resolve();
  await Promise.resolve();
  expect(p.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(await p.check()).toBe(false);
  expect(p.connect).toHaveBeenCalledTimes(1);
});
it("handles asynchronous checked-out client errors without an unhandled emitter error or leaked listener", async () => {
  const p = fixture();
  let reject!: (reason: Error) => void;
  p.query.mockImplementationOnce(
    () =>
      new Promise((_resolve, failed) => {
        reject = failed;
      }),
  );
  const pending = p.check();
  await Promise.resolve();
  const error = Error("PRIVATE_SOCKET_FAILURE");
  try {
    reject(error);
    expect(() => p.client.emit("error", error)).not.toThrow();
    expect(await pending).toBe(false);
    expect(p.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(p.headBucket).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(p.client.listenerCount("error")).toBe(0);
  } finally {
    p.close();
  }
});
