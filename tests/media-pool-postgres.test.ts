import { beforeAll, afterAll, afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createTemporaryStorageAdmission } from "../packages/core/infrastructure/worker-temporary-storage.js";
import { PgBoss, type JobWithMetadata } from "pg-boss";
import { config } from "../packages/core/infrastructure/config.js";
import {
  startMediaPool,
  type MediaPool,
} from "../apps/worker/src/media-pool.js";

const database = "media_pool_" + randomUUID().replaceAll("-", "");
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let boss: PgBoss;
const pools: MediaPool[] = [];
beforeAll(async () => {
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  boss = new PgBoss({ connectionString: url.href });
  boss.on("error", () => {});
  await boss.start();
  for (const name of ["encode", "image-render", "static-render"])
    await boss.createQueue(name, {
      retryLimit: 1,
      retryDelay: 0,
      expireInSeconds: 60,
    });
});
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.stop();
  for (const name of ["encode", "image-render", "static-render"])
    await boss.deleteAllJobs(name);
});
afterAll(async () => {
  await boss?.stop({ graceful: true, timeout: 5000 });
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.end();
});
it("preserves created broker jobs and retry budgets during low temporary space, then processes them after recovery", async () => {
  const names = ["encode", "image-render"];
  const ids = await Promise.all(names.map((name) => boss.send(name, {})));
  const measured = await statfs(tmpdir(), { bigint: true });
  let recovered = false,
    observations = 0;
  const admit = createTemporaryStorageAdmission(
    { minimumBytes: 1, minimumInodes: 0 },
    async () => {
      observations++;
      return recovered ? measured : { ...measured, bavail: 0n };
    },
  );
  const starts: string[] = [];
  const pool = startMediaPool(
    boss,
    names.map((name) => ({
      name,
      run: async (job) => {
        starts.push(job.id);
      },
    })),
    { concurrency: 2, pollMs: 20, admit },
  );
  pools.push(pool);
  await expect.poll(() => observations).toBeGreaterThan(1);
  const waiting = (
    await Promise.all(names.map((name) => boss.findJobs(name)))
  ).flat();
  expect(waiting).toHaveLength(2);
  expect(
    waiting.every(
      (job) =>
        job.state === "created" &&
        job.startedOn === null &&
        job.retryCount === 0,
    ),
  ).toBe(true);
  expect(starts).toEqual([]);
  expect(pool.healthy()).toBe(true);
  recovered = true;
  await expect
    .poll(
      async () =>
        (await Promise.all(names.map((name) => boss.findJobs(name))))
          .flat()
          .filter((job) => job.state === "completed").length,
    )
    .toBe(2);
  expect(starts.sort()).toEqual(ids.sort());
  expect(
    (await Promise.all(names.map((name) => boss.findJobs(name))))
      .flat()
      .every((job) => job.retryCount === 0),
  ).toBe(true);
});
it("leaves waiting jobs unclaimed across queues and completes every job within the shared capacity", async () => {
  const starts: Array<{ name: string; release: () => void }> = [];
  let hold = true;
  const names = ["encode", "image-render", "static-render"];
  const shared = randomUUID();
  for (const name of names)
    for (let n = 0; n < 3; n++)
      await boss.send(name, {}, { id: n === 0 ? shared : randomUUID() });
  const pool = startMediaPool(
    boss,
    names.map((name) => ({
      name,
      weight: name === "encode" ? 2 : 1,
      run: async (job: JobWithMetadata<never>) => {
        await new Promise<void>((resolve) => {
          starts.push({ name, release: resolve });
          if (!hold) resolve();
          else
            job.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
        });
      },
    })),
    { concurrency: 2, pollMs: 20 },
  );
  pools.push(pool);
  await expect.poll(() => starts.length).toBe(2);
  const jobs = (
    await Promise.all(names.map((name) => boss.findJobs(name)))
  ).flat();
  expect(jobs.filter((job) => job.state === "active")).toHaveLength(2);
  expect(jobs.filter((job) => job.state === "created")).toHaveLength(7);
  expect(
    jobs
      .filter((job) => job.state === "created")
      .every((job) => job.startedOn === null && job.retryCount === 0),
  ).toBe(true);
  starts[0].release();
  await expect.poll(() => starts.length).toBe(3);
  const next = (
    await Promise.all(names.map((name) => boss.findJobs(name)))
  ).flat();
  expect(next.filter((job) => job.state === "active")).toHaveLength(2);
  hold = false;
  for (const start of starts) start.release();
  await expect
    .poll(
      async () =>
        (await Promise.all(names.map((name) => boss.findJobs(name))))
          .flat()
          .filter((job) => job.state === "completed").length,
    )
    .toBe(9);
  expect(starts).toHaveLength(9);
  expect(pool.healthy()).toBe(true);
});
it("retries a real failed attempt and fences late completion from its predecessor", async () => {
  const id = (await boss.send("encode", {}))!;
  const attempts: number[] = [];
  let release!: () => void;
  const pool = startMediaPool(
    boss,
    [
      {
        name: "encode",
        run: async (job) => {
          attempts.push(job.retryCount);
          if (job.retryCount === 0) throw new Error("Controlled retry");
          await new Promise<void>((resolve) => {
            release = resolve;
            job.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        },
      },
    ],
    { concurrency: 1, pollMs: 20 },
  );
  pools.push(pool);
  await expect.poll(() => attempts).toEqual([0, 1]);
  await boss.complete("encode", { id, retryCount: 0 });
  expect((await boss.findJobs("encode", { id }))[0].state).toBe("active");
  release();
  await expect
    .poll(async () => (await boss.findJobs("encode", { id }))[0].state)
    .toBe("completed");
});
it("aborts the active claim on shutdown and leaves queued work's retry budgets untouched", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await boss.send("encode", {}))!);
  let claimed: JobWithMetadata<never> | undefined;
  const pool = startMediaPool(
    boss,
    [
      {
        name: "encode",
        run: (job) =>
          new Promise<void>((resolve) => {
            claimed = job;
            job.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
      },
    ],
    { concurrency: 1, pollMs: 20 },
  );
  pools.push(pool);
  await expect.poll(() => Boolean(claimed)).toBe(true);
  await pool.stop();
  expect(claimed!.signal.aborted).toBe(true);
  const jobs = (await boss.findJobs("encode")).filter((job) =>
    ids.includes(job.id),
  );
  expect(jobs.filter((job) => job.state === "retry")).toHaveLength(1);
  expect(jobs.filter((job) => job.state === "created")).toHaveLength(2);
  expect(
    jobs
      .filter((job) => job.state === "created")
      .every((job) => job.retryCount === 0 && job.startedOn === null),
  ).toBe(true);
});
it("cancels work after a real broker heartbeat discovers a lost claim", async () => {
  const id = (await boss.send("encode", {}, { heartbeatSeconds: 10 }))!;
  let claimed: JobWithMetadata<never> | undefined;
  const pool = startMediaPool(
    boss,
    [
      {
        name: "encode",
        run: (job) =>
          new Promise<void>((resolve) => {
            claimed = job;
            job.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
      },
    ],
    { concurrency: 1, pollMs: 20 },
  );
  pools.push(pool);
  await expect.poll(() => Boolean(claimed)).toBe(true);
  await boss.cancel("encode", { id, retryCount: 0 });
  await expect
    .poll(() => claimed!.signal.aborted, { timeout: 10_000, interval: 100 })
    .toBe(true);
  expect((await boss.findJobs("encode", { id }))[0].state).toBe("cancelled");
});
