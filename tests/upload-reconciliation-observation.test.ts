import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const fixture = vi.hoisted(() => ({
  name: "uploadobserve_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
  created: false,
}));
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg");
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.search ||
    url.hash
  )
    throw Error("Owned loopback database fixtures only.");
  url.pathname = "/" + fixture.name;
  const pool = new pg.Pool({ connectionString: url.href });
  return {
    pool,
    transaction: async <T>(fn: (db: pg.PoolClient) => Promise<T>) => {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const value = await fn(db);
        await db.query("COMMIT");
        return value;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
  };
});
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  s3Cleanup,
  s3Observation,
} from "../packages/core/infrastructure/storage.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
import { reconcileTrackUploads } from "../apps/api/src/modules/uploads/audio-upload-outbox.js";

let admin: pg.Pool, tenant: string;
beforeAll(async () => {
  const url = new URL(config.databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.search ||
    url.hash
  )
    throw Error("Owned loopback database fixtures only.");
  admin = new pg.Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  fixture.created = true;
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Upload observation fixture')",
    [tenant],
  );
  vi.spyOn(s3, "send").mockRejectedValue(
    Error("Owned incomplete storage response") as never,
  );
  vi.spyOn(s3Observation, "send").mockRejectedValue(
    Error("Owned incomplete observation") as never,
  );
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  if (fixture.created) {
    for (let i = 0; ; i++) {
      const n = Number(
        (
          await admin.query(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=$1",
            [fixture.name],
          )
        ).rows[0].count,
      );
      if (!n) break;
      if (i >= 100)
        throw Error("Owned observation fixture connections did not close.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await admin.query(`DROP DATABASE "${fixture.name}"`);
  }
  await admin?.end();
});

async function session(
  kind: "primary" | "audio" | "text" = "primary",
  expired = false,
) {
  const id = randomUUID(),
    assetId = randomUUID(),
    trackId = kind === "primary" ? null : randomUUID();
  const key = trackId
    ? `assets/${assetId}/tracks/${trackId}/uploads/${id}/source`
    : `assets/${assetId}/source`;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Observation','fixture.mp4',$4,$5,1)",
    [
      assetId,
      tenant,
      randomUUID(),
      trackId ? "ready" : "uploading",
      `assets/${assetId}/source`,
    ],
  );
  if (trackId)
    await pool.query(
      "INSERT INTO text_tracks(id,asset_id,language_code,name,track_type,status,source_key) VALUES($1,$2,'en','Observation',$3,'preparing',$4)",
      [trackId, assetId, kind, key],
    );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,status,s3_id,track_id,track_generation,expires_at,checked_at) VALUES($1,$2,$3,$4,'fixture',$5,1,'uploading','known-upload',$6,$7,now()+$8::interval,'2000-01-01Z')",
    [
      id,
      tenant,
      assetId,
      randomUUID(),
      key,
      trackId,
      trackId ? 1 : null,
      expired ? "-1 hour" : "1 hour",
    ],
  );
  return { id, assetId, trackId, key };
}
async function state(id: string) {
  return (
    await pool.query(
      "SELECT u.status,u.s3_id,u.checked_at,a.status AS asset_status FROM uploads u JOIN assets a ON a.id=u.asset_id WHERE u.id=$1",
      [id],
    )
  ).rows[0];
}
const head = (id: string) => ({ ContentLength: 1, Metadata: { upload: id } });

it("expires a primary upload and queues durable cleanup without waiting for storage", async () => {
  const upload = await session("primary", true);
  let release!: () => void;
  const blocked = new Promise<Record<string, never>>((resolve) => {
    release = () => resolve({});
  });
  vi.mocked(s3Observation.send).mockImplementation(
    (() => blocked) as typeof s3.send,
  );
  vi.mocked(s3.send).mockImplementation((() => blocked) as typeof s3.send);
  const running = reconcileUploads();
  try {
    await vi.waitFor(
      async () => expect((await state(upload.id)).status).toBe("expired"),
      { timeout: 300, interval: 20 },
    );
    const row = await state(upload.id);
    expect(row.asset_status).toBe("deleting");
    expect(row.s3_id).toBe("known-upload");
    expect(
      (
        await pool.query(
          "SELECT kind,generation FROM job_outbox WHERE asset_id=$1",
          [upload.assetId],
        )
      ).rows,
    ).toEqual([{ kind: "cleanup", generation: 2 }]);
  } finally {
    release();
    await running;
  }
});

