import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
const fixtureDb = vi.hoisted(() => ({
  name: "cleanupqueue_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
}));
vi.mock("pg-boss", async (original) => {
  const actual = await original<typeof import("pg-boss")>();
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + fixtureDb.name;
  return {
    ...actual,
    PgBoss: class extends actual.PgBoss {
      constructor(options: import("pg-boss").ConstructorOptions) {
        super({
          ...options,
          connectionString: url.href,
          supervise: false,
          schedule: false,
          registerInstance: false,
        });
      }
    },
  };
});
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg");
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + fixtureDb.name;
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
import { pool } from "../packages/core/infrastructure/db.js";
import { boss, startQueue } from "../packages/core/infrastructure/queue.js";
import { config } from "../packages/core/infrastructure/config.js";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
import { dispatchOutbox } from "../apps/api/src/modules/uploads/outbox.js";
import { processCleanup } from "../apps/worker/src/jobs/cleanup.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let tenant: string;
beforeEach(() => {
  vi.spyOn(s3Cleanup, "send").mockImplementation((...args) =>
    Reflect.apply(s3.send, s3, args),
  );
});
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${fixtureDb.name}"`);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await startQueue();
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE tenants CASCADE; TRUNCATE pgboss.job CASCADE; UPDATE pgboss.queue SET maintain_on=NULL,monitor_claim_on=NULL",
  );
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Cleanup recovery fixture')",
    [tenant],
  );
  vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof ListObjectsV2Command)
      return { Contents: [], IsTruncated: false } as never;
    throw Error("Unexpected object operation in cleanup recovery fixture");
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await boss.stop();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixtureDb.name}" WITH (FORCE)`);
  await admin.end();
});
const policies = [
  { kind: "cleanup", table: "job_outbox", key: "asset_id", payload: "assetId" },
  {
    kind: "static-cleanup",
    table: "rendition_outbox",
    key: "rendition_id",
    payload: "renditionId",
  },
  {
    kind: "track-cleanup",
    table: "track_outbox",
    key: "track_id",
    payload: "trackId",
  },
  {
    kind: "master-cleanup",
    table: "master_outbox",
    key: "export_id",
    payload: "exportId",
  },
  {
    kind: "legacy-mp4-cleanup",
    table: "legacy_mp4_outbox",
    key: "asset_id",
    payload: "assetId",
  },
] as const;
type Policy = (typeof policies)[number];
async function receipt(p: Policy) {
  const parent = randomUUID(),
    child = randomUUID();
  let owner = child;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,generation,source_key,source_size,mux_managed) VALUES($1,$2,$3,'Fixture','fixture.mp4',$4,1,$5,1,true)",
    [
      parent,
      tenant,
      randomUUID(),
      p.kind === "cleanup" ? "deleting" : "ready",
      `unwritten/${parent}`,
    ],
  );
  if (p.kind === "cleanup") owner = parent;
  else if (p.kind === "static-cleanup")
    await pool.query(
      "INSERT INTO static_renditions(id,asset_id,resolution,name,status) VALUES($1,$2,'highest','fixture','deleting')",
      [child, parent],
    );
  else if (p.kind === "track-cleanup")
    await pool.query(
      "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status) VALUES($1,$2,'subtitles','en','fixture','deleting')",
      [child, parent],
    );
  else if (p.kind === "master-cleanup")
    await pool.query(
      "INSERT INTO master_exports(id,asset_id,asset_generation,status) VALUES($1,$2,1,'deleting')",
      [child, parent],
    );
  else {
    owner = parent;
    await pool.query(
      "INSERT INTO legacy_mp4_exports(asset_id,mode,status,generation,asset_generation) VALUES($1,'none','disabled',2,1)",
      [parent],
    );
  }
  const row = (
    await pool.query(
      `INSERT INTO ${p.table}(${p.key},kind,generation) VALUES($1,$2,1) RETURNING id`,
      [owner, p.kind],
    )
  ).rows[0];
  return { id: row.id as string, parent, owner, p };
}
async function send(row: Awaited<ReturnType<typeof receipt>>) {
  await dispatchOutbox();
  const jobs = await boss.findJobs(row.p.kind, { key: `${row.owner}:1` });
  expect(jobs).toHaveLength(1);
  await pool.query(
    `UPDATE ${row.p.table} SET sent_at=now()-interval '15 days' WHERE id=$1`,
    [row.id],
  );
  return jobs[0];
}
async function recover(limit = 20) {
  const { reconcileCleanupJobs } = await import(
    "../apps/api/src/modules/uploads/cleanup-recovery.js"
  );
  return reconcileCleanupJobs({ limit });
}
async function metadata(row: Awaited<ReturnType<typeof receipt>>) {
  return (
    await pool.query(
      `SELECT sent_at,queue_job_id,cleanup_checked_at FROM ${row.p.table} WHERE id=$1`,
      [row.id],
    )
  ).rows[0];
}

