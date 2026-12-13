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
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";

const fixture = vi.hoisted(() => ({
  name: "nativecleanup_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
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
import { config } from "../packages/core/infrastructure/config.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import { processCleanup } from "../apps/worker/src/jobs/cleanup.js";
import { processTrackCleanup } from "../apps/worker/src/jobs/tracks.js";
import { deleteTextTrack } from "../apps/api/src/modules/tracks/track-service.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
import { describeUpload } from "../apps/api/src/modules/uploads/upload-description.js";
import { reconcileNativeUploadCleanup } from "../apps/api/src/modules/uploads/native-upload-cleanup.js";
import {
  abortUploadMultipart,
  abortTrackMultipart,
  abortStoredUploadMultipart,
} from "../packages/core/assets/track-uploads.js";

let admin: pg.Pool, tenant: string;
const multiparts = new Map<string, string>();
const unlistedParts = new Map<string, string>();
const objects = new Set<string>();
beforeEach(() => {
  vi.spyOn(s3Cleanup, "send").mockImplementation((...args) =>
    Reflect.apply(s3.send, s3, args),
  );
});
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
    "INSERT INTO tenants(id,name) VALUES($1,'Native cleanup fixture')",
    [tenant],
  );
  multiparts.clear();
  unlistedParts.clear();
  objects.clear();
  vi.spyOn(s3, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof ListMultipartUploadsCommand)
      return {
        Uploads: [...multiparts]
          .filter(([, key]) => key.startsWith(command.input.Prefix!))
          .map(([UploadId, Key]) => ({ Key, UploadId })),
        IsTruncated: false,
      };
    if (command instanceof AbortMultipartUploadCommand) {
      multiparts.delete(command.input.UploadId!);
      unlistedParts.delete(command.input.UploadId!);
      return {};
    }
    if (command instanceof ListPartsCommand) {
      if (
        multiparts.get(command.input.UploadId!) === command.input.Key ||
        unlistedParts.get(command.input.UploadId!) === command.input.Key
      )
        return {
          Parts: [{ PartNumber: 1, Size: 1, ETag: "fixture" }],
          IsTruncated: false,
        };
      throw Object.assign(Error("Upload absent"), { name: "NoSuchUpload" });
    }
    if (command instanceof ListObjectsV2Command)
      return {
        IsTruncated: false,
        Contents: [...objects]
          .filter((key) => key.startsWith(command.input.Prefix!))
          .map((Key) => ({ Key })),
      };
    if (command instanceof DeleteObjectsCommand) {
      for (const object of command.input.Delete!.Objects!)
        objects.delete(object.Key!);
      return {};
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
      return {};
    }
    throw Error("Unexpected storage operation in owned fixture.");
  }) as typeof s3.send);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  if (fixture.created) {
    // pool.end resolves after removing clients; PostgreSQL may still be closing
    // their sockets. Do not forcibly terminate a client that is shutting down.
    for (let i = 0; ; i++) {
      const active = Number(
        (
          await admin.query(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=$1",
            [fixture.name],
          )
        ).rows[0].count,
      );
      if (!active) break;
      if (i >= 100)
        throw Error("Owned cleanup fixture connections did not close.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await admin.query(`DROP DATABASE "${fixture.name}"`);
  }
  await admin?.end();
});
async function session({
  status = "deleting",
  uploadStatus = "cancelled",
  s3Id = null as string | null,
} = {}) {
  const assetId = randomUUID(),
    id = randomUUID(),
    key = `assets/${assetId}/source`;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Fixture','fixture.mp4',$4,$5,1)",
    [assetId, tenant, randomUUID(), status, key],
  );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,status,s3_id) VALUES($1,$2,$3,$4,'fixture',$5,1,$6,$7)",
    [id, tenant, assetId, randomUUID(), key, uploadStatus, s3Id],
  );
  return { id, assetId, key };
}
async function trackSession({
  trackType = "text",
  status = "deleting",
  uploadStatus = "cancelled",
  s3Id = null as string | null,
} = {}) {
  const upload = await session({ status, uploadStatus, s3Id });
  const trackId = randomUUID();
  const key = `assets/${upload.assetId}/tracks/${trackId}/uploads/${upload.id}/source`;
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,language_code,name,status,track_type,source_key) VALUES($1,$2,'en','Fixture','preparing',$3,$4)",
    [trackId, upload.assetId, trackType, key],
  );
  await pool.query("UPDATE uploads SET track_id=$2,object_key=$3 WHERE id=$1", [
    upload.id,
    trackId,
    key,
  ]);
  return { ...upload, key, trackId };
}

it("multipart deadline: rejects a final discovery result that arrives after cancellation", async () => {
  const controller = new AbortController();
  vi.mocked(s3.send).mockImplementationOnce((async () => {
    controller.abort();
    return { Uploads: [], IsTruncated: false };
  }) as typeof s3.send);
  await expect(
    abortUploadMultipart(
      { object_key: "owned/source", s3_id: null },
      controller.signal,
    ),
  ).rejects.toThrow();
});

it("multipart deadline: keeps an exact-object delete pending if its acknowledgement arrives after cancellation", async () => {
  const upload = await session({ status: "deleted", s3Id: "late-delete" });
  objects.add(upload.key);
  const controller = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const original = vi.mocked(s3.send).getMockImplementation()!;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const result = await (original as (...args: unknown[]) => unknown)(
      command,
      ...args,
    );
    if (command instanceof DeleteObjectCommand) controller.abort();
    return result;
  }) as typeof s3.send);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 1,
  });
  expect(
    (
      await pool.query(
        "SELECT s3_id,cleanup_token,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0],
  ).toMatchObject({ s3_id: "late-delete", cleanup_token: null });
  expect(
    Number(
      (
        await pool.query(
          "SELECT extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
          [upload.id],
        )
      ).rows[0].seconds,
    ),
  ).toBeLessThanOrEqual(60);
});

async function groupedSessions(kind: "asset" | "track") {
  const first =
    kind === "asset"
      ? await session({ s3Id: "group-0" })
      : await trackSession({ status: "ready", s3Id: "group-0" });
  const trackId = "trackId" in first ? first.trackId : null;
  if (trackId)
    await pool.query("UPDATE text_tracks SET status='deleting' WHERE id=$1", [
      trackId,
    ]);
  const sessions = [{ ...first, s3Id: "group-0" }];
  for (let i = 1; i < 3; i++) {
    const id = randomUUID(),
      key = trackId
        ? `assets/${first.assetId}/tracks/${trackId}/uploads/${id}/source`
        : `assets/${first.assetId}/uploads/${id}/source`;
    await pool.query(
      "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,status,s3_id,track_id,track_generation) VALUES($1,$2,$3,$4,'fixture',$5,1,'cancelled',$6,$7,$8)",
      [
        id,
        tenant,
        first.assetId,
        randomUUID(),
        key,
        `group-${i}`,
        trackId,
        trackId ? 1 : null,
      ],
    );
    sessions.push({ ...first, id, key, s3Id: `group-${i}` });
  }
  for (let i = 0; i < sessions.length; i++) {
    await pool.query("UPDATE uploads SET checked_at=$2 WHERE id=$1", [
      sessions[i].id,
      new Date(Date.UTC(2000 + i, 0, 1)),
    ]);
    unlistedParts.set(sessions[i].s3Id, sessions[i].key);
    objects.add(sessions[i].key);
  }
  const run = () =>
    kind === "asset"
      ? processCleanup({
          data: { assetId: first.assetId, generation: 1 },
        } as never)
      : processTrackCleanup({ data: { trackId, generation: 1 } } as never);
  return { sessions, run, first, trackId };
}