it.each(["primary", "audio", "text"] as const)(
  "does not complete a %s upload from an observation that resolves after cancellation",
  async (kind) => {
    const upload = await session(kind);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.mocked(s3Observation.send).mockImplementation((async (
      command: unknown,
    ) => {
      if (!(command instanceof HeadObjectCommand))
        throw Error("Unexpected owned storage operation");
      deadline.abort();
      return head(upload.id);
    }) as typeof s3.send);
    await (kind === "primary" ? reconcileUploads() : reconcileTrackUploads());
    expect((await state(upload.id)).status).toBe("uploading");
    expect(
      (
        await pool.query(
          "SELECT count(*) FROM job_outbox WHERE asset_id=$1 AND kind='encode'",
          [upload.assetId],
        )
      ).rows[0].count,
    ).toBe("0");
    expect(
      (
        await pool.query(
          "SELECT count(*) FROM track_outbox WHERE track_id=$1 AND kind='track-ingest'",
          [upload.trackId],
        )
      ).rows[0].count,
    ).toBe("0");
  },
);

it.each(["primary", "audio"] as const)(
  "does not mark a locked %s session checked without attempting its observation",
  async (kind) => {
    const upload = await session(kind);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let attempted = false;
    vi.mocked(s3Observation.send).mockImplementation((async (
      command: unknown,
    ) => {
      if (!(command instanceof HeadObjectCommand))
        throw Error("Unexpected owned storage operation");
      attempted = true;
      throw Error("Owned unavailable object");
    }) as typeof s3.send);
    const lock = await pool.connect();
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM uploads WHERE id=$1 FOR UPDATE", [
      upload.id,
    ]);
    const running =
      kind === "primary" ? reconcileUploads() : reconcileTrackUploads();
    try {
      await vi.waitFor(
        async () => {
          const waiting = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE 'UPDATE uploads SET checked_at=%'",
            [fixture.name],
          );
          expect(waiting.rowCount).toBe(1);
        },
        { timeout: 1000, interval: 10 },
      );
      deadline.abort();
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await running;
    }
    expect((await state(upload.id)).checked_at.getTime()).toBeGreaterThan(
      Date.parse("2000-01-01Z"),
    );
    expect(attempted).toBe(true);
  },
);

