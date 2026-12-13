import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BigIntStatsFs } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { startWorkerHeartbeat } from "../packages/core/infrastructure/worker-health.js";
import { startWorkerMetrics } from "../packages/core/infrastructure/worker-metrics.js";
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: vi.fn(),
}));
import {
  createTemporaryStorageMetrics,
  createTemporaryStorageObserver,
  createTemporaryStorageAdmission,
} from "../packages/core/infrastructure/worker-temporary-storage.js";
const healthy: BigIntStatsFs = {
  type: 1n,
  bsize: 4096n,
  frsize: 4096n,
  blocks: 1000n,
  bfree: 250n,
  bavail: 200n,
  files: 100n,
  ffree: 20n,
};
beforeEach(() => vi.mocked(statfs).mockResolvedValue(healthy));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
it.each([
  { minimumBytes: 819200, minimumInodes: 20, allowed: true },
  { minimumBytes: 819201, minimumInodes: 20, allowed: false },
  { minimumBytes: 819200, minimumInodes: 21, allowed: false },
  { minimumBytes: 1000000, minimumInodes: 0, allowed: false },
])(
  "admits using available rather than root-reserved bytes and inclusive floors %s",
  async ({ minimumBytes, minimumInodes, allowed }) => {
    const admit = createTemporaryStorageAdmission({
      minimumBytes,
      minimumInodes,
    });
    expect(await admit()).toBe(allowed);
  },
);
it("does no filesystem IO when both admission floors are disabled", async () => {
  const admit = createTemporaryStorageAdmission({
    minimumBytes: 0,
    minimumInodes: 0,
  });
  expect(await admit()).toBe(true);
  expect(statfs).not.toHaveBeenCalled();
});
it("denies unknown counters when enabled without retaining a prior successful allowance", async () => {
  const admit = createTemporaryStorageAdmission({
    minimumBytes: 1,
    minimumInodes: 0,
  });
  expect(await admit()).toBe(true);
  vi.mocked(statfs).mockRejectedValue(new Error("PRIVATE_FILESYSTEM_PATH"));
  expect(await admit()).toBe(false);
  vi.mocked(statfs).mockResolvedValue(healthy);
  expect(await admit()).toBe(true);
});
it("rejects unsupported inode allowance only when an inode floor is configured", async () => {
  vi.mocked(statfs).mockResolvedValue({ ...healthy, files: 0n, ffree: 0n });
  expect(
    await createTemporaryStorageAdmission({
      minimumBytes: 1,
      minimumInodes: 1,
    })(),
  ).toBe(false);
  expect(
    await createTemporaryStorageAdmission({
      minimumBytes: 1,
      minimumInodes: 0,
    })(),
  ).toBe(true);
});
it("shares a stuck native observation between admission and metrics then recovers", async () => {
  vi.useFakeTimers();
  let finish!: (stats: BigIntStatsFs) => void;
  vi.mocked(statfs).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const observe = createTemporaryStorageObserver();
  const floors = { minimumBytes: 1, minimumInodes: 1 };
  const admit = createTemporaryStorageAdmission(floors, observe);
  const metrics = createTemporaryStorageMetrics("video", { observe, floors });
  const pending = [admit(), metrics()];
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending[0]).toBe(false);
  expect(await pending[1]).toContain(
    'orilla_worker_media_admission_allowed{service="video"} 0\n',
  );
  const again = admit();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await again).toBe(false);
  expect(statfs).toHaveBeenCalledTimes(1);
  finish(healthy);
  await Promise.resolve();
  await Promise.resolve();
  expect(await admit()).toBe(true);
  expect(await metrics()).toContain(
    'orilla_worker_media_admission_allowed{service="video"} 1\n',
  );
});
it("never admits using a late result from a native request whose original deadline expired", async () => {
  vi.useFakeTimers();
  let finish!: (stats: BigIntStatsFs) => void;
  vi.mocked(statfs).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const admit = createTemporaryStorageAdmission({
    minimumBytes: 1,
    minimumInodes: 0,
  });
  const first = admit();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await first).toBe(false);
  const lateJoin = admit();
  finish(healthy);
  expect(await lateJoin).toBe(false);
  expect(statfs).toHaveBeenCalledTimes(1);
  vi.mocked(statfs).mockResolvedValue({ ...healthy, bavail: 0n });
  expect(await admit()).toBe(false);
  expect(statfs).toHaveBeenCalledTimes(2);
  vi.mocked(statfs).mockResolvedValue(healthy);
  expect(await admit()).toBe(true);
});
it("distinguishes available bytes from root-reserved free space and measures inodes", async () => {
  const body = await createTemporaryStorageMetrics("video")();
  expect(body).toContain(
    'orilla_worker_temporary_storage_collection_success{service="video"} 1\n',
  );
  expect(body).toContain(
    'orilla_worker_temporary_storage_bytes{service="video",kind="capacity"} 4096000\n',
  );
  expect(body).toContain(
    'orilla_worker_temporary_storage_bytes{service="video",kind="free"} 1024000\n',
  );
  expect(body).toContain(
    'orilla_worker_temporary_storage_bytes{service="video",kind="available"} 819200\n',
  );
  expect(body).toContain(
    'orilla_worker_temporary_storage_inodes{service="video",kind="capacity"} 100\n',
  );
  expect(body).toContain(
    'orilla_worker_temporary_storage_inodes{service="video",kind="free"} 20\n',
  );
  expect(statfs).toHaveBeenCalledWith(tmpdir(), { bigint: true });
  expect(body).not.toContain(tmpdir());
});
it("preserves measured zero availability and clamps an overdrawn reserved-block allowance", async () => {
  vi.mocked(statfs).mockResolvedValue({ ...healthy, bavail: -10n, ffree: 0n });
  const body = await createTemporaryStorageMetrics("webhooks")();
  expect(body).toContain('kind="available"} 0\n');
  expect(body).toContain('kind="free"} 0\n');
});
it("omits unsupported inode counts without turning unknown into zero", async () => {
  vi.mocked(statfs).mockResolvedValue({ ...healthy, files: 0n, ffree: 0n });
  const body = await createTemporaryStorageMetrics("video")();
  expect(body).toContain('kind="available"} 819200\n');
  expect(body).not.toContain("orilla_worker_temporary_storage_inodes");
});
it.each([
  { bsize: 0n },
  { blocks: 0n },
  { bfree: 1001n },
  { bavail: 251n },
  { ffree: 101n },
])(
  "omits capacity rather than inventing a valid reading for malformed counters %s",
  async (change) => {
    vi.mocked(statfs).mockResolvedValue({ ...healthy, ...change });
    const body = await createTemporaryStorageMetrics("video")();
    expect(body).toContain(
      'orilla_worker_temporary_storage_collection_success{service="video"} 0\n',
    );
    expect(body).not.toContain("orilla_worker_temporary_storage_bytes");
  },
);
it("does not retain old successful bytes after a filesystem failure or disclose its path", async () => {
  const observe = createTemporaryStorageMetrics("video");
  expect(await observe()).toContain('kind="available"} 819200\n');
  vi.mocked(statfs).mockRejectedValue(Error("PRIVATE_FILESYSTEM_PATH"));
  const failed = await observe();
  expect(failed).toContain('service="video"} 0\n');
  expect(failed).not.toContain("storage_bytes");
  expect(failed).not.toContain("PRIVATE_FILESYSTEM_PATH");
});
it("bounds an unresolved probe without launching more filesystem requests, then recovers", async () => {
  vi.useFakeTimers();
  let finish!: (stats: BigIntStatsFs) => void;
  vi.mocked(statfs).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const observe = createTemporaryStorageMetrics("video");
  const first = observe();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await first).toContain('service="video"} 0\n');
  const second = observe();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await second).not.toContain("storage_bytes");
  expect(statfs).toHaveBeenCalledTimes(1);
  finish(healthy);
  await Promise.resolve();
  await Promise.resolve();
  expect(await observe()).toContain('kind="available"} 819200\n');
});
it("reports real counters from the actual temporary filesystem", async () => {
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(statfs).mockImplementation(real.statfs);
  const body = await createTemporaryStorageMetrics("video")();
  expect(body).toContain('service="video"} 1\n');
  expect(body).toMatch(/kind="capacity"} [1-9][0-9]*\n/);
});