it("uses native seven-day terminal and fourteen-day pending retention for the real application queues", async () => {
  const queues = await boss.getQueues([...videoWorkerQueues]);
  expect(queues).toHaveLength(13);
  for (const q of queues)
    expect(q).toMatchObject({
      deleteAfterSeconds: 7 * 86400,
      retentionSeconds: 14 * 86400,
    });
});

it("native maintenance expires old terminal/pending jobs while retaining active, recent and future work", async () => {
  const removed: string[] = [],
    retained: string[] = [];
  for (const state of ["completed", "failed", "cancelled"]) {
    const id = (await boss.send("encode", { fixture: true }))!;
    await pool.query(
      "UPDATE pgboss.job SET state=$2::pgboss.job_state,completed_on=now()-interval '8 days' WHERE name='encode' AND id=$1",
      [id, state],
    );
    removed.push(id);
  }
  for (const state of ["created", "retry"]) {
    const id = (await boss.send("encode", { fixture: true }))!;
    await pool.query(
      "UPDATE pgboss.job SET state=$2::pgboss.job_state,keep_until=now()-interval '1 day' WHERE name='encode' AND id=$1",
      [id, state],
    );
    removed.push(id);
  }
  const active = (await boss.send("encode", { fixture: true }))!;
  await pool.query(
    "UPDATE pgboss.job SET state='active',started_on=now(),keep_until=now()-interval '1 day' WHERE name='encode' AND id=$1",
    [active],
  );
  retained.push(active);
  retained.push(
    (await boss.send("encode", { fixture: true }, { startAfter: 86400 }))!,
  );
  const recent = (await boss.send("encode", { fixture: true }))!;
  await boss.complete("encode", recent);
  retained.push(recent);
  await boss.supervise("encode", { reindex: false });
  for (const id of removed)
    expect(await boss.getJobById("encode", id)).toBeNull();
  for (const id of retained)
    expect(await boss.getJobById("encode", id)).not.toBeNull();
});

it("recovers an asset deletion after actual broker expiry, dispatches it again and finishes cleanup", async () => {
  const row = await receipt(policies[0]),
    original = await send(row);
  await pool.query(
    "UPDATE pgboss.job SET keep_until=now()-interval '1 day' WHERE name='cleanup' AND id=$1",
    [original.id],
  );
  await boss.supervise("cleanup", { reindex: false });
  expect(await boss.getJobById("cleanup", original.id)).toBeNull();
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [row.parent]))
      .rows[0].status,
  ).toBe("deleting");
  expect(
    (await pool.query("SELECT sent_at FROM job_outbox WHERE id=$1", [row.id]))
      .rows[0].sent_at,
  ).not.toBeNull();
  expect((await recover()).cleanup).toBe(1);
  expect((await metadata(row)).sent_at).toBeNull();
  await dispatchOutbox();
  const next = await metadata(row);
  expect(next.queue_job_id).not.toBe(original.id);
  const [job] = await boss.fetch("cleanup", { includeMetadata: true });
  expect(job.id).toBe(next.queue_job_id);
  await processCleanup(job as never);
  await boss.complete("cleanup", job);
  expect(
    (
      await pool.query(
        "SELECT status,source_reserved_bytes FROM assets WHERE id=$1",
        [row.parent],
      )
    ).rows[0],
  ).toEqual({ status: "deleted", source_reserved_bytes: "0" });
});

