import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { startWorkerHeartbeat } from "../packages/core/infrastructure/worker-health.js";
import {
  workerProgressMetrics,
  startWorkerMetrics,
} from "../packages/core/infrastructure/worker-metrics.js";
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-worker-metrics-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});
it.each(["video", "webhooks"] as const)(
  "observes real %s progress transitions without exposing the signal identity",
  async (service) => {
    const health = await startWorkerHeartbeat(service, {
      directory,
      intervalMs: 1,
    });
    const observe = () => workerProgressMetrics(service, { directory });
    expect(await observe()).toContain(
      `orilla_worker_progress_ready{service="${service}"} 0\n`,
    );
    await health.beat();
    expect(await observe()).toContain(
      `orilla_worker_progress_ready{service="${service}"} 1\n`,
    );
    const signal = JSON.parse(
      await readFile(join(directory, service + ".json"), "utf8"),
    );
    expect(await observe()).not.toContain(signal.instance);
    expect(await observe()).not.toContain("pid");
    await health.beat(false);
    expect(await observe()).toContain(
      `orilla_worker_progress_ready{service="${service}"} 0\n`,
    );
    await health.stop();
    expect(await observe()).toContain(
      `orilla_worker_progress_ready{service="${service}"} 0\n`,
    );
  },
);
it("stale, malformed and missing progress fail the readiness predicate without exposing raw data", async () => {
  expect(await workerProgressMetrics("video", { directory })).toContain(
    'service="video"} 0',
  );
  const health = await startWorkerHeartbeat("video", { directory });
  await health.beat();
  const path = join(directory, "video.json"),
    signal = JSON.parse(await readFile(path, "utf8"));
  await writeFile(
    path,
    JSON.stringify({ ...signal, updatedAt: Date.now() - 60000 }),
  );
  expect(await workerProgressMetrics("video", { directory })).toContain(
    'service="video"} 0',
  );
  await writeFile(path, "PRIVATE_INVALID_SIGNAL");
  const text = await workerProgressMetrics("video", { directory });
  expect(text).not.toContain("PRIVATE_INVALID_SIGNAL");
  expect(text).toContain('service="video"} 0');
});
it("does not start an endpoint unless explicitly enabled", async () => {
  vi.stubEnv("WORKER_METRICS_TOKEN_FILE", "");
  expect(await startWorkerMetrics("video")).toBeUndefined();
});
it("invalid private metrics configuration fails closed without stopping worker startup", async () => {
  vi.stubEnv("WORKER_METRICS_TOKEN_FILE", join(directory, "missing-token"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await startWorkerMetrics("webhooks")).toBeUndefined();
  expect(log).toHaveBeenCalledWith("Worker metrics endpoint unavailable.");
});
it.each(["video", "webhooks"] as const)(
  "serves authenticated %s progress locally and closes idempotently",
  async (service) => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const token = "b".repeat(64),
      tokenFile = join(directory, "token");
    await writeFile(tokenFile, token, { mode: 0o600 });
    vi.stubEnv("WORKER_METRICS_TOKEN_FILE", tokenFile);
    vi.stubEnv("WORKER_METRICS_PORT", String(port));
    vi.stubEnv("WORKER_HEALTH_DIRECTORY", directory);
    const health = await startWorkerHeartbeat(service, { directory });
    await health.beat();
    const metrics = await startWorkerMetrics(service);
    expect(metrics).toBeDefined();
    try {
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(
        401,
      );
      const response = await fetch(`http://127.0.0.1:${port}/metrics`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = await response.text();
      expect(body).toContain(
        `orilla_worker_progress_ready{service="${service}"} 1\n`,
      );
      expect(body).toContain(
        `orilla_worker_temporary_storage_collection_success{service="${service}"} 1\n`,
      );
      expect(body).toMatch(
        /orilla_worker_temporary_storage_bytes\{service="(?:video|webhooks)",kind="capacity"\} [1-9][0-9]*\n/,
      );
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.on("error", () => {});
      socket.write("GET /metrics HTTP/1.1\r\nHost: localhost\r\n");
      const closed = new Promise<void>((resolve) =>
        socket.once("close", () => resolve()),
      );
      await metrics?.stop();
      await closed;
    } finally {
      await metrics?.stop();
      await metrics?.stop();
      await health.stop();
    }
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
  },
);
it("a metrics listener conflict leaves the existing worker process running", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "c".repeat(64), { mode: 0o600 });
  vi.stubEnv("WORKER_METRICS_TOKEN_FILE", tokenFile);
  vi.stubEnv(
    "WORKER_METRICS_PORT",
    String((probe.address() as { port: number }).port),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await startWorkerMetrics("video")).toBeUndefined();
    expect(probe.listening).toBe(true);
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
});
