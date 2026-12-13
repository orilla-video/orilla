import { afterEach, it, expect, vi } from "vitest";
import { startDataAlertScheduler } from "../apps/api/src/modules/analytics/alert-scheduler.js";
afterEach(() => vi.useRealTimers());
it("runs both families every five seconds and one failure does not suppress the other", async () => {
  vi.useFakeTimers();
  let threshold = 0,
    anomalies = 0;
  const errors: string[] = [];
  const scheduler = startDataAlertScheduler({
    thresholds: async () => {
      threshold++;
      throw new Error("synthetic-private-error");
    },
    anomalies: async () => {
      anomalies++;
    },
    log: (message) => errors.push(message),
  });
  await vi.advanceTimersByTimeAsync(5000);
  await scheduler.stop();
  expect(threshold).toBe(2);
  expect(anomalies).toBe(2);
  expect(errors).toHaveLength(2);
  expect(errors.join()).not.toContain("private");
});
it("never overlaps a running tick and shutdown waits for in-flight evaluations", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const scheduler = startDataAlertScheduler({
    thresholds: async () => {
      calls++;
      await pending;
    },
    anomalies: async () => {
      calls++;
    },
    log: () => {},
  });
  await vi.advanceTimersByTimeAsync(15000);
  expect(calls).toBe(2);
  let stopped = false;
  const stop = scheduler.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  release();
  await stop;
  expect(stopped).toBe(true);
  await vi.advanceTimersByTimeAsync(15000);
  expect(calls).toBe(2);
});
