import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkerHeartbeat } from "../packages/core/infrastructure/worker-health.js";

const execute = promisify(execFile);
let directory: string,
  endpoint: string,
  status = 200,
  requests = 0;
const server = createServer((_request, reply) => {
  requests++;
  reply.statusCode = status;
  reply.setHeader("content-length", "0");
  reply.end();
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "orilla-health-probe-"));
  status = 200;
  requests = 0;
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
const probe = (...args: string[]) =>
  execute(
    process.execPath,
    ["--import", "tsx", "scripts/check-runtime.ts", ...args],
    {
      timeout: 10000,
      env: {
        ...process.env,
        WORKER_HEALTH_DIRECTORY: directory,
        S3_ENDPOINT: endpoint,
        S3_PUBLIC_ENDPOINT: endpoint,
      },
    },
  );
it("accepts fresh service progress with PostgreSQL and local S3, preserving dependency-only init probes", async () => {
  const health = await startWorkerHeartbeat("video", { directory });
  await health.beat();
  await expect(probe("--worker=video")).resolves.toMatchObject({
    stdout: "",
    stderr: "",
  });
  await health.stop();
  await expect(probe()).resolves.toMatchObject({ stdout: "", stderr: "" });
  expect(requests).toBe(2);
});
it("fails missing, stale and stopping progress before contacting storage", async () => {
  await expect(probe("--worker=webhooks")).rejects.toMatchObject({
    code: 1,
    stderr: "Worker progress or runtime dependencies are not ready.\n",
  });
  const health = await startWorkerHeartbeat("webhooks", { directory });
  await health.beat();
  const path = join(directory, "webhooks.json");
  const signal = JSON.parse(await readFile(path, "utf8"));
  await writeFile(
    path,
    JSON.stringify({ ...signal, updatedAt: Date.now() - 60000 }),
  );
  await expect(probe("--worker=webhooks")).rejects.toMatchObject({ code: 1 });
  await health.stop();
  await expect(probe("--worker=webhooks")).rejects.toMatchObject({ code: 1 });
  expect(requests).toBe(0);
});
it("still fails unavailable storage when the worker itself is progressing", async () => {
  const health = await startWorkerHeartbeat("video", { directory });
  await health.beat();
  status = 403;
  await expect(probe("--worker=video")).rejects.toMatchObject({
    code: 1,
    stderr: "Worker progress or runtime dependencies are not ready.\n",
  });
  expect(requests).toBeGreaterThan(0);
});
it("rejects an empty or unknown service instead of silently running a dependency-only probe", async () => {
  await expect(probe("--worker=")).rejects.toMatchObject({ code: 1 });
  await expect(probe("--worker=unknown")).rejects.toMatchObject({ code: 1 });
  expect(requests).toBe(0);
});
