import { expect, it } from "vitest";
import { createServer } from "node:http";
import type { Readable } from "node:stream";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  capacityDatabaseUrl,
  capacityProfile,
  capacityOperationSignal,
  runMediaCohorts,
} from "../scripts/capacity/media-cohorts.js";

it("the sustained deadline cancels an in-flight response body without a user signal", async () => {
  const server = createServer((_req, reply) => {
    reply.writeHead(200);
    reply.write("held open");
  });
  const stop = new AbortController(),
    deadline = new AbortController();
  let completion: Promise<string> | undefined;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      { signal: capacityOperationSignal(true, stop.signal, deadline.signal) },
    );
    completion = response.arrayBuffer().then(
      () => "completed",
      () => "aborted",
    );
    deadline.abort();
    expect(
      await Promise.race([
        completion,
        new Promise((resolve) => setTimeout(() => resolve("still open"), 100)),
      ]),
    ).toBe("aborted");
    expect(stop.signal.aborted).toBe(false);
  } finally {
    stop.abort();
    await completion;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("the same deadline cancels an actual S3 SDK body stalled after headers", async () => {
  const server = createServer((_req, reply) => {
    reply.writeHead(200, { "Content-Length": "100" });
    reply.write("held open");
  });
  const stop = new AbortController(),
    deadline = new AbortController();
  let client: S3Client | undefined, completion: Promise<string> | undefined;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    client = new S3Client({
      endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
      maxAttempts: 1,
    });
    const object = await client.send(
      new GetObjectCommand({ Bucket: "fixture", Key: "held" }),
      {
        abortSignal: capacityOperationSignal(
          true,
          stop.signal,
          deadline.signal,
        ),
      },
    );
    completion = (async () => {
      try {
        for await (const _chunk of object.Body as Readable) {
          /* wait for the real transport */
        }
        return "completed";
      } catch {
        return "aborted";
      }
    })();
    deadline.abort();
    expect(
      await Promise.race([
        completion,
        new Promise((resolve) => setTimeout(() => resolve("still open"), 100)),
      ]),
    ).toBe("aborted");
    expect(stop.signal.aborted).toBe(false);
  } finally {
    stop.abort();
    client?.destroy();
    server.closeAllConnections();
    await completion;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("selects sustained media explicitly without changing the default profiles", () => {
  expect(capacityProfile([])).toEqual({
    selection: "all",
    media: false,
    sustained: false,
  });
  expect(capacityProfile(["--profile=media"])).toEqual({
    selection: "media",
    media: true,
    sustained: false,
  });
  expect(capacityProfile(["--profile=sustained"])).toEqual({
    selection: "sustained",
    media: true,
    sustained: true,
  });
  expect(() =>
    capacityProfile(["--profile=media", "--remote=example.test"]),
  ).toThrow();
  expect(() => capacityProfile(["--profile=unknown"])).toThrow();
});

it.each([
  "postgres://fixture:fixture@127.0.0.1/db?host=remote.example",
  "postgres://fixture:fixture@127.0.0.1/db?%68ost=remote.example",
  "postgres://fixture:fixture@127.0.0.1/db?port=9999",
  "postgres://fixture:fixture@127.0.0.1/db#fragment",
  "socket://127.0.0.1/tmp/fixture",
  "postgres://fixture:fixture@remote.example/db",
  "not a database URL",
])(
  "refuses unsafe database routing before any runner resources (%#)",
  (url) => {
    expect(() => capacityDatabaseUrl(url)).toThrow("Loopback fixtures only.");
  },
);

it("keeps the exact plain loopback PostgreSQL connection", () => {
  const value = "postgresql://fixture:fixture@127.0.0.1:5548/db";
  expect(capacityDatabaseUrl(value).href).toBe(value);
});

it("runs the existing media profile for one cohort only", async () => {
  const cohorts: number[] = [];
  let elapsed = 0;
  const result = await runMediaCohorts({
    sustained: false,
    signal: new AbortController().signal,
    now: () => elapsed,
    cohort: async (index) => {
      cohorts.push(index);
      elapsed += 100;
    },
  });
  expect(cohorts).toEqual([1]);
  expect(result).toMatchObject({
    cohorts_completed: 1,
    elapsed_ms: 100,
    minimum_duration_ms: 0,
  });
});

it("keeps the same workload running until at least 30 minutes elapse", async () => {
  const cohorts: number[] = [];
  let elapsed = 0;
  const result = await runMediaCohorts({
    sustained: true,
    signal: new AbortController().signal,
    now: () => elapsed,
    cohort: async (index) => {
      cohorts.push(index);
      elapsed += 300_000;
    },
  });
  expect(cohorts).toEqual([1, 2, 3, 4, 5, 6]);
  expect(result).toMatchObject({
    cohorts_completed: 6,
    elapsed_ms: 1_800_000,
    minimum_duration_ms: 1_800_000,
  });
});

it("cannot claim sustained success from too many short cohorts", async () => {
  let count = 0,
    elapsed = 0;
  await expect(
    runMediaCohorts({
      sustained: true,
      signal: new AbortController().signal,
      now: () => elapsed,
      cohort: async () => {
        count++;
        elapsed += 100;
      },
    }),
  ).rejects.toThrow("minimum duration");
  expect(count).toBe(12);
});

it("stops on a failed cohort and preserves the original failure", async () => {
  let count = 0;
  const error = new Error("actual media verification failed");
  await expect(
    runMediaCohorts({
      sustained: true,
      signal: new AbortController().signal,
      now: () => 0,
      cohort: async () => {
        count++;
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(count).toBe(1);
});

it("does not admit another cohort after cancellation", async () => {
  const stop = new AbortController();
  let count = 0;
  await expect(
    runMediaCohorts({
      sustained: true,
      signal: stop.signal,
      now: () => 0,
      cohort: async () => {
        count++;
        stop.abort();
      },
    }),
  ).rejects.toThrow();
  expect(count).toBe(1);
});

it("rejects a cohort that exceeds the one-hour workload deadline", async () => {
  let elapsed = 0;
  await expect(
    runMediaCohorts({
      sustained: true,
      signal: new AbortController().signal,
      now: () => elapsed,
      cohort: async () => {
        elapsed = 3_600_001;
      },
    }),
  ).rejects.toThrow("deadline");
});