it("bounds a retryable actual SDK HEAD using the production retry configuration", async () => {
  const upload = await session();
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(503, { "retry-after": "10" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new S3Client({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
    maxAttempts: s3Observation.config.maxAttempts,
  });
  vi.mocked(s3Observation.send).mockImplementation(
    client.send.bind(client) as typeof s3.send,
  );
  const running = reconcileUploads();
  let finished = false;
  void running.then(() => {
    finished = true;
  });
  try {
    await vi.waitFor(() => expect(finished).toBe(true), {
      timeout: 4000,
      interval: 20,
    });
    expect(requests).toBe(1);
    expect((await state(upload.id)).status).toBe("uploading");
  } finally {
    client.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await running;
  }
});

it.each(["primary", "audio", "text"] as const)(
  "preserves the next %s upload's turn when an observation exhausts the batch budget",
  async (kind) => {
    const first = await session(kind),
      next = await session(kind);
    await pool.query(
      "UPDATE uploads SET checked_at='1999-01-01Z' WHERE id=$1",
      [first.id],
    );
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    vi.mocked(s3Observation.send).mockImplementation((async (
      command: unknown,
    ) => {
      if (!(command instanceof HeadObjectCommand))
        throw Error("Unexpected owned storage operation");
      if (command.input.Key === first.key) {
        deadline.abort();
        throw Error("Owned timeout");
      }
      return head(next.id);
    }) as typeof s3.send);
    await (kind === "primary" ? reconcileUploads() : reconcileTrackUploads());
    expect((await state(next.id)).status).toBe("uploading");
    expect((await state(next.id)).checked_at.toISOString()).toBe(
      "2000-01-01T00:00:00.000Z",
    );
    expect((await state(first.id)).checked_at.getTime()).toBeGreaterThan(
      Date.parse("2000-01-01Z"),
    );
    timeout.mockRestore();
    vi.mocked(s3Observation.send).mockImplementation((async (
      command: unknown,
    ) => {
      if (!(command instanceof HeadObjectCommand))
        throw Error("Unexpected owned storage operation");
      return head(command.input.Key === next.key ? next.id : first.id);
    }) as typeof s3.send);
    await (kind === "primary" ? reconcileUploads() : reconcileTrackUploads());
    expect((await state(next.id)).status).toBe("completed");
  },
);

it("gives track observations a fresh budget after primary observations time out", async () => {
  const primary = await session(),
    track = await session("audio");
  const firstBudget = new AbortController(),
    secondBudget = new AbortController();
  vi.spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(firstBudget.signal)
    .mockReturnValue(secondBudget.signal);
  vi.mocked(s3Observation.send).mockImplementation((async (
    command: unknown,
  ) => {
    if (!(command instanceof HeadObjectCommand))
      throw Error("Unexpected owned storage operation");
    if (command.input.Key === primary.key) {
      firstBudget.abort();
      throw Error("Owned primary timeout");
    }
    return head(track.id);
  }) as typeof s3.send);
  await reconcileUploads();
  expect((await state(primary.id)).status).toBe("uploading");
  expect((await state(track.id)).status).toBe("completed");
});

it.each(["primary", "audio", "text"] as const)(
  "still expires a pending %s upload after its observation budget is exhausted",
  async (kind) => {
    const first = await session(kind),
      expired = await session(kind, true);
    await pool.query(
      "UPDATE uploads SET checked_at='1999-01-01Z' WHERE id=$1",
      [first.id],
    );
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.mocked(s3Observation.send).mockImplementation((async () => {
      deadline.abort();
      throw Error("Owned timeout");
    }) as typeof s3.send);
    await (kind === "primary" ? reconcileUploads() : reconcileTrackUploads());
    expect((await state(expired.id)).status).toBe("expired");
    expect((await state(expired.id)).asset_status).toBe(
      kind === "primary" ? "deleting" : "ready",
    );
    const queued =
      kind === "primary"
        ? await pool.query(
            "SELECT kind,generation FROM job_outbox WHERE asset_id=$1",
            [expired.assetId],
          )
        : await pool.query(
            "SELECT kind,generation FROM track_outbox WHERE track_id=$1",
            [expired.trackId],
          );
    expect(queued.rows).toEqual([
      { kind: kind === "primary" ? "cleanup" : "track-cleanup", generation: 2 },
    ]);
  },
);

it.each(["primary", "audio"] as const)(
  "cancels a stalled actual SDK HEAD for %s within its batch deadline",
  async (kind) => {
    const upload = await session(kind);
    const terminal = kind === "primary" ? await session() : null;
    if (terminal) {
      await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
        terminal.assetId,
      ]);
      await pool.query(
        "UPDATE uploads SET status='cancelled',s3_id=NULL WHERE id=$1",
        [terminal.id],
      );
    }
    let terminalDeleted = false;
    let arrived = 0;
    const server = createServer((_req, _res) => {
      arrived++;
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const client = new S3Client({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
      maxAttempts: s3Observation.config.maxAttempts,
    });
    vi.spyOn(s3Cleanup, "send").mockImplementation((async (
      command: unknown,
    ) => {
      if (command instanceof ListMultipartUploadsCommand)
        return { Uploads: [], IsTruncated: false };
      if (
        command instanceof DeleteObjectCommand &&
        command.input.Key === terminal?.key
      ) {
        terminalDeleted = true;
        return {};
      }
      throw Error("Unexpected owned storage operation");
    }) as typeof s3Cleanup.send);
    vi.mocked(s3Observation.send).mockImplementation(
      client.send.bind(client) as typeof s3.send,
    );
    const run =
      kind === "primary" ? reconcileUploads() : reconcileTrackUploads();
    let finished = false;
    void run.then(() => {
      finished = true;
    });
    try {
      await vi.waitFor(() => expect(finished).toBe(true), {
        timeout: 4000,
        interval: 20,
      });
      expect(arrived).toBe(1);
      expect((await state(upload.id)).status).toBe("uploading");
      if (terminal) expect(terminalDeleted).toBe(true);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await run;
    }
  },
);
