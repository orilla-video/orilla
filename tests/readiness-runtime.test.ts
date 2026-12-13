import { expect, it } from "vitest";
import pg from "pg";
import { createServer } from "node:http";
import { S3Client, HeadBucketCommand } from "@aws-sdk/client-s3";
import { config } from "../packages/core/infrastructure/config.js";
import { createReadinessProbe } from "../packages/core/infrastructure/readiness.js";

function database() {
  const url = new URL(config.databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.search ||
    url.hash
  )
    throw Error("Loopback fixtures only");
  return new pg.Pool({
    connectionString: url.href,
    max: 1,
    connectionTimeoutMillis: 1000,
    query_timeout: 1000,
  });
}
it("bounds a real pool wait and destroys its late acquisition without leaking or queuing repeated checks", async () => {
  const pool = database(),
    held = await pool.connect();
  let heldReleased = false;
  const probe = createReadinessProbe({
    database: pool,
    headBucket: async () => {},
    timeoutMs: 100,
    cacheMs: 0,
  });
  try {
    const pending = Array.from({ length: 10 }, () => probe.check());
    await expect.poll(() => pool.waitingCount).toBe(1);
    expect(await Promise.all(pending)).toEqual(Array(10).fill(false));
    expect(await probe.check()).toBe(false);
    expect(pool.waitingCount).toBe(1);
    held.release();
    heldReleased = true;
    await expect.poll(() => pool.totalCount).toBe(0);
    expect(await probe.check()).toBe(true);
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(1);
  } finally {
    if (!heldReleased) held.release();
    probe.close();
    await pool.end();
  }
});
it("aborts an actual stalled S3 HEAD, preserves the database connection and recovers on the next check", async () => {
  const pool = database();
  let stall = true,
    aborted = 0,
    heads = 0;
  const server = createServer((req, res) => {
    if (req.method !== "HEAD" || req.url !== "/video/") {
      res.writeHead(403);
      res.end();
      return;
    }
    heads++;
    if (!stall) {
      res.writeHead(200);
      res.end();
      return;
    }
    res.once("close", () => {
      if (!res.writableEnded) aborted++;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const s3 = new S3Client({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: "fixture_access",
      secretAccessKey: "fixture_secret",
    },
    maxAttempts: 1,
  });
  const probe = createReadinessProbe({
    database: pool,
    headBucket: (signal) =>
      s3.send(new HeadBucketCommand({ Bucket: "video" }), {
        abortSignal: signal,
      }),
    timeoutMs: 500,
    cacheMs: 0,
  });
  try {
    expect(await probe.check()).toBe(false);
    await expect.poll(() => aborted).toBe(1);
    expect(heads).toBe(1);
    expect(pool.idleCount).toBe(1);
    stall = false;
    await expect.poll(() => probe.check()).toBe(true);
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(1);
  } finally {
    probe.close();
    s3.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await pool.end();
  }
});
