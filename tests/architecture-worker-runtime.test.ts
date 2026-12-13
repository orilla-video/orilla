import { afterEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => {
  const mediaStop = vi.fn(async () => undefined);
  const mediaHealthy = vi.fn(() => true);
  const stopMetrics = vi.fn(async () => undefined);
  const handlers = Object.fromEntries(
    [
      "processEncoding",
      "processCleanup",
      "processLegacyMP4",
      "processLegacyMP4Cleanup",
      "processMaster",
      "processMasterCleanup",
      "processImage",
      "processTrack",
      "processTrackCleanup",
      "processRendition",
      "processRenditionCleanup",
      "renderDataViewExport",
      "processUsageScan",
    ].map((name) => [name, vi.fn(async (_job: unknown) => undefined)]),
  );
  return {
    mediaStop,
    mediaHealthy,
    startMedia: vi.fn(() => ({ stop: mediaStop, healthy: mediaHealthy })),
    handlers,
    controllers: Array.from({ length: 8 }, () => new Set<AbortController>()),
    requireConfig: vi.fn(),
    startQueue: vi.fn(async () => undefined),
    work: vi.fn(async () => "worker-id"),
    stop: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    beat: vi.fn(async () => undefined),
    stopHealth: vi.fn(async () => undefined),
    startHealth: vi.fn(),
    stopMetrics,
    startMetrics: vi.fn(async () => ({ stop: stopMetrics })),
    getWipData: vi.fn(() =>
      registrations.map(([name]) => ({
        name,
        state: "active",
        count: 0,
        lastFetchedOn: Date.now(),
      })),
    ),
  };
});
vi.mock("../packages/core/usage/usage-storage.js", () => ({
  USAGE_STORAGE_QUEUE: "usage-storage-scan",
}));
vi.mock("../packages/core/infrastructure/config.js", () => ({
  config: {
    workerMediaConcurrency: 1,
    workerMinimumTemporaryBytes: 1,
    workerMinimumTemporaryInodes: 0,
  },
  requireConfig: runtime.requireConfig,
}));
vi.mock("../apps/worker/src/media-pool.js", () => ({
  startMediaPool: runtime.startMedia,
}));
vi.mock("../packages/core/infrastructure/db.js", () => ({
  pool: { end: runtime.end },
}));
vi.mock("../packages/core/infrastructure/worker-metrics.js", () => ({
  startWorkerMetrics: runtime.startMetrics,
}));
vi.mock("../packages/core/infrastructure/queue.js", () => ({
  startQueue: runtime.startQueue,
  boss: {
    work: runtime.work,
    stop: runtime.stop,
    getWipData: runtime.getWipData,
  },
}));
vi.mock(
  "../packages/core/infrastructure/worker-health.js",
  async (original) => ({
    ...(await original<
      typeof import("../packages/core/infrastructure/worker-health.js")
    >()),
    startWorkerHeartbeat: runtime.startHealth,
  }),
);
vi.mock("../apps/worker/src/jobs/encoding.js", () => ({
  processEncoding: runtime.handlers.processEncoding,
  encodingControllers: runtime.controllers[0],
}));
vi.mock("../apps/worker/src/jobs/cleanup.js", () => ({
  processCleanup: runtime.handlers.processCleanup,
}));
vi.mock("../apps/worker/src/jobs/legacy-mp4.js", () => ({
  ...runtime.handlers,
  legacyMP4Controllers: runtime.controllers[1],
}));
vi.mock("../apps/worker/src/jobs/master.js", () => ({
  ...runtime.handlers,
  masterControllers: runtime.controllers[2],
}));
vi.mock("../apps/worker/src/jobs/images.js", () => ({
  ...runtime.handlers,
  imageControllers: runtime.controllers[3],
}));
vi.mock("../apps/worker/src/jobs/renditions.js", () => ({
  ...runtime.handlers,
  renditionControllers: runtime.controllers[4],
}));
vi.mock("../apps/worker/src/jobs/tracks.js", () => ({
  ...runtime.handlers,
  trackControllers: runtime.controllers[5],
}));
vi.mock("../apps/worker/src/jobs/data-exports.js", () => ({
  ...runtime.handlers,
  dataViewExportControllers: runtime.controllers[6],
}));
vi.mock("../apps/worker/src/jobs/usage.js", () => ({
  ...runtime.handlers,
  usageScanControllers: runtime.controllers[7],
}));

import {
  startWorker,
  processEncoding,
  processCleanup,
} from "../apps/worker/src/index.js";
import {
  registerWorkerJobs,
  videoWorkerQueues,
  backgroundWorkerQueues,
  mediaWorkerQueues,
} from "../apps/worker/src/queue-registration.js";

const registrations = [
  ["usage-storage-scan", "processUsageScan", false],
  ["data-view-export", "renderDataViewExport", false],
  ["legacy-mp4-render", "processLegacyMP4", true],
  ["legacy-mp4-cleanup", "processLegacyMP4Cleanup", true],
  ["encode", "processEncoding", true],
  ["cleanup", "processCleanup", true],
  ["master-render", "processMaster", true],
  ["master-cleanup", "processMasterCleanup", true],
  ["static-render", "processRendition", true],
  ["static-cleanup", "processRenditionCleanup", true],
  ["track-ingest", "processTrack", true],
  ["track-cleanup", "processTrackCleanup", true],
  ["image-render", "processImage", true],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const controllers of runtime.controllers) controllers.clear();
});

it("imports the worker without starting infrastructure and preserves handler exports", () => {
  expect(runtime.requireConfig).not.toHaveBeenCalled();
  expect(runtime.startQueue).not.toHaveBeenCalled();
  expect(runtime.work).not.toHaveBeenCalled();
  expect(processEncoding).toBe(runtime.handlers.processEncoding);
  expect(processCleanup).toBe(runtime.handlers.processCleanup);
});