it.each(["asset", "track"] as const)(
  "multipart groups: a failed first session does not starve other %s sessions",
  async (kind) => {
    const { sessions, run, first, trackId } = await groupedSessions(kind);
    const original = vi.mocked(s3.send).getMockImplementation()!;
    vi.mocked(s3.send).mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      if (
        command instanceof AbortMultipartUploadCommand &&
        command.input.UploadId === "group-0"
      )
        throw Error("Owned persistent multipart failure");
      return (original as (...args: unknown[]) => unknown)(command, ...args);
    }) as typeof s3.send);
    await expect(run()).rejects.toThrow("Owned persistent multipart failure");
    expect([...unlistedParts.keys()]).toEqual(["group-0"]);
    expect(sessions.every((u) => objects.has(u.key))).toBe(true);
    expect(
      (
        await pool.query("SELECT status FROM assets WHERE id=$1", [
          first.assetId,
        ])
      ).rows[0].status,
    ).toBe(kind === "asset" ? "deleting" : "ready");
    if (trackId)
      expect(
        (
          await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
            trackId,
          ])
        ).rows[0].status,
      ).toBe("deleting");
    vi.mocked(s3.send).mockImplementation(original);
    await run();
    expect(sessions.every((u) => !objects.has(u.key))).toBe(true);
  },
);

it.each(["asset", "track"] as const)(
  "multipart groups: a locked attempt timestamp does not starve other %s sessions",
  async (kind) => {
    const { sessions, run } = await groupedSessions(kind);
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      // The journal's KEY SHARE can proceed, but the attempt timestamp cannot.
      await lock.query("SELECT id FROM uploads WHERE id=$1 FOR NO KEY UPDATE", [
        sessions[0].id,
      ]);
      await expect(run()).rejects.toMatchObject({ code: "55P03" });
      expect([...unlistedParts.keys()]).toEqual([]);
      expect(sessions.every((u) => objects.has(u.key))).toBe(true);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    await run();
    expect(sessions.every((u) => !objects.has(u.key))).toBe(true);
  },
);

it.each(["asset", "track"] as const)(
  "multipart groups: exhausted %s cleanup resumes with unvisited sessions first",
  async (kind) => {
    const { sessions, run, first, trackId } = await groupedSessions(kind);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let phase = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30000 || (kind === "track" && ms === 10000)
        ? phase.signal
        : timeout(ms),
    );
    const original = vi.mocked(s3.send).getMockImplementation()!;
    vi.mocked(s3.send).mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      const result = await (original as (...args: unknown[]) => unknown)(
        command,
        ...args,
      );
      if (
        command instanceof AbortMultipartUploadCommand &&
        command.input.UploadId === "group-0"
      )
        phase.abort(Error("Owned shared cleanup deadline"));
      return result;
    }) as typeof s3.send);
    await expect(run()).rejects.toThrow();
    expect(unlistedParts.has("group-1")).toBe(true);
    expect(unlistedParts.has("group-2")).toBe(true);
    expect(
      (
        await pool.query("SELECT checked_at FROM uploads WHERE id=$1", [
          sessions[0].id,
        ])
      ).rows[0].checked_at.getTime(),
    ).toBeGreaterThan(Date.UTC(2002, 0, 1));
    phase = new AbortController();
    await expect(run()).rejects.toThrow();
    expect(unlistedParts.has("group-1")).toBe(false);
    expect(unlistedParts.has("group-2")).toBe(false);
    expect(sessions.every((u) => objects.has(u.key))).toBe(true);
    expect(
      (
        await pool.query("SELECT status FROM assets WHERE id=$1", [
          first.assetId,
        ])
      ).rows[0].status,
    ).toBe(kind === "asset" ? "deleting" : "ready");
    if (trackId)
      expect(
        (
          await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
            trackId,
          ])
        ).rows[0].status,
      ).toBe("deleting");
    phase = new AbortController();
    vi.mocked(s3.send).mockImplementation(original);
    await run();
    expect(sessions.every((u) => !objects.has(u.key))).toBe(true);
  },
);

it.each(["non-progress", "incomplete-list"])(
  "prefix cleanup: retains asset deletion intent after %s and succeeds on retry",
  async (mode) => {
    const upload = await session({ s3Id: "prefix-known" });
    objects.add(upload.key);
    const original = vi.mocked(s3.send).getMockImplementation()!;
    vi.mocked(s3.send).mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      if (mode === "incomplete-list" && command instanceof ListObjectsV2Command)
        return { Contents: [], IsTruncated: true };
      const result = await (original as (...args: unknown[]) => unknown)(
        command,
        ...args,
      );
      if (mode === "non-progress" && command instanceof DeleteObjectsCommand)
        objects.add(upload.key);
      return result;
    }) as typeof s3.send);
    await expect(
      processCleanup({
        data: { assetId: upload.assetId, generation: 1 },
      } as never),
    ).rejects.toThrow(
      mode === "non-progress"
        ? "Prefix cleanup request budget exhausted"
        : "Incomplete prefix cleanup observation",
    );
    const pending = (
      await pool.query(
        "SELECT a.status,u.s3_id FROM assets a JOIN uploads u ON u.asset_id=a.id WHERE u.id=$1",
        [upload.id],
      )
    ).rows[0];
    expect(pending).toEqual({ status: "deleting", s3_id: "prefix-known" });
    expect(objects.has(upload.key)).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT count(*) FROM asset_events WHERE asset_id=$1 AND type='deleted'",
          [upload.assetId],
        )
      ).rows[0].count,
    ).toBe("0");
    vi.mocked(s3.send).mockImplementation(original);
    await processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never);
    expect(objects.has(upload.key)).toBe(false);
    expect(
      (
        await pool.query("SELECT status FROM assets WHERE id=$1", [
          upload.assetId,
        ])
      ).rows[0].status,
    ).toBe("deleted");
    expect(
      (
        await pool.query("SELECT cleanup_s3_id FROM uploads WHERE id=$1", [
          upload.id,
        ])
      ).rows[0].cleanup_s3_id,
    ).toBe("prefix-known");
  },
);