it.each(policies)(
  "recovers missing $kind jobs using the existing dispatch and generation",
  async (p) => {
    const row = await receipt(p),
      job = await send(row);
    expect((await metadata(row)).queue_job_id).toBe(job.id);
    await boss.deleteJob(p.kind, job.id);
    expect((await recover())[p.kind]).toBe(1);
    await dispatchOutbox();
    const next = await metadata(row);
    expect(next.queue_job_id).not.toBe(job.id);
    expect((await boss.getJobById(p.kind, next.queue_job_id))?.data).toEqual({
      [p.payload]: row.owner,
      generation: 1,
    });
  },
);

it.each(["created", "retry", "active"])(
  "preserves a tracked %s job, including delayed retry backoff",
  async (state) => {
    const row = await receipt(policies[0]),
      job = await send(row);
    await pool.query(
      "UPDATE pgboss.job SET state=$2::pgboss.job_state,start_after=now()+interval '1 day',started_on=CASE WHEN $2='active' THEN now() END WHERE name='cleanup' AND id=$1",
      [job.id, state],
    );
    expect((await recover()).cleanup).toBe(0);
    const saved = await metadata(row);
    expect(saved.queue_job_id).toBe(job.id);
    expect(saved.sent_at).not.toBeNull();
    expect(saved.cleanup_checked_at).toBeInstanceOf(Date);
  },
);

it("revisits candidates fairly instead of repeatedly inspecting the first delayed job", async () => {
  const first = await receipt(policies[0]),
    second = await receipt(policies[0]);
  await send(first);
  const secondJobs = await boss.findJobs("cleanup", {
    key: `${second.owner}:1`,
  });
  await pool.query(
    "UPDATE job_outbox SET sent_at=now()-interval '15 days' WHERE id=$1",
    [second.id],
  );
  await boss.deleteJob("cleanup", secondJobs[0].id);
  expect((await recover(1)).cleanup).toBe(0);
  expect((await recover(1)).cleanup).toBe(1);
  expect((await metadata(second)).sent_at).toBeNull();
});

it("requeues unknown legacy receipts once without inventing an old broker ID", async () => {
  const row = await receipt(policies[0]);
  await pool.query(
    "UPDATE job_outbox SET sent_at=now()-interval '15 days' WHERE id=$1",
    [row.id],
  );
  expect((await recover()).cleanup).toBe(1);
  await dispatchOutbox();
  const tracked = await metadata(row);
  expect(tracked.queue_job_id).toMatch(/^[0-9a-f-]{36}$/);
  await pool.query(
    "UPDATE job_outbox SET sent_at=now()-interval '15 days' WHERE id=$1",
    [row.id],
  );
  expect((await recover()).cleanup).toBe(0);
});

it("skips recent sends, stale asset generations and already confirmed legacy cleanup", async () => {
  const recent = await receipt(policies[0]);
  await dispatchOutbox();
  const stale = await receipt(policies[0]);
  await send(stale);
  await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [
    stale.parent,
  ]);
  const legacy = await receipt(policies[4]);
  await send(legacy);
  await pool.query(
    "UPDATE legacy_mp4_outbox SET completed_at=now() WHERE id=$1",
    [legacy.id],
  );
  const result = await recover();
  expect(Object.values(result).every((n) => n === 0)).toBe(true);
  expect((await metadata(recent)).sent_at).not.toBeNull();
});

it.each(policies)(
  "commits $kind submission and receipt together or rolls both back",
  async (p) => {
    const row = await receipt(p);
    await pool.query(
      `CREATE FUNCTION fail_cleanup_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Outbox receipt unavailable'; END $$; CREATE TRIGGER fail_cleanup_receipt BEFORE UPDATE OF sent_at ON ${p.table} FOR EACH ROW EXECUTE FUNCTION fail_cleanup_receipt()`,
    );
    try {
      await expect(dispatchOutbox()).rejects.toThrow(
        "Outbox receipt unavailable",
      );
      expect(await boss.findJobs(p.kind, { key: `${row.owner}:1` })).toEqual(
        [],
      );
      expect(await metadata(row)).toMatchObject({
        sent_at: null,
        queue_job_id: null,
      });
    } finally {
      await pool.query(
        `DROP TRIGGER fail_cleanup_receipt ON ${p.table}; DROP FUNCTION fail_cleanup_receipt()`,
      );
    }
    await dispatchOutbox();
    expect((await metadata(row)).queue_job_id).toBe(
      (await boss.findJobs(p.kind, { key: `${row.owner}:1` }))[0].id,
    );
  },
);

