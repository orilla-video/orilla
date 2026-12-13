import { afterAll, afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import type { PoolClient } from "pg";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { EventEmitter } from "node:events";

afterEach(() => vi.restoreAllMocks());
afterAll(() => pool.end());
it("reports dependency failure as uncached 503 without disclosing driver details", async () => {
  vi.spyOn(pool, "query").mockRejectedValue(Error("PRIVATE_DATABASE_DETAILS"));
  vi.spyOn(pool, "connect").mockRejectedValue(
    Error("PRIVATE_DATABASE_DETAILS"),
  );
  vi.spyOn(s3, "send").mockResolvedValue({} as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const app = await buildApp();
  try {
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ status: "unavailable" });
    expect(response.body).not.toContain("PRIVATE_DATABASE_DETAILS");
  } finally {
    await app.close();
  }
});
it("preserves healthy response and shares cached checks with a bounded bucket signal", async () => {
  const release = vi.fn(),
    query = vi.fn().mockResolvedValue({ rows: [{}] });
  const connect = vi.spyOn(pool, "connect").mockImplementation(
    async () =>
      Object.assign(new EventEmitter(), {
        query,
        release,
      }) as unknown as PoolClient,
  );
  const head = vi
    .spyOn(s3, "send")
    .mockImplementation(async (command: unknown, options?: unknown) => {
      expect(command).toBeInstanceOf(HeadBucketCommand);
      expect(
        (options as { abortSignal: AbortSignal }).abortSignal.aborted,
      ).toBe(false);
      return {} as never;
    });
  const app = await buildApp();
  try {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        app.inject({ method: "GET", url: "/health/ready" }),
      ),
    );
    expect(
      responses.every(
        (r) =>
          r.statusCode === 200 &&
          r.json().status === "ok" &&
          r.headers["cache-control"] === "no-store",
      ),
    ).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(head).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
it("cancels a real active HTTP readiness request before shutdown drains it", async () => {
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn().mockResolvedValue({ rows: [{}] }),
    release: vi.fn(),
  });
  vi.spyOn(pool, "connect").mockImplementation(
    async () => client as unknown as PoolClient,
  );
  let entered!: () => void,
    completed!: (value: unknown) => void,
    preclosed!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    closingStarted = new Promise<void>((r) => {
      preclosed = r;
    });
  let signal!: AbortSignal;
  vi.spyOn(s3, "send").mockImplementation(
    (_command: unknown, options?: unknown) => {
      signal = (options as { abortSignal: AbortSignal }).abortSignal;
      entered();
      return new Promise((resolve) => {
        completed = resolve;
      }) as never;
    },
  );
  const app = await buildApp();
  app.addHook("preClose", async () => {
    preclosed();
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  let closing: Promise<void> | undefined;
  try {
    const response = fetch(
      `http://127.0.0.1:${(app.server.address() as { port: number }).port}/health/ready`,
    );
    await started;
    closing = app.close();
    await closingStarted;
    const aborted = signal.aborted;
    completed({});
    const result = await response;
    expect(aborted).toBe(true);
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ status: "unavailable" });
  } finally {
    completed?.({});
    await (closing ?? app.close());
  }
});
it("keeps liveness available while one pending dependency check reaches the readiness deadline", async () => {
  const connect = vi
    .spyOn(pool, "connect")
    .mockImplementation(() => new Promise(() => {}));
  vi.spyOn(s3, "send").mockResolvedValue({} as never);
  const app = await buildApp();
  try {
    const pending = app
      .inject({ method: "GET", url: "/health/ready" })
      .then((r) => r);
    const live = await app.inject({ method: "GET", url: "/health/live" });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: "ok" });
    const response = await pending;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "unavailable" });
    const repeated = await app.inject({ method: "GET", url: "/health/ready" });
    expect(repeated.statusCode).toBe(503);
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
