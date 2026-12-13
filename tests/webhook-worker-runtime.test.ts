import { expect, it, vi } from "vitest";
const runtime = vi.hoisted(() => {
  const stopMetrics = vi.fn(async () => undefined);
  return {
    dispatch: vi.fn(async () => undefined),
    requireConfig: vi.fn(),
    end: vi.fn(async () => undefined),
    beat: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    start: vi.fn(),
    stopMetrics,
    startMetrics: vi.fn(async () => ({ stop: stopMetrics })),
  };
});
vi.mock("../packages/core/notifications/webhooks.js", () => ({
  dispatchWebhooks: runtime.dispatch,
}));
vi.mock("../packages/core/infrastructure/db.js", () => ({
  pool: { end: runtime.end },
}));
vi.mock("../packages/core/infrastructure/config.js", () => ({
  requireConfig: runtime.requireConfig,
}));
vi.mock("../packages/core/infrastructure/worker-health.js", () => ({
  startWorkerHeartbeat: runtime.start,
}));
vi.mock("../packages/core/infrastructure/worker-metrics.js", () => ({
  startWorkerMetrics: runtime.startMetrics,
}));
it("reports progress after dispatch and removes readiness before draining the webhook worker", async () => {
  const listeners = new Map<string | symbol, (...args: unknown[]) => unknown>();
  vi.spyOn(process, "once").mockImplementation((event, listener) => {
    listeners.set(event, listener);
    return process;
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  runtime.start.mockResolvedValue({ beat: runtime.beat, stop: runtime.stop });
  runtime.dispatch
    .mockImplementationOnce(async () => undefined)
    .mockImplementationOnce(async () => {
      listeners.get("SIGTERM")!();
    });
  try {
    await import("../apps/worker/src/webhooks.js");
    expect(runtime.start).toHaveBeenCalledExactlyOnceWith("webhooks");
    expect(runtime.beat).toHaveBeenCalledTimes(1);
    expect(runtime.startMetrics).toHaveBeenCalledWith("webhooks");
    expect(runtime.stopMetrics).toHaveBeenCalled();
    expect(runtime.stopMetrics.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.end.mock.invocationCallOrder[0],
    );
    expect(runtime.dispatch.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.beat.mock.invocationCallOrder[0],
    );
    expect(runtime.stop.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.end.mock.invocationCallOrder[0],
    );
  } finally {
    vi.restoreAllMocks();
  }
});