it.each(["completed", "failed", "cancelled"])(
  "requeues a tracked terminal %s job while deletion intent remains",
  async (state) => {
    const row = await receipt(policies[0]),
      job = await send(row);
    await pool.query(
      "UPDATE pgboss.job SET state=$2::pgboss.job_state,completed_on=now() WHERE name='cleanup' AND id=$1",
      [job.id, state],
    );
    expect((await recover()).cleanup).toBe(1);
    await dispatchOutbox();
    expect((await metadata(row)).queue_job_id).not.toBe(job.id);
  },
);

it("resets one missing receipt once when two API instances recover concurrently", async () => {
  const row = await receipt(policies[0]),
    job = await send(row);
  await boss.deleteJob("cleanup", job.id);
  const [first, second] = await Promise.all([recover(), recover()]);
  expect(first.cleanup + second.cleanup).toBe(1);
  expect((await metadata(row)).sent_at).toBeNull();
});

it("skips locked parents and receipts then recovers them on a later pass", async () => {
  const rows = [];
  for (let i = 0; i < 3; i++) {
    const row = await receipt(policies[0]);
    rows.push(row);
  }
  await dispatchOutbox();
  for (const row of rows) {
    const tracked = await metadata(row);
    await boss.deleteJob("cleanup", tracked.queue_job_id);
    await pool.query(
      "UPDATE job_outbox SET sent_at=now()-interval '15 days' WHERE id=$1",
      [row.id],
    );
  }
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT 1 FROM assets WHERE id=$1 FOR UPDATE", [
      rows[0].parent,
    ]);
    await lock.query("SELECT 1 FROM job_outbox WHERE id=$1 FOR UPDATE", [
      rows[1].id,
    ]);
    expect((await recover()).cleanup).toBe(1);
    expect((await metadata(rows[2])).sent_at).toBeNull();
    expect((await metadata(rows[0])).sent_at).not.toBeNull();
    expect((await metadata(rows[1])).sent_at).not.toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect((await recover()).cleanup).toBe(2);
});

it("protects a current active legacy generation while restoring cleanup of an older one", async () => {
  const older = await receipt(policies[4]),
    current = await receipt(policies[4]);
  await pool.query("UPDATE legacy_mp4_outbox SET generation=2 WHERE id=$1", [
    current.id,
  ]);
  await pool.query(
    "UPDATE legacy_mp4_exports SET mode='standard',status='preparing' WHERE asset_id=ANY($1::uuid[])",
    [[older.parent, current.parent]],
  );
  await pool.query(
    "UPDATE legacy_mp4_outbox SET sent_at=now()-interval '15 days' WHERE id=ANY($1::bigint[])",
    [[older.id, current.id]],
  );
  expect((await recover())["legacy-mp4-cleanup"]).toBe(1);
  expect((await metadata(older)).sent_at).toBeNull();
  expect((await metadata(current)).sent_at).not.toBeNull();
});

it("does not let a mismatched tracked payload pin the intended cleanup", async () => {
  const row = await receipt(policies[0]),
    job = await send(row);
  await pool.query(
    "UPDATE pgboss.job SET data=jsonb_build_object('assetId',$2::text,'generation',2) WHERE name='cleanup' AND id=$1",
    [job.id, row.parent],
  );
  expect((await recover()).cleanup).toBe(1);
  expect((await metadata(row)).sent_at).toBeNull();
});

it("preserves tracked job IDs and inspection order on migration rerun", async () => {
  const row = await receipt(policies[0]);
  await send(row);
  await recover();
  const before = await metadata(row);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(await metadata(row)).toEqual(before);
});

it.each([0, 101, 1.5, NaN])(
  "rejects invalid recovery batch %s",
  async (limit) => {
    await expect(recover(limit)).rejects.toThrow(
      "Invalid cleanup recovery batch size",
    );
  },
);
