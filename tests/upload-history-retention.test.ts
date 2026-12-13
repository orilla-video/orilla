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
import pg from "pg";
const fixture = vi.hoisted(() => ({
  name: "uploadhistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
}));
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg");
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + fixture.name;
  const pool = new pg.Pool({ connectionString: url.href });
  return {
    pool,
    transaction: async (fn: (db: pg.PoolClient) => Promise<unknown>) => {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const result = await fn(db);
        await db.query("COMMIT");
        return result;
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
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
import { reconcileDirectUploads } from "../apps/api/src/modules/compatibility/uploads.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";

const admin = new pg.Pool({ connectionString: config.databaseUrl });
const now = Date.now(),
  day = 86400000,
  old = new Date(now - 100 * day),
  fresh = new Date(now - day);
let tenant: string;
beforeEach(() => {
  vi.spyOn(s3Cleanup, "send").mockImplementation((...args) =>
    Reflect.apply(s3.send, s3, args),
  );
});
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Upload history fixture')",
    [tenant],
  );
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixture.name}" WITH (FORCE)`);
  await admin.end();
});
async function upload({
  status = "asset_created",
  expiry = old,
  cleaned = old as Date | null,
  chunks = 1,
} = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,status,token_hash,cors_origin,settings,timeout,expires_at,cleaned_at)
    VALUES($1,$2,$3,$4,'fixture','https://example.test','{}',3600,$5,$6)`,
    [id, tenant, randomUUID(), status, expiry, cleaned],
  );
  for (let i = 0; i < chunks; i++)
    await pool.query(
      "INSERT INTO upload_chunks(upload_id,start_byte,size_bytes,digest,object_key) VALUES($1,$2,1,'retained-digest','fixture/key')",
      [id, i],
    );
  return id;
}
async function prune(options: { retentionDays?: number; limit?: number } = {}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await pruneMediaHistory(db, { now, ...options });
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
async function count(id?: string) {
  return Number(
    (
      await pool.query(
        "SELECT count(*) FROM upload_chunks WHERE $1::uuid IS NULL OR upload_id=$1",
        [id ?? null],
      )
    ).rows[0].count,
  );
}
it("prunes old digests only after terminal upload expiry and confirmed cleanup, preserving the upload resource", async () => {
  const id = await upload({ chunks: 3 });
  const resource = (
    await pool.query("SELECT * FROM direct_uploads WHERE id=$1", [id])
  ).rows[0];
  await prune();
  expect(await count(id)).toBe(0);
  expect(
    (await pool.query("SELECT * FROM direct_uploads WHERE id=$1", [id]))
      .rows[0],
  ).toEqual({ ...resource, digests_pruned_at: expect.any(Date) });
});
it.each(["cancelled", "timed_out", "errored"])(
  "prunes acknowledged old %s upload digests",
  async (status) => {
    const id = await upload({ status });
    await prune();
    expect(await count(id)).toBe(0);
  },
);
it.each([
  { status: "waiting" },
  { cleaned: null },
  { cleaned: fresh },
  { expiry: fresh },
  { expiry: new Date(now + day) },
  { cleaned: new Date(now - 90 * day) },
  { expiry: new Date(now - 90 * day) },
])(
  "keeps digests that still protect ingress/replay or cleanup: %j",
  async (options) => {
    const id = await upload(options);
    await prune();
    expect(await count(id)).toBe(1);
  },
);
it("bounds deletions by child rows even when one upload has many chunks", async () => {
  const first = await upload({ chunks: 7 });
  await upload({ chunks: 3 });
  await prune({ limit: 3 });
  expect(await count()).toBe(7);
  await prune({ limit: 3 });
  expect(await count()).toBe(4);
  await prune({ limit: 3 });
  await prune({ limit: 3 });
  expect(await count(first)).toBe(0);
  expect(await count()).toBe(0);
});

it("acknowledges only fully pruned parents and advances past empty historical sessions within the parent budget", async () => {
  for (let i = 0; i < 4; i++) await upload({ chunks: 0 });
  await prune({ limit: 2 });
  expect(
    Number(
      (
        await pool.query(
          "SELECT count(*) FROM direct_uploads WHERE digests_pruned_at IS NOT NULL",
        )
      ).rows[0].count,
    ),
  ).toBe(2);
  await prune({ limit: 2 });
  expect(
    Number(
      (
        await pool.query(
          "SELECT count(*) FROM direct_uploads WHERE digests_pruned_at IS NOT NULL",
        )
      ).rows[0].count,
    ),
  ).toBe(4);
  const partial = await upload({ chunks: 3 });
  await prune({ limit: 2 });
  expect(
    (
      await pool.query(
        "SELECT digests_pruned_at FROM direct_uploads WHERE id=$1",
        [partial],
      )
    ).rows[0].digests_pruned_at,
  ).toBeNull();
  await prune({ limit: 2 });
  expect(
    (
      await pool.query(
        "SELECT digests_pruned_at FROM direct_uploads WHERE id=$1",
        [partial],
      )
    ).rows[0].digests_pruned_at,
  ).toBeInstanceOf(Date);
  await pool.query("UPDATE direct_uploads SET digests_pruned_at=$1", [old]);
  await prune();
  expect(
    (await pool.query("SELECT DISTINCT digests_pruned_at FROM direct_uploads"))
      .rows,
  ).toEqual([{ digests_pruned_at: old }]);
});
it("supports disabling and a custom retention window without deleting active replays", async () => {
  const id = await upload({ expiry: fresh, cleaned: fresh });
  await prune({ retentionDays: 0 });
  expect(await count(id)).toBe(1);
  await prune({ retentionDays: 1 });
  expect(await count(id)).toBe(1);
  await prune({ retentionDays: 1, limit: 1 });
  expect(await count(id)).toBe(1);
  const eligible = await upload({
    expiry: new Date(now - 2 * day),
    cleaned: new Date(now - 2 * day),
  });
  await prune();
  expect(await count(eligible)).toBe(1);
  await prune({ retentionDays: 1 });
  expect(await count(eligible)).toBe(0);
});
it("skips a busy ingress/cleanup parent and makes progress on another", async () => {
  const busy = await upload(),
    available = await upload();
  const locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM direct_uploads WHERE id=$1 FOR UPDATE", [
      busy,
    ]);
    await prune();
    expect(await count(busy)).toBe(1);
    expect(await count(available)).toBe(0);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  await prune();
  expect(await count(busy)).toBe(0);
});
it("skips locked digest rows without waiting for them", async () => {
  const id = await upload({ chunks: 2 });
  const locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(
      "SELECT * FROM upload_chunks WHERE upload_id=$1 AND start_byte=0 FOR UPDATE",
      [id],
    );
    await prune();
    expect(await count(id)).toBe(1);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  await prune();
  expect(await count(id)).toBe(0);
});
it("concurrent maintainers prune each digest at most once", async () => {
  await upload({ chunks: 8 });
  const results = await Promise.all([prune({ limit: 3 }), prune({ limit: 3 })]);
  const deleted = results.reduce((n, result) => n + result.upload_chunks, 0);
  expect(deleted).toBeGreaterThanOrEqual(3);
  expect(deleted).toBeLessThanOrEqual(6);
  expect(await count()).toBe(8 - deleted);
  await prune();
  expect(await count()).toBe(0);
});
it("retains hashes when actual ingress object cleanup fails, then starts retention at the successful acknowledgement", async () => {
  const id = await upload({ status: "cancelled", cleaned: null });
  const send = vi.spyOn(s3, "send").mockImplementation(async () => {
    throw Error("Controlled storage failure");
  });
  await expect(reconcileDirectUploads()).rejects.toThrow(
    "Controlled storage failure",
  );
  await prune();
  expect(await count(id)).toBe(1);
  send.mockImplementation(async (command) => {
    if (command instanceof ListObjectsV2Command)
      return { Contents: [], IsTruncated: false };
    throw Error("Unexpected storage request");
  });
  await reconcileDirectUploads();
  const ack = (
    await pool.query("SELECT cleaned_at FROM direct_uploads WHERE id=$1", [id])
  ).rows[0].cleaned_at;
  expect(ack).toBeInstanceOf(Date);
  await prune();
  expect(await count(id)).toBe(1);
  await pool.query("UPDATE direct_uploads SET cleaned_at=$2 WHERE id=$1", [
    id,
    old,
  ]);
  await prune();
  expect(await count(id)).toBe(0);
});

it("rolls back the whole media pass when digest deletion fails", async () => {
  const id = await upload();
  const asset = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'fixture','fixture.mp4','ready','fixture/source',1)",
    [asset, tenant, randomUUID()],
  );
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',$2)",
    [asset, old],
  );
  await pool.query(`CREATE FUNCTION reject_chunk_prune() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled digest failure'; END $$;
    CREATE TRIGGER reject_chunk_prune BEFORE DELETE ON upload_chunks FOR EACH ROW EXECUTE FUNCTION reject_chunk_prune()`);
  try {
    await expect(prune()).rejects.toThrow("Controlled digest failure");
    expect(await count(id)).toBe(1);
    expect(
      Number(
        (
          await pool.query(
            "SELECT count(*) FROM asset_events WHERE asset_id=$1",
            [asset],
          )
        ).rows[0].count,
      ),
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_chunk_prune ON upload_chunks; DROP FUNCTION reject_chunk_prune()",
    );
  }
});

it("rerunning additive migration preserves replay digests and upload state", async () => {
  const id = await upload({ expiry: new Date(now + day) });
  const before = (
    await pool.query("SELECT * FROM upload_chunks WHERE upload_id=$1", [id])
  ).rows;
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(
    (await pool.query("SELECT * FROM upload_chunks WHERE upload_id=$1", [id]))
      .rows,
  ).toEqual(before);
  expect(
    (
      await pool.query(
        "SELECT to_regclass('direct_uploads_history_retention') idx",
      )
    ).rows[0].idx,
  ).toBe("direct_uploads_history_retention");
  await prune();
  expect(await count(id)).toBe(1);
});