it.each(["text", "audio"] as const)(
  "standalone track deletion: resweeps late %s writes while preserving the ready video",
  async (trackType) => {
    const upload = await trackSession({
      status: "ready",
      trackType,
      uploadStatus: "uploading",
      s3Id: "standalone-known",
    });
    const sibling = await trackSession({ status: "ready", trackType });
    sibling.key = `assets/${upload.assetId}/tracks/${sibling.trackId}/uploads/${sibling.id}/source`;
    await pool.query(
      "UPDATE text_tracks SET asset_id=$2,name='Sibling',source_key=$3 WHERE id=$1",
      [sibling.trackId, upload.assetId, sibling.key],
    );
    await pool.query(
      "UPDATE uploads SET asset_id=$2,object_key=$3 WHERE id=$1",
      [sibling.id, upload.assetId, sibling.key],
    );
    objects.add(sibling.key);
    const parentSource = (
      await pool.query("SELECT source_key FROM assets WHERE id=$1", [
        upload.assetId,
      ])
    ).rows[0].source_key;
    objects.add(parentSource);
    await deleteTextTrack(
      tenant,
      upload.assetId,
      upload.trackId,
      false,
      trackType,
    );
    await processTrackCleanup({
      data: { trackId: upload.trackId, generation: 2 },
    } as never);
    // No ingest attempt was created: only the native session owns these writes.
    expect(
      (await pool.query("SELECT count(*) FROM track_attempts")).rows[0].count,
    ).toBe("0");
    unlistedParts.set("standalone-known", upload.key);
    multiparts.set("standalone-lost-create", upload.key);
    objects.add(upload.key);
    objects.add(upload.key + "-neighbor");
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 0,
    });
    expect(unlistedParts.size).toBe(0);
    expect(multiparts.size).toBe(0);
    expect(objects).toEqual(
      new Set([sibling.key, upload.key + "-neighbor", parentSource]),
    );
    expect(
      (
        await pool.query("SELECT status FROM assets WHERE id=$1", [
          upload.assetId,
        ])
      ).rows[0].status,
    ).toBe("ready");
    expect(
      (
        await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
          upload.trackId,
        ])
      ).rows[0].status,
    ).toBe("deleted");
    expect(
      (
        await pool.query(
          "SELECT s3_id FROM upload_multipart_cleanup WHERE upload_id=$1 ORDER BY s3_id",
          [upload.id],
        )
      ).rows.map((r) => r.s3_id),
    ).toEqual(["standalone-known", "standalone-lost-create"]);
    // A clean observation cannot retire an upload whose future writer is unknown.
    objects.add(upload.key);
    unlistedParts.set("standalone-known", upload.key);
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 0,
      failed: 0,
    });
    expect(objects.has(upload.key)).toBe(true);
    await pool.query(
      "UPDATE uploads SET next_cleanup_at='-infinity' WHERE id=$1",
      [upload.id],
    );
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 0,
    });
    expect(objects.has(upload.key)).toBe(false);
    expect(unlistedParts.size).toBe(0);
  },
);

it("standalone track deletion: waits for a dependent reader before any terminal resweep", async () => {
  const upload = await trackSession({
    status: "ready",
    s3Id: "dependent-source",
  });
  const childId = randomUUID();
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,language_code,name,status,source_track_id) VALUES($1,$2,'en','Dependent','preparing',$3)",
    [childId, upload.assetId, upload.trackId],
  );
  await deleteTextTrack(tenant, upload.assetId, upload.trackId);
  objects.add(upload.key);
  await expect(
    processTrackCleanup({
      data: { trackId: upload.trackId, generation: 2 },
    } as never),
  ).rejects.toThrow("Audio source materialization");
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 0,
    failed: 0,
  });
  expect(objects.has(upload.key)).toBe(true);
  await pool.query(
    "UPDATE text_tracks SET status='ready',source_track_id=NULL WHERE id=$1",
    [childId],
  );
  await processTrackCleanup({
    data: { trackId: upload.trackId, generation: 2 },
  } as never);
  objects.add(upload.key);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
  expect(objects.has(upload.key)).toBe(false);
});

it("standalone track deletion: revalidates the deleted owner before removing the object", async () => {
  const upload = await trackSession({ status: "ready" });
  await pool.query(
    "UPDATE text_tracks SET status='deleted',source_key=NULL WHERE id=$1",
    [upload.trackId],
  );
  objects.add(upload.key);
  const send = vi.mocked(s3.send).getMockImplementation()!;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof ListMultipartUploadsCommand)
      await pool.query(
        "UPDATE text_tracks SET status='preparing' WHERE id=$1",
        [upload.trackId],
      );
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 1,
  });
  expect(objects.has(upload.key)).toBe(true);
});

it("standalone track deletion: rejects a deleted track from a different asset", async () => {
  const upload = await trackSession({ status: "ready" });
  const other = await session({ status: "ready" });
  await pool.query(
    "UPDATE text_tracks SET status='deleted',asset_id=$2 WHERE id=$1",
    [upload.trackId, other.assetId],
  );
  objects.add(upload.key);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 0,
    failed: 0,
  });
  expect(objects.has(upload.key)).toBe(true);
});

it.each(["cancelled", "expired"])(
  "standalone track deletion: retries failed %s cleanup without losing exact-key intent",
  async (uploadStatus) => {
    const upload = await trackSession({
      status: "ready",
      uploadStatus,
      s3Id: "standalone-retry",
    });
    await pool.query(
      "UPDATE text_tracks SET status='deleted',source_key=NULL WHERE id=$1",
      [upload.trackId],
    );
    unlistedParts.set("standalone-retry", upload.key);
    objects.add(upload.key);
    vi.mocked(s3.send).mockRejectedValueOnce(
      Error("Owned storage unavailable") as never,
    );
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 1,
    });
    expect(objects.has(upload.key)).toBe(true);
    const row = (
      await pool.query(
        "SELECT extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0];
    expect(Number(row.seconds)).toBeGreaterThan(50);
    expect(Number(row.seconds)).toBeLessThanOrEqual(60);
    await pool.query(
      "UPDATE uploads SET next_cleanup_at='-infinity' WHERE id=$1",
      [upload.id],
    );
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 0,
    });
    expect(objects.size).toBe(0);
    expect(unlistedParts.size).toBe(0);
  },
);

it.each(["preparing", "ready", "deleting", "errored"])(
  "standalone track deletion: preserves a %s track until its cleanup finishes",
  async (trackStatus) => {
    const upload = await trackSession({
      status: "ready",
      s3Id: "protected-track",
    });
    await pool.query("UPDATE text_tracks SET status=$2 WHERE id=$1", [
      upload.trackId,
      trackStatus,
    ]);
    multiparts.set("protected-track", upload.key);
    objects.add(upload.key);
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 0,
      failed: 0,
    });
    expect(multiparts.has("protected-track")).toBe(true);
    expect(objects.has(upload.key)).toBe(true);
  },
);

it.each(["text", "audio"])(
  "track multipart recovery: retains the known %s ID when deleting the parent",
  async (trackType) => {
    const upload = await trackSession({
      trackType,
      uploadStatus: "uploading",
      s3Id: "track-known",
    });
    await processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never);
    const row = (
      await pool.query("SELECT * FROM uploads WHERE id=$1", [upload.id])
    ).rows[0];
    expect(row.status).toBe("cancelled");
    expect(row.s3_id).toBeNull();
    expect(row.cleanup_s3_id).toBe("track-known");
    expect(describeUpload(row)).not.toHaveProperty("cleanup_s3_id");
    expect(describeUpload(row).s3UploadId).toBeNull();
  },
);