it("authenticates before filesystem observation and preserves ready progress when disk observation fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orilla-temporary-metrics-"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const token = "d".repeat(64),
    tokenFile = join(directory, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  vi.stubEnv("WORKER_METRICS_TOKEN_FILE", tokenFile);
  vi.stubEnv("WORKER_METRICS_PORT", String(port));
  vi.stubEnv("WORKER_HEALTH_DIRECTORY", directory);
  const health = await startWorkerHeartbeat("video", { directory });
  await health.beat();
  const endpoint = await startWorkerMetrics("video");
  expect(endpoint).toBeDefined();
  try {
    const url = `http://127.0.0.1:${port}/metrics`;
    expect((await fetch(url)).status).toBe(401);
    expect(statfs).not.toHaveBeenCalled();
    vi.mocked(statfs).mockRejectedValue(Error("PRIVATE_FILESYSTEM_PATH"));
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('orilla_worker_progress_ready{service="video"} 1\n');
    expect(body).toContain(
      'orilla_worker_temporary_storage_collection_success{service="video"} 0\n',
    );
    expect(body).not.toContain("orilla_worker_temporary_storage_bytes");
    expect(body).not.toContain("PRIVATE_FILESYSTEM_PATH");
  } finally {
    await endpoint?.stop();
    await health.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
