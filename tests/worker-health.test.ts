import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  startWorkerHeartbeat,
  assertWorkerHealthy,
  queueWorkersHealthy,
} from "../packages/core/infrastructure/worker-health.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-health-test-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("rejects startup until progress is reported and rejects shutdown immediately", async () => {
  const heartbeat = await startWorkerHeartbeat("video", { directory });
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  await heartbeat.beat();
  await expect(
    assertWorkerHealthy("video", { directory }),
  ).resolves.toBeUndefined();
  await heartbeat.stop();
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  await heartbeat.beat();
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
});
it("bounds writes while allowing readiness changes immediately and refreshing long-running service progress", async () => {
  let now = 100000;
  const heartbeat = await startWorkerHeartbeat("webhooks", {
    directory,
    now: () => now,
  });
  await heartbeat.beat();
  const first = await readFile(join(directory, "webhooks.json"), "utf8");
  now += 1000;
  await heartbeat.beat();
  expect(await readFile(join(directory, "webhooks.json"), "utf8")).toBe(first);
  now += 10000;
  await heartbeat.beat();
  expect(await readFile(join(directory, "webhooks.json"), "utf8")).not.toBe(
    first,
  );
  await heartbeat.beat(false);
  await expect(
    assertWorkerHealthy("webhooks", { directory, now }),
  ).rejects.toThrow();
  await heartbeat.beat(true);
  await expect(
    assertWorkerHealthy("webhooks", { directory, now }),
  ).resolves.toBeUndefined();
  expect((await stat(join(directory, "webhooks.json"))).mode & 0o777).toBe(
    0o600,
  );
});
it("rejects missing, malformed, wrong-service, stale, future and dead-process signals", async () => {
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  await writeFile(join(directory, "video.json"), "partial-json");
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  const heartbeat = await startWorkerHeartbeat("video", { directory });
  await heartbeat.beat();
  const signal = JSON.parse(
    await readFile(join(directory, "video.json"), "utf8"),
  );
  const exited = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(String(process.pid))"],
    { encoding: "utf8" },
  );
  for (const patch of [
    { service: "webhooks" },
    { updatedAt: Date.now() - 45001 },
    { updatedAt: Date.now() + 60000 },
    { pid: Number(exited.stdout) },
  ]) {
    await writeFile(
      join(directory, "video.json"),
      JSON.stringify({ ...signal, ...patch }),
    );
    await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  }
});
it("keeps concurrent heartbeat updates readable and does not resurrect readiness during shutdown", async () => {
  const heartbeat = await startWorkerHeartbeat("video", {
    directory,
    intervalMs: 1,
  });
  await Promise.all([heartbeat.beat(), heartbeat.beat(), heartbeat.stop()]);
  await expect(assertWorkerHealthy("video", { directory })).rejects.toThrow();
  expect(
    JSON.parse(await readFile(join(directory, "video.json"), "utf8")).state,
  ).toBe("stopping");
});
it("requires fresh idle polling for each queue while allowing a busy long encode", () => {
  const idle = {
    name: "encode",
    state: "active",
    count: 0,
    lastFetchedOn: 99000,
    lastJobStartedOn: null,
    lastErrorOn: null,
  };
  expect(queueWorkersHealthy([idle], ["encode"], 100000)).toBe(true);
  expect(queueWorkersHealthy([idle], ["encode", "cleanup"], 100000)).toBe(
    false,
  );
  expect(
    queueWorkersHealthy([{ ...idle, lastFetchedOn: 1 }], ["encode"], 100000),
  ).toBe(false);
  expect(
    queueWorkersHealthy([{ ...idle, state: "stopping" }], ["encode"], 100000),
  ).toBe(false);
  expect(
    queueWorkersHealthy(
      [{ ...idle, count: 1, lastFetchedOn: 1, lastJobStartedOn: 1 }],
      ["encode"],
      100000,
    ),
  ).toBe(true);
  expect(
    queueWorkersHealthy(
      [
        {
          ...idle,
          count: 1,
          lastFetchedOn: 1,
          lastJobStartedOn: 1,
          lastErrorOn: 2,
        },
      ],
      ["encode"],
      100000,
    ),
  ).toBe(false);
  expect(
    queueWorkersHealthy([{ ...idle, lastFetchedOn: null }], ["encode"], 100000),
  ).toBe(false);
  expect(queueWorkersHealthy([], [], 100000)).toBe(false);
});