it.each([
  ["text", "cancelled"],
  ["text", "expired"],
  ["audio", "cancelled"],
  ["audio", "expired"],
])(
  "track multipart recovery: resweeps a %s %s session after parent deletion",
  async (trackType, uploadStatus) => {
    const upload = await trackSession({
      trackType,
      uploadStatus,
      status: "deleted",
    });
    await pool.query(
      "UPDATE uploads SET cleanup_s3_id='retained-track' WHERE id=$1",
      [upload.id],
    );
    // These parts are no longer discoverable by ListMultipartUploads.
    unlistedParts.set("retained-track", upload.key);
    unlistedParts.set("unrelated", upload.key + "-neighbor");
    objects.add(upload.key);
    objects.add(upload.key + "-neighbor");
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 0,
    });
    expect([...unlistedParts.keys()]).toEqual(["unrelated"]);
    expect([...objects]).toEqual([upload.key + "-neighbor"]);
    const row = (
      await pool.query(
        "SELECT cleanup_s3_id,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0];
    expect(row.cleanup_s3_id).toBe("retained-track");
    expect(Number(row.seconds)).toBeGreaterThan(590);
  },
);

it("track multipart recovery: retries a failed abort without losing the retained ID", async () => {
  const upload = await trackSession({ status: "deleted" });
  await pool.query(
    "UPDATE uploads SET cleanup_s3_id='retry-track' WHERE id=$1",
    [upload.id],
  );
  unlistedParts.set("retry-track", upload.key);
  objects.add(upload.key);
  vi.mocked(s3.send).mockRejectedValueOnce(
    Error("Owned storage failure") as never,
  );
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 1,
  });
  expect(unlistedParts.has("retry-track")).toBe(true);
  expect(objects.has(upload.key)).toBe(true);
  const row = (
    await pool.query(
      "SELECT cleanup_s3_id,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
      [upload.id],
    )
  ).rows[0];
  expect(row.cleanup_s3_id).toBe("retry-track");
  expect(Number(row.seconds)).toBeGreaterThan(50);
  expect(Number(row.seconds)).toBeLessThanOrEqual(60);
  await pool.query("UPDATE uploads SET next_cleanup_at=now() WHERE id=$1", [
    upload.id,
  ]);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
  expect(unlistedParts.size).toBe(0);
  expect(objects.size).toBe(0);
});

it("track multipart recovery: reuses a retained ID in the existing track cleanup path", async () => {
  const upload = await trackSession({ status: "deleted" });
  await pool.query(
    "UPDATE uploads SET cleanup_s3_id='retained-track' WHERE id=$1",
    [upload.id],
  );
  unlistedParts.set("retained-track", upload.key);
  await abortTrackMultipart(upload.trackId);
  expect(unlistedParts.size).toBe(0);
});
it("discovers an ambiguous primary multipart create before marking its asset deleted", async () => {
  const upload = await session();
  multiparts.set("lost-create-receipt", upload.key);
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  expect(multiparts.size).toBe(0);
  expect(
    (
      await pool.query("SELECT status FROM assets WHERE id=$1", [
        upload.assetId,
      ])
    ).rows[0].status,
  ).toBe("deleted");
});
it("resweeps a multipart create and object that arrive after the asset was deleted", async () => {
  const upload = await session();
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  multiparts.set("late-create", upload.key);
  objects.add(upload.key);
  await reconcileUploads();
  expect(multiparts.size).toBe(0);
  expect(objects.has(upload.key)).toBe(false);
});

it("keeps the known multipart ID as private cleanup intent after clearing the public session ID", async () => {
  const upload = await session({ s3Id: "known-multipart" });
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  const row = (
    await pool.query(
      "SELECT s3_id,to_jsonb(u)->>'cleanup_s3_id' AS cleanup_s3_id FROM uploads u WHERE id=$1",
      [upload.id],
    )
  ).rows[0];
  expect(row).toEqual({ s3_id: null, cleanup_s3_id: "known-multipart" });
  const publicSession = describeUpload(
    (await pool.query("SELECT * FROM uploads WHERE id=$1", [upload.id]))
      .rows[0],
  );
  expect(publicSession.s3UploadId).toBeNull();
  expect(publicSession).not.toHaveProperty("cleanup_s3_id");
  expect(publicSession).not.toHaveProperty("next_cleanup_at");
  vi.mocked(s3.send).mockClear();
  await reconcileNativeUploadCleanup();
  expect(
    vi
      .mocked(s3.send)
      .mock.calls.some(
        ([command]) =>
          command instanceof AbortMultipartUploadCommand &&
          command.input.UploadId === "known-multipart",
      ),
  ).toBe(true);
});

it("preserves deletion intent and the known ID when multipart cleanup fails", async () => {
  const upload = await session({ s3Id: "known" });
  vi.mocked(s3.send).mockRejectedValueOnce(
    Error("Storage unavailable") as never,
  );
  await expect(
    processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never),
  ).rejects.toThrow();
  expect(
    (
      await pool.query("SELECT status FROM assets WHERE id=$1", [
        upload.assetId,
      ])
    ).rows[0].status,
  ).toBe("deleting");
  expect(
    (await pool.query("SELECT s3_id FROM uploads WHERE id=$1", [upload.id]))
      .rows[0].s3_id,
  ).toBe("known");
});

it("keeps an asset deleting when parts survive a successful abort", async () => {
  const upload = await session({ s3Id: "in-flight" });
  unlistedParts.set("in-flight", upload.key);
  objects.add(upload.key);
  vi.mocked(s3.send).mockResolvedValueOnce({} as never);
  await expect(
    processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never),
  ).rejects.toThrow();
  expect(
    (
      await pool.query("SELECT status FROM assets WHERE id=$1", [
        upload.assetId,
      ])
    ).rows[0].status,
  ).toBe("deleting");
  expect(objects.has(upload.key)).toBe(true);
  expect(unlistedParts.has("in-flight")).toBe(true);
  // The next pass must reuse the retained ID, even without a multipart listing.
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  expect(unlistedParts.has("in-flight")).toBe(false);
  expect(objects.has(upload.key)).toBe(false);
});

it.each([
  ["denied", null],
  ["truncated", { Parts: [], IsTruncated: true }],
  ["incomplete", { Parts: [] }],
])(
  "retries terminal cleanup on %s part verification without deleting the object",
  async (_mode, response) => {
    const upload = await session({ status: "deleted", s3Id: "verify" });
    objects.add(upload.key);
    const send = vi.mocked(s3.send).getMockImplementation()!;
    vi.mocked(s3.send).mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      if (command instanceof ListPartsCommand) {
        if (response) return response;
        throw Object.assign(Error("Denied"), { name: "AccessDenied" });
      }
      return (send as (...args: unknown[]) => unknown)(command, ...args);
    }) as typeof s3.send);
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 1,
      failed: 1,
    });
    expect(objects.has(upload.key)).toBe(true);
    const row = (
      await pool.query(
        "SELECT s3_id,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0];
    expect(row.s3_id).toBe("verify");
    expect(Number(row.seconds)).toBeGreaterThan(50);
    expect(Number(row.seconds)).toBeLessThanOrEqual(60);
  },
);