it("connects configured storage floors to the media claim predicate", async () => {
  let known = false;
  await registerWorkerJobs({
    observeTemporaryStorage: async () =>
      known
        ? {
            type: 1n,
            bsize: 4096n,
            frsize: 4096n,
            blocks: 1000n,
            bfree: 250n,
            bavail: 200n,
            files: 100n,
            ffree: 20n,
          }
        : null,
  });
  const options = (
    runtime.startMedia.mock.calls.at(-1) as unknown as [
      unknown,
      unknown,
      { admit?: () => Promise<boolean> },
    ]
  )[2];
  expect(options.admit).toBeTypeOf("function");
  expect(await options.admit!()).toBe(false);
  known = true;
  expect(await options.admit!()).toBe(true);
});

it("registers every queue with its metadata contract and dispatches each job in a batch", async () => {
  await registerWorkerJobs();
  const backgrounds = registrations.filter(([name]) =>
    backgroundWorkerQueues.includes(name),
  );
  expect(runtime.work).toHaveBeenCalledTimes(backgrounds.length);
  expect(videoWorkerQueues).toEqual(registrations.map(([name]) => name));
  expect(backgrounds).toHaveLength(7);
  expect(mediaWorkerQueues).toHaveLength(6);
  expect(runtime.startMedia).toHaveBeenCalledWith(
    expect.anything(),
    mediaWorkerQueues,
    {
      concurrency: 1,
      onError: expect.any(Function),
      admit: expect.any(Function),
    },
  );
  for (const queue of mediaWorkerQueues) {
    const handler = registrations.find(([name]) => name === queue.name)![1];
    const job = { data: { id: "media" }, retryCount: 0 };
    await queue.run(job as never);
    expect(runtime.handlers[handler]).toHaveBeenCalledWith(job);
    expect(queue.weight ?? 1).toBe(queue.name === "encode" ? 2 : 1);
  }
  for (const [index, [name, handler, metadata]] of backgrounds.entries()) {
    const [queue, options, callback] = runtime.work.mock.calls[
      index
    ] as unknown as [
      string,
      {
        batchSize: number;
        includeMetadata?: boolean;
        localConcurrency?: number;
      },
      (jobs: unknown[]) => Promise<void>,
    ];
    expect(queue).toBe(name);
    expect(options).toEqual(
      metadata
        ? { includeMetadata: true, batchSize: 1 }
        : {
            batchSize: 1,
            localConcurrency: name === "usage-storage-scan" ? 4 : 1,
          },
    );
    const jobs = [
      { data: { id: "first" }, retryCount: 0 },
      { data: { id: "second" }, retryCount: 1 },
    ];
    await callback(jobs);
    expect(runtime.handlers[handler].mock.calls.map((call) => call[0])).toEqual(
      metadata ? jobs : jobs.map((job) => job.data),
    );
  }
});

it("starts infrastructure before registration and aborts active jobs before one graceful shutdown", async () => {
  runtime.startHealth.mockResolvedValue({
    beat: runtime.beat,
    stop: runtime.stopHealth,
  });
  const listeners = new Map<string | symbol, (...args: unknown[]) => unknown>();
  vi.spyOn(process, "once").mockImplementation((event, listener) => {
    listeners.set(event, listener);
    return process;
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const active = runtime.controllers.map((controllers) => {
    const controller = new AbortController();
    controllers.add(controller);
    return controller;
  });
  runtime.stop.mockImplementationOnce(async () => {
    expect(active.every((controller) => controller.signal.aborted)).toBe(true);
  });
  await startWorker();
  expect(runtime.startHealth).toHaveBeenCalledExactlyOnceWith("video");
  expect(runtime.requireConfig.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.startQueue.mock.invocationCallOrder[0],
  );
  expect(runtime.startQueue.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.work.mock.invocationCallOrder[0],
  );
  expect([...listeners.keys()]).toEqual(["SIGTERM", "SIGINT"]);
  listeners.get("SIGTERM")!();
  listeners.get("SIGINT")!();
  await vi.waitFor(() => expect(runtime.end).toHaveBeenCalledTimes(1));
  expect(runtime.startMetrics).toHaveBeenCalledWith("video", {
    observeTemporaryStorage: expect.any(Function),
  });
  expect(runtime.stopMetrics).toHaveBeenCalledTimes(1);
  expect(runtime.stopMetrics.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.mediaStop.mock.invocationCallOrder[0],
  );
  expect(runtime.stop).toHaveBeenCalledExactlyOnceWith({
    graceful: true,
    timeout: expect.any(Number),
  });
  const timeout = (
    runtime.stop.mock.calls[0] as unknown as [{ timeout: number }]
  )[0].timeout;
  expect(timeout).toBeGreaterThanOrEqual(1);
  expect(timeout).toBeLessThanOrEqual(30_000);
  expect(runtime.stop.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.end.mock.invocationCallOrder[0],
  );
  expect(runtime.stopHealth.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.stop.mock.invocationCallOrder[0],
  );
  expect(runtime.mediaStop.mock.invocationCallOrder[0]).toBeLessThan(
    runtime.stop.mock.invocationCallOrder[0],
  );
});
it("closes started infrastructure when the local health signal cannot be initialized", async () => {
  runtime.startHealth.mockRejectedValueOnce(
    new Error("Controlled filesystem failure"),
  );
  await expect(startWorker()).rejects.toThrow("Controlled filesystem failure");
  expect(runtime.stop).toHaveBeenCalledTimes(1);
  expect(runtime.mediaStop).toHaveBeenCalledTimes(1);
  expect(runtime.end).toHaveBeenCalledTimes(1);
});