it("checks residual parts even when abort reports NoSuchUpload", async () => {
  const upload = await session({ s3Id: "already-aborted" });
  unlistedParts.set("already-aborted", upload.key);
  vi.mocked(s3.send).mockRejectedValueOnce(
    Object.assign(Error("Already aborted"), { name: "NoSuchUpload" }) as never,
  );
  await expect(
    abortUploadMultipart({ object_key: upload.key, s3_id: "already-aborted" }),
  ).rejects.toThrow();
  expect(unlistedParts.has("already-aborted")).toBe(true);
});

it.each(["asset", "terminal", "text", "audio"])(
  "durable multipart receipts recover every observed ID after an interrupted %s cleanup",
  async (path) => {
    const upload =
      path === "text" || path === "audio"
        ? await trackSession({ status: "ready", trackType: path })
        : await session({
            status: path === "terminal" ? "deleted" : "deleting",
          });
    multiparts.set("lost-a", upload.key);
    multiparts.set("lost-b", upload.key);
    multiparts.set("neighbor", upload.key + "-other");
    const send = vi.mocked(s3.send).getMockImplementation()!;
    let interrupted = false;
    vi.mocked(s3.send).mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      if (command instanceof AbortMultipartUploadCommand && !interrupted) {
        interrupted = true;
        // Both IDs were visible on the page. Storage stops listing them while
        // an in-flight part and an ambiguous abort outcome remain unresolved.
        for (const id of ["lost-a", "lost-b"]) {
          multiparts.delete(id);
          unlistedParts.set(id, upload.key);
        }
        throw Error("Lost abort response");
      }
      return (send as (...args: unknown[]) => unknown)(command, ...args);
    }) as typeof s3.send);
    const cleanup = () =>
      path === "terminal"
        ? reconcileNativeUploadCleanup()
        : "trackId" in upload && typeof upload.trackId === "string"
          ? abortTrackMultipart(upload.trackId)
          : processCleanup({
              data: { assetId: upload.assetId, generation: 1 },
            } as never);
    if (path === "terminal")
      expect(await cleanup()).toEqual({ checked: 1, failed: 1 });
    else await expect(cleanup()).rejects.toThrow("Lost abort response");
    await pool.query(
      "UPDATE uploads SET next_cleanup_at='-infinity' WHERE id=$1",
      [upload.id],
    );
    await pool.query(
      "UPDATE upload_multipart_cleanup SET next_check_at='-infinity' WHERE upload_id=$1 AND last_checked_at IS NULL",
      [upload.id],
    );
    await cleanup();
    expect([...unlistedParts]).toEqual([]);
    expect([...multiparts.keys()]).toEqual(["neighbor"]);
  },
);

it("durable multipart receipts commit the whole page before the first remote abort", async () => {
  const upload = await session();
  multiparts.set("observed-a", upload.key);
  multiparts.set("observed-b", upload.key);
  const send = vi.mocked(s3.send).getMockImplementation()!;
  let observed: string[] | undefined;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof AbortMultipartUploadCommand && !observed) {
      // This connection cannot see uncommitted writes from the helper.
      const url = new URL(config.databaseUrl);
      url.pathname = "/" + fixture.name;
      const other = new pg.Client({ connectionString: url.href });
      await other.connect();
      try {
        observed = (
          await other.query(
            "SELECT s3_id FROM upload_multipart_cleanup WHERE upload_id=$1 ORDER BY s3_id",
            [upload.id],
          )
        ).rows.map((r) => r.s3_id);
      } finally {
        await other.end();
      }
    }
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  expect(observed).toEqual(["observed-a", "observed-b"]);
});

it("does not abort observed multipart IDs when their durable receipt cannot commit", async () => {
  const upload = await session();
  multiparts.set("must-retain-first", upload.key);
  await pool.query(`CREATE FUNCTION reject_multipart_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Owned fixture receipt failure'; END $$;
    CREATE TRIGGER reject_multipart_receipt BEFORE INSERT ON upload_multipart_cleanup FOR EACH ROW EXECUTE FUNCTION reject_multipart_receipt()`);
  try {
    await expect(
      processCleanup({
        data: { assetId: upload.assetId, generation: 1 },
      } as never),
    ).rejects.toThrow("receipt failure");
    expect(multiparts.has("must-retain-first")).toBe(true);
    expect(
      vi
        .mocked(s3.send)
        .mock.calls.some(([c]) => c instanceof AbortMultipartUploadCommand),
    ).toBe(false);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_multipart_receipt ON upload_multipart_cleanup; DROP FUNCTION reject_multipart_receipt()",
    );
  }
});

it("retains both public and private known IDs without exposing claim metadata", async () => {
  const upload = await session({ s3Id: "public-known" });
  await pool.query(
    "UPDATE uploads SET cleanup_s3_id='private-known' WHERE id=$1",
    [upload.id],
  );
  for (const id of ["public-known", "private-known"])
    unlistedParts.set(id, upload.key);
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  expect([...unlistedParts]).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT s3_id FROM upload_multipart_cleanup WHERE upload_id=$1 ORDER BY s3_id",
        [upload.id],
      )
    ).rows,
  ).toEqual([{ s3_id: "private-known" }, { s3_id: "public-known" }]);
  expect(
    describeUpload(
      (await pool.query("SELECT * FROM uploads WHERE id=$1", [upload.id]))
        .rows[0],
    ),
  ).not.toHaveProperty("cleanup_token");
});

it("commits terminal claims before storage without exhausting the connection pool", async () => {
  const uploads: Awaited<ReturnType<typeof session>>[] = [];
  for (let i = 0; i < 12; i++)
    uploads.push(await session({ status: "deleted" }));
  const send = vi.mocked(s3.send).getMockImplementation()!;
  const seen = new Set<string>();
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof ListMultipartUploadsCommand) {
      const owner = uploads.find((u) => u.key === command.input.Prefix)!;
      const db = await pool.connect();
      try {
        await db.query("BEGIN; SET LOCAL lock_timeout='250ms'");
        const row = (
          await db.query(
            "SELECT cleanup_token FROM uploads WHERE id=$1 FOR UPDATE",
            [owner.id],
          )
        ).rows[0];
        expect(row.cleanup_token).toEqual(expect.any(String));
        seen.add(owner.id);
        await db.query("COMMIT");
      } catch (e) {
        await db.query("ROLLBACK");
        throw e;
      } finally {
        db.release();
      }
    }
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  const results = await Promise.all(
    uploads.map(() => reconcileNativeUploadCleanup({ limit: 1 })),
  );
  expect(results).toEqual(
    Array.from({ length: 12 }, () => ({ checked: 1, failed: 0 })),
  );
  expect(seen.size).toBe(12);
}, 10000);

it("a superseded cleanup claim cannot delete objects or reschedule its new owner", async () => {
  const upload = await session({ status: "deleted" }),
    replacement = randomUUID();
  objects.add(upload.key);
  const send = vi.mocked(s3.send).getMockImplementation()!;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof ListMultipartUploadsCommand)
      await pool.query(
        "UPDATE uploads SET cleanup_token=$2,next_cleanup_at=clock_timestamp()+interval '20 minutes' WHERE id=$1",
        [upload.id, replacement],
      );
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  expect(await reconcileNativeUploadCleanup({ limit: 1 })).toEqual({
    checked: 1,
    failed: 1,
  });
  const row = (
    await pool.query(
      "SELECT cleanup_token,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
      [upload.id],
    )
  ).rows[0];
  expect(row.cleanup_token).toBe(replacement);
  expect(Number(row.seconds)).toBeGreaterThan(1190);
  expect(objects.has(upload.key)).toBe(true);
});

it("reclaims an expired interrupted cleanup claim but leaves a live claim alone", async () => {
  const upload = await session({ status: "deleted" });
  await pool.query(
    "UPDATE uploads SET cleanup_token=$2,next_cleanup_at=now()+interval '1 minute' WHERE id=$1",
    [upload.id, randomUUID()],
  );
  multiparts.set("after-crash", upload.key);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 0,
    failed: 0,
  });
  expect(multiparts.has("after-crash")).toBe(true);
  await pool.query(
    "UPDATE uploads SET next_cleanup_at=now()-interval '1 second' WHERE id=$1",
    [upload.id],
  );
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
  expect(multiparts.has("after-crash")).toBe(false);
  expect(
    (
      await pool.query("SELECT cleanup_token FROM uploads WHERE id=$1", [
        upload.id,
      ])
    ).rows[0].cleanup_token,
  ).toBeNull();
});

it("retains committed IDs when final cleanup scheduling rolls back after remote effects", async () => {
  const upload = await session({ status: "deleted" });
  multiparts.set("before-rollback", upload.key);
  await pool.query(`CREATE FUNCTION reject_cleanup_finish() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Owned fixture completion failure'; END $$;
    CREATE TRIGGER reject_cleanup_finish BEFORE UPDATE ON uploads FOR EACH ROW
    WHEN (OLD.cleanup_token IS NOT NULL AND NEW.cleanup_token IS NULL) EXECUTE FUNCTION reject_cleanup_finish()`);
  try {
    await expect(reconcileNativeUploadCleanup()).rejects.toThrow(
      "completion failure",
    );
    expect(multiparts.size).toBe(0);
    const row = (
      await pool.query(
        "SELECT cleanup_token,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0];
    expect(row.cleanup_token).toEqual(expect.any(String));
    expect(Number(row.seconds)).toBeGreaterThan(40);
    expect(
      (
        await pool.query(
          "SELECT s3_id,last_checked_at FROM upload_multipart_cleanup WHERE upload_id=$1",
          [upload.id],
        )
      ).rows,
    ).toEqual([
      { s3_id: "before-rollback", last_checked_at: expect.any(Date) },
    ]);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_cleanup_finish ON uploads; DROP FUNCTION reject_cleanup_finish()",
    );
  }
  await pool.query(
    "UPDATE uploads SET next_cleanup_at='-infinity' WHERE id=$1",
    [upload.id],
  );
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
});

it("makes bounded progress through more retained multipart IDs than one request budget", async () => {
  const upload = await session();
  const ids = Array.from(
    { length: 103 },
    (_, i) => "retained-" + String(i).padStart(3, "0"),
  );
  await pool.query(
    "INSERT INTO upload_multipart_cleanup(upload_id,s3_id) SELECT $1,unnest($2::text[])",
    [upload.id, ids],
  );
  for (const id of ids) unlistedParts.set(id, upload.key);
  const cleanup = () =>
    processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never);
  await expect(cleanup()).rejects.toThrow("budget");
  expect(unlistedParts.size).toBe(53);
  await expect(cleanup()).rejects.toThrow("budget");
  expect(unlistedParts.size).toBe(3);
  await cleanup();
  expect(unlistedParts.size).toBe(0);
  expect(
    Number(
      (
        await pool.query(
          "SELECT count(*) FROM upload_multipart_cleanup WHERE upload_id=$1",
          [upload.id],
        )
      ).rows[0].count,
    ),
  ).toBe(103);
});

it("a failing retained ID does not starve another receipt or a later discovery page", async () => {
  const upload = await session();
  await pool.query(
    "INSERT INTO upload_multipart_cleanup(upload_id,s3_id) VALUES($1,'a-stuck'),($1,'b-recoverable')",
    [upload.id],
  );
  unlistedParts.set("a-stuck", upload.key);
  unlistedParts.set("b-recoverable", upload.key);
  multiparts.set("c-later-page", upload.key);
  const send = vi.mocked(s3.send).getMockImplementation()!;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (
      command instanceof AbortMultipartUploadCommand &&
      command.input.UploadId === "a-stuck"
    )
      return {};
    if (
      command instanceof ListMultipartUploadsCommand &&
      !command.input.KeyMarker
    )
      return {
        Uploads: [{ Key: upload.key, UploadId: "a-stuck" }],
        IsTruncated: true,
        NextKeyMarker: upload.key,
        NextUploadIdMarker: "a-stuck",
      };
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  await expect(
    processCleanup({
      data: { assetId: upload.assetId, generation: 1 },
    } as never),
  ).rejects.toThrow();
  expect([...unlistedParts.keys()]).toEqual(["a-stuck"]);
  expect(multiparts.size).toBe(0);
  const rows = (
    await pool.query(
      "SELECT s3_id,last_checked_at,extract(epoch FROM next_check_at-clock_timestamp()) AS seconds FROM upload_multipart_cleanup WHERE upload_id=$1 ORDER BY s3_id",
      [upload.id],
    )
  ).rows;
  expect(rows.map((r) => r.s3_id)).toEqual([
    "a-stuck",
    "b-recoverable",
    "c-later-page",
  ]);
  expect(rows[0].last_checked_at).toBeNull();
  expect(Number(rows[0].seconds)).toBeGreaterThan(50);
  expect(rows[1].last_checked_at).toEqual(expect.any(Date));
  expect(rows[2].last_checked_at).toEqual(expect.any(Date));
});

it("rechecks a recently verified ID if storage lists it again", async () => {
  const upload = await session();
  multiparts.set("reappeared", upload.key);
  await processCleanup({
    data: { assetId: upload.assetId, generation: 1 },
  } as never);
  const original = (
    await pool.query(
      "SELECT first_seen_at FROM upload_multipart_cleanup WHERE upload_id=$1",
      [upload.id],
    )
  ).rows[0];
  multiparts.set("reappeared", upload.key);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
  expect(multiparts.size).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT first_seen_at FROM upload_multipart_cleanup WHERE upload_id=$1",
        [upload.id],
      )
    ).rows,
  ).toEqual([original]);
});

it("rejects a mismatched stored upload key before touching storage", async () => {
  const upload = await session();
  await expect(
    abortStoredUploadMultipart({
      id: upload.id,
      object_key: upload.key + "-other",
      s3_id: null,
    }),
  ).rejects.toThrow("scope");
  expect(vi.mocked(s3.send)).not.toHaveBeenCalled();
});

it("adds the ledger conservatively and preserves claims and receipts on migration rerun", async () => {
  const upload = await session({ status: "deleted", s3Id: "historical-known" });
  await pool.query(
    "DROP TABLE upload_multipart_cleanup; ALTER TABLE uploads DROP COLUMN cleanup_token",
  );
  const schema = await readFile("packages/core/schema.sql", "utf8");
  await pool.query(schema);
  expect(
    (
      await pool.query("SELECT s3_id,cleanup_token FROM uploads WHERE id=$1", [
        upload.id,
      ])
    ).rows,
  ).toEqual([{ s3_id: "historical-known", cleanup_token: null }]);
  const token = randomUUID();
  await pool.query(
    "UPDATE uploads SET cleanup_token=$2,next_cleanup_at=now()+interval '1 minute' WHERE id=$1",
    [upload.id, token],
  );
  await pool.query(
    "INSERT INTO upload_multipart_cleanup(upload_id,s3_id) VALUES($1,'retained-before-rerun')",
    [upload.id],
  );
  const before = (
    await pool.query(
      "SELECT * FROM upload_multipart_cleanup WHERE upload_id=$1",
      [upload.id],
    )
  ).rows;
  await pool.query(schema);
  expect(
    (
      await pool.query("SELECT cleanup_token FROM uploads WHERE id=$1", [
        upload.id,
      ])
    ).rows[0].cleanup_token,
  ).toBe(token);
  expect(
    (
      await pool.query(
        "SELECT * FROM upload_multipart_cleanup WHERE upload_id=$1",
        [upload.id],
      )
    ).rows,
  ).toEqual(before);
});

it.each(["uploading", "processing", "ready", "deleting", "errored"])(
  "does not sweep a %s asset",
  async (status) => {
    const upload = await session({ status });
    multiparts.set("protected", upload.key);
    objects.add(upload.key);
    expect(await reconcileNativeUploadCleanup()).toEqual({
      checked: 0,
      failed: 0,
    });
    expect(vi.mocked(s3.send)).not.toHaveBeenCalled();
    expect(multiparts.has("protected")).toBe(true);
    expect(objects.has(upload.key)).toBe(true);
  },
);

it("does not substitute a prefix match for the exact key", async () => {
  const upload = await session({ status: "deleted" });
  multiparts.set("own", upload.key);
  multiparts.set("neighbor", upload.key + "-neighbor");
  objects.add(upload.key);
  objects.add(upload.key + "-neighbor");
  await reconcileNativeUploadCleanup();
  expect([...multiparts.keys()]).toEqual(["neighbor"]);
  expect([...objects]).toEqual([upload.key + "-neighbor"]);
});

it("retries storage failures after one minute and successful sweeps after ten without retiring the row", async () => {
  const upload = await session({ status: "deleted" });
  vi.mocked(s3.send).mockRejectedValueOnce(Error("Unavailable") as never);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 1,
  });
  let seconds = Number(
    (
      await pool.query(
        "SELECT extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0].seconds,
  );
  expect(seconds).toBeGreaterThan(50);
  expect(seconds).toBeLessThanOrEqual(60);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 0,
    failed: 0,
  });
  await pool.query("UPDATE uploads SET next_cleanup_at=now() WHERE id=$1", [
    upload.id,
  ]);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
  seconds = Number(
    (
      await pool.query(
        "SELECT extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0].seconds,
  );
  expect(seconds).toBeGreaterThan(590);
  expect(seconds).toBeLessThanOrEqual(600);
});

it("retains cleanup identity and schedules retry when exact object deletion fails after abort discovery", async () => {
  const upload = await session({ status: "deleted" });
  await pool.query("UPDATE uploads SET cleanup_s3_id='retained' WHERE id=$1", [
    upload.id,
  ]);
  objects.add(upload.key);
  const send = vi.mocked(s3.send).getMockImplementation()!;
  vi.mocked(s3.send).mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof DeleteObjectCommand)
      throw Error("Owned deletion failure");
    return (send as (...args: unknown[]) => unknown)(command, ...args);
  }) as typeof s3.send);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 1,
  });
  const row = (
    await pool.query(
      "SELECT cleanup_s3_id,extract(epoch FROM next_cleanup_at-clock_timestamp()) AS seconds FROM uploads WHERE id=$1",
      [upload.id],
    )
  ).rows[0];
  expect(row.cleanup_s3_id).toBe("retained");
  expect(Number(row.seconds)).toBeGreaterThan(50);
  expect(Number(row.seconds)).toBeLessThanOrEqual(60);
  expect(objects.has(upload.key)).toBe(true);
});

it("skips locked owners and enforces a row budget across concurrent passes", async () => {
  const locked = await session({ status: "deleted" });
  for (let i = 0; i < 4; i++) await session({ status: "deleted" });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [
      locked.assetId,
    ]);
    const results = await Promise.all([
      reconcileNativeUploadCleanup({ limit: 2 }),
      reconcileNativeUploadCleanup({ limit: 2 }),
    ]);
    expect(results.map((r) => r.checked)).toEqual([2, 2]);
    expect(
      Number(
        (
          await pool.query(
            "SELECT count(*) FROM uploads WHERE next_cleanup_at>now()",
          )
        ).rows[0].count,
      ),
    ).toBe(4);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
});

it("skips a locked upload row without blocking later work", async () => {
  const locked = await session({ status: "deleted" });
  await session({ status: "deleted" });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM uploads WHERE id=$1 FOR UPDATE", [
      locked.id,
    ]);
    expect(await reconcileNativeUploadCleanup({ limit: 1 })).toEqual({
      checked: 1,
      failed: 0,
    });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

it("migration initializes historical cleanup conservatively and preserves actual receipts on rerun", async () => {
  const upload = await session({ status: "deleted" });
  await pool.query(
    "ALTER TABLE uploads DROP COLUMN next_cleanup_at, DROP COLUMN cleanup_s3_id",
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(
    (
      await pool.query(
        "SELECT next_cleanup_at::text,cleanup_s3_id FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0],
  ).toEqual({ next_cleanup_at: "-infinity", cleanup_s3_id: null });
  await pool.query(
    "UPDATE uploads SET next_cleanup_at=now()+interval '1 hour',cleanup_s3_id='retained' WHERE id=$1",
    [upload.id],
  );
  const before = (
    await pool.query(
      "SELECT next_cleanup_at,cleanup_s3_id FROM uploads WHERE id=$1",
      [upload.id],
    )
  ).rows[0];
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(
    (
      await pool.query(
        "SELECT next_cleanup_at,cleanup_s3_id FROM uploads WHERE id=$1",
        [upload.id],
      )
    ).rows[0],
  ).toEqual(before);
});

it("keeps a due cleanup receipt when its scheduling transaction rolls back", async () => {
  const upload = await session({ status: "deleted" });
  await pool.query(`CREATE FUNCTION reject_native_cleanup_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Owned fixture scheduling failure'; END $$;
    CREATE TRIGGER reject_native_cleanup_fixture BEFORE UPDATE OF next_cleanup_at ON uploads FOR EACH ROW EXECUTE FUNCTION reject_native_cleanup_fixture()`);
  try {
    await expect(reconcileNativeUploadCleanup()).rejects.toThrow(
      "scheduling failure",
    );
    expect(
      (
        await pool.query(
          "SELECT next_cleanup_at::text FROM uploads WHERE id=$1",
          [upload.id],
        )
      ).rows[0].next_cleanup_at,
    ).toBe("-infinity");
  } finally {
    await pool.query(
      "DROP TRIGGER reject_native_cleanup_fixture ON uploads; DROP FUNCTION reject_native_cleanup_fixture()",
    );
  }
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 1,
    failed: 0,
  });
});

it("cancels an actual SDK multipart-list HTTP request at the total deadline and recovers", async () => {
  let healthy = false;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (!healthy) return;
    res.writeHead(200, { "Content-Type": "application/xml" });
    res.end(
      '<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const client = new S3Client({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  });
  vi.mocked(s3.send).mockImplementation(((
    command: unknown,
    options: { abortSignal: AbortSignal },
  ) => client.send(command as never, options)) as typeof s3.send);
  try {
    const upload = { object_key: "fixture/source", s3_id: null };
    const started = Date.now();
    await expect(
      abortUploadMultipart(upload, AbortSignal.timeout(250)),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(
      new URL(requests[0], "http://fixture.invalid").searchParams.has(
        "uploads",
      ),
    ).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
    healthy = true;
    await expect(abortUploadMultipart(upload)).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
  } finally {
    client.destroy();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

it.each(["empty", "absent", "remaining", "wrong-404", "timeout"])(
  "verifies aborted parts over the actual SDK HTTP transport: %s",
  async (mode) => {
    const requests: { method: string; url: URL }[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url!, "http://fixture.invalid");
      requests.push({ method: req.method!, url });
      if (req.method === "DELETE") {
        res.writeHead(204).end();
      } else if (url.searchParams.has("uploadId")) {
        if (mode === "timeout") return;
        res.setHeader("Content-Type", "application/xml");
        if (mode === "absent" || mode === "wrong-404") {
          res
            .writeHead(404)
            .end(
              `<Error><Code>${mode === "absent" ? "NoSuchUpload" : "NoSuchKey"}</Code><Message>Fixture</Message></Error>`,
            );
        } else {
          res.end(
            `<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${mode === "remaining" ? "<Part><PartNumber>1</PartNumber><Size>1</Size></Part>" : ""}</ListPartsResult>`,
          );
        }
      } else {
        res.setHeader("Content-Type", "application/xml");
        res.end(
          '<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>',
        );
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const client = new S3Client({
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    });
    vi.mocked(s3.send).mockImplementation(((
      command: unknown,
      options: { abortSignal: AbortSignal },
    ) => client.send(command as never, options)) as typeof s3.send);
    try {
      const started = Date.now();
      const result = abortUploadMultipart(
        { object_key: "owned/source", s3_id: "id+with/slash" },
        AbortSignal.timeout(500),
      );
      if (mode === "empty" || mode === "absent")
        await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2000);
      expect(requests[0].method).toBe("DELETE");
      expect(requests[1].method).toBe("GET");
      expect(requests[1].url.pathname).toBe(`/${config.bucket}/owned/source`);
      expect(requests[1].url.searchParams.get("uploadId")).toBe(
        "id+with/slash",
      );
      expect(requests[1].url.searchParams.get("max-parts")).toBe("1");
      expect(requests).toHaveLength(
        mode === "empty" || mode === "absent" ? 3 : 2,
      );
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  },
);

it("keeps unfinished active-parent tracks on their existing track cleanup path", async () => {
  const upload = await session({ status: "ready" });
  const trackId = randomUUID();
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,language_code,name,status) VALUES($1,$2,'en','Fixture','deleting')",
    [trackId, upload.assetId],
  );
  await pool.query("UPDATE uploads SET track_id=$2 WHERE id=$1", [
    upload.id,
    trackId,
  ]);
  multiparts.set("track-ambiguous", upload.key);
  expect(await reconcileNativeUploadCleanup()).toEqual({
    checked: 0,
    failed: 0,
  });
  await abortTrackMultipart(trackId);
  expect(multiparts.size).toBe(0);
});

it("tolerates NoSuchUpload and still discovers other exact-key multipart IDs", async () => {
  const upload = await session();
  multiparts.set("ambiguous", upload.key);
  vi.mocked(s3.send).mockRejectedValueOnce(
    Object.assign(Error(), { name: "NoSuchUpload" }) as never,
  );
  await abortUploadMultipart({ object_key: upload.key, s3_id: "already-gone" });
  expect(multiparts.size).toBe(0);
});

it("follows a truncated page with no exact match, then restarts after deletion", async () => {
  const upload = await session();
  multiparts.set("ambiguous", upload.key);
  vi.mocked(s3.send).mockResolvedValueOnce({
    IsTruncated: true,
    Uploads: [{ Key: upload.key + "-other", UploadId: "neighbor" }],
    NextKeyMarker: "cursor",
    NextUploadIdMarker: "cursor-id",
  } as never);
  await abortUploadMultipart({ object_key: upload.key, s3_id: null });
  expect(multiparts.size).toBe(0);
  const lists = vi
    .mocked(s3.send)
    .mock.calls.map(([command]) => command)
    .filter((c) => c instanceof ListMultipartUploadsCommand);
  expect(lists[1].input.KeyMarker).toBe("cursor");
  expect(lists[1].input.UploadIdMarker).toBe("cursor-id");
  expect(lists[2].input.KeyMarker).toBeUndefined();
});

it("fails closed for a truncated page without a usable continuation", async () => {
  const upload = await session();
  vi.mocked(s3.send).mockResolvedValueOnce({
    IsTruncated: true,
    Uploads: [],
  } as never);
  await expect(
    abortUploadMultipart({ object_key: upload.key, s3_id: null }),
  ).rejects.toThrow("continuation");
});

it("bounds a non-progressing storage listing to one hundred requests", async () => {
  const upload = await session();
  vi.mocked(s3.send).mockResolvedValue({
    IsTruncated: false,
    Uploads: [{ Key: upload.key, UploadId: "stuck" }],
  } as never);
  await expect(
    abortUploadMultipart({ object_key: upload.key, s3_id: null }),
  ).rejects.toThrow("budget");
  expect(vi.mocked(s3.send).mock.calls.length).toBe(100);
});

it("passes a total abort deadline through the S3 transport and allows a later retry", async () => {
  const upload = await session();
  vi.mocked(s3.send).mockImplementationOnce(
    ((_command: unknown, options: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options.abortSignal.addEventListener(
          "abort",
          () => reject(Error("cancelled")),
          { once: true },
        );
      })) as typeof s3.send,
  );
  const started = Date.now();
  await expect(
    abortUploadMultipart(
      { object_key: upload.key, s3_id: null },
      AbortSignal.timeout(30),
    ),
  ).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(1000);
  await expect(
    abortUploadMultipart({ object_key: upload.key, s3_id: null }),
  ).resolves.toBeUndefined();
});
