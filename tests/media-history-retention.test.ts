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
const fixtureDb = vi.hoisted(() => ({
  name: "mediahistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
}));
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
import {
  config,
  requireConfig,
} from "../packages/core/infrastructure/config.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
import { processLegacyMP4Cleanup } from "../apps/worker/src/jobs/legacy-mp4.js";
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
  await admin.query(`CREATE DATABASE "${fixtureDb.name}"`);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Media history fixture')",
    [tenant],
  );
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixtureDb.name}" WITH (FORCE)`);
  await admin.end();
});
const policies = [
  {
    table: "job_outbox",
    owner: "asset_id",
    render: "encode",
    cleanup: "cleanup",
    active: "processing",
    terminal: "ready",
  },
  {
    table: "rendition_outbox",
    owner: "rendition_id",
    render: "static-render",
    cleanup: "static-cleanup",
    active: "preparing",
    terminal: "ready",
  },
  {
    table: "track_outbox",
    owner: "track_id",
    render: "track-ingest",
    cleanup: "track-cleanup",
    active: "preparing",
    terminal: "ready",
  },
  {
    table: "master_outbox",
    owner: "export_id",
    render: "master-render",
    cleanup: "master-cleanup",
    active: "preparing",
    terminal: "ready",
  },
  {
    table: "legacy_mp4_outbox",
    owner: "asset_id",
    render: "legacy-mp4-render",
    cleanup: "legacy-mp4-cleanup",
    active: "preparing",
    terminal: "ready",
  },
] as const;
type Policy = (typeof policies)[number];
async function asset(status = "ready", generation = 1) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,generation,mux_managed) VALUES($1,$2,$3,'History fixture','fixture.mp4',$4,$5,1,$6,true)",
    [id, tenant, randomUUID(), status, `unwritten/${id}`, generation],
  );
  return id;
}
async function receipt(
  policy: Policy,
  {
    status = policy.terminal as string,
    kind = policy.render as string,
    generation = 1,
    sent = old as Date | null,
    completed = null as Date | null,
  } = {},
) {
  const parent = await asset(
      policy.table === "job_outbox" ? status : "ready",
      2,
    ),
    id = randomUUID();
  let owner = id;
  if (policy.table === "job_outbox") owner = parent;
  else if (policy.table === "rendition_outbox")
    await pool.query(
      "INSERT INTO static_renditions(id,asset_id,resolution,name,status,generation) VALUES($1,$2,'highest','fixture',$3,2)",
      [id, parent, status],
    );
  else if (policy.table === "track_outbox")
    await pool.query(
      "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,generation) VALUES($1,$2,'subtitles','en','fixture',$3,2)",
      [id, parent, status],
    );
  else if (policy.table === "master_outbox")
    await pool.query(
      "INSERT INTO master_exports(id,asset_id,asset_generation,status,generation) VALUES($1,$2,2,$3,2)",
      [id, parent, status],
    );
  else {
    owner = parent;
    await pool.query(
      "INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation,generation) VALUES($1,'standard',$2,2,2)",
      [parent, status],
    );
  }
  const row = (
    await pool.query(
      `INSERT INTO ${policy.table}(${policy.owner},kind,generation,sent_at) VALUES($1,$2,$3,$4) RETURNING id`,
      [owner, kind, generation, sent],
    )
  ).rows[0];
  if (completed)
    await pool.query(
      "UPDATE legacy_mp4_outbox SET completed_at=$2 WHERE id=$1",
      [row.id, completed],
    );
  return { id: row.id, parent, owner };
}
async function sweep(
  options: { limit?: number; retentionDays?: number; now?: number } = {},
) {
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
async function exists(table: string, id: string) {
  return Boolean(
    (await pool.query(`SELECT 1 FROM ${table} WHERE id=$1`, [id])).rowCount,
  );
}

it.each(policies)(
  "expires terminal and obsolete $table receipts while preserving pending/current recovery",
  async (p) => {
    const terminal = await receipt(p, { generation: 2 });
    const obsolete = await receipt(p, { status: p.active, generation: 1 });
    const active = await receipt(p, { status: p.active, generation: 2 });
    const pending = await receipt(p, { sent: null, generation: 2 });
    const recent = await receipt(p, { sent: fresh, generation: 2 });
    const future = await receipt(p, { generation: 3 });
    const unknownCleanup = await receipt(p, { kind: p.cleanup, generation: 1 });
    const result = await sweep();
    expect(result[p.table]).toBe(2);
    for (const row of [terminal, obsolete])
      expect(await exists(p.table, row.id)).toBe(false);
    for (const row of [active, pending, recent, future, unknownCleanup])
      expect(await exists(p.table, row.id)).toBe(true);
  },
);

it("retains the exact old primary and derivative receipts needed by real recovery", async () => {
  const receipts = [];
  for (const p of policies)
    receipts.push(await receipt(p, { status: p.active, generation: 2 }));
  await sweep();
  await reconcileUploads();
  for (const [i, p] of policies.entries()) {
    const rows = await pool.query(
      `SELECT sent_at FROM ${p.table} WHERE id=$1`,
      [receipts[i].id],
    );
    expect(rows.rows).toEqual([{ sent_at: null }]);
  }
});

it("expires confirmed cleanup receipts, including legacy cleanup with an old acknowledgement", async () => {
  for (const p of policies) {
    const row = await receipt(p, {
      kind: p.cleanup,
      generation: 1,
      completed: p.table === "legacy_mp4_outbox" ? old : null,
    });
    if (p.table === "job_outbox")
      await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
        row.parent,
      ]);
    else if (p.table === "rendition_outbox")
      await pool.query(
        "UPDATE static_renditions SET status='deleted' WHERE id=$1",
        [row.owner],
      );
    else if (p.table === "track_outbox")
      await pool.query("UPDATE text_tracks SET status='deleted' WHERE id=$1", [
        row.owner,
      ]);
    else if (p.table === "master_outbox")
      await pool.query(
        "UPDATE master_exports SET status='deleted' WHERE id=$1",
        [row.owner],
      );
    await sweep();
    expect(await exists(p.table, row.id)).toBe(false);
  }
});

it("bounds every history category independently and leaves work for the next pass", async () => {
  const parent = await asset();
  const upload = randomUUID();
  await pool.query(
    `INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,status,token_hash,cors_origin,settings,timeout,expires_at,cleaned_at)
     VALUES($1,$2,$3,'cancelled','fixture','*','{}',3600,$4,$4)`,
    [upload, tenant, randomUUID(), old],
  );
  await pool.query(
    "INSERT INTO audio_presentations(asset_id,asset_generation,status) SELECT id,generation,'ready' FROM assets WHERE id=$1",
    [parent],
  );
  const image = randomUUID();
  await pool.query(
    `INSERT INTO image_cache(id,asset_id,generation,cache_key,options,status)
     SELECT $1,id,generation,'fixture','{"kind":"thumbnail","format":"png","duration":10}','ready' FROM assets WHERE id=$2`,
    [image, parent],
  );
  for (let i = 0; i < 3; i++) {
    await pool.query(
      `INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,writer_finished_at,writer_finished_order,cleaned_at)
       VALUES(gen_random_uuid(),$1,$2,$3,1,$4,nextval('storage_write_order'),$4)`,
      [parent, tenant, `assets/${parent}/retired/${i}`, old],
    );
    const exportFile = randomUUID();
    await pool.query(
      `INSERT INTO data_view_export_files(id,tenant_id,export_date,generation,schema_id,status,object_key,
       writer_finished_at,cleaned_at,retire_at,purge_after)
       VALUES($1,$2,(now() AT TIME ZONE 'UTC')::date-1,1,'orilla.data.views.v1','obsolete',$3,$4,$4,$4,$4)`,
      [exportFile, tenant, `retired/${exportFile}`, old],
    );
    await pool.query(
      "INSERT INTO upload_chunks(upload_id,start_byte,size_bytes,digest,object_key) VALUES($1,$2,1,'fixture','fixture')",
      [upload, i],
    );
    await pool.query(
      "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',$2)",
      [parent, old],
    );
    for (const p of policies) {
      const row = await receipt(p, { generation: 2 });
      if (p.table === "legacy_mp4_outbox")
        await pool.query(
          "INSERT INTO legacy_mp4_attempts(token,asset_id,generation,output_prefix,writer_finished_at,cleaned_at) VALUES($1,$2,1,$3,$4,$4)",
          [randomUUID(), row.parent, `retired/${randomUUID()}`, old],
        );
      if (p.table === "track_outbox")
        await pool.query(
          "INSERT INTO track_attempts(token,track_id,generation,output_prefix,writer_finished_at,cleaned_at) VALUES($1,$2,1,$3,$4,$4)",
          [randomUUID(), row.owner, `retired/${randomUUID()}`, old],
        );
      if (p.table === "rendition_outbox")
        await pool.query(
          "INSERT INTO static_attempts(token,rendition_id,generation,output_prefix,writer_finished_at,cleaned_at) VALUES($1,$2,1,$3,$4,$4)",
          [randomUUID(), row.owner, `retired/${randomUUID()}`, old],
        );
      if (p.table === "master_outbox")
        await pool.query(
          "INSERT INTO master_attempts(token,export_id,generation,output_prefix,writer_finished_at,cleaned_at) VALUES($1,$2,1,$3,$4,$4)",
          [randomUUID(), row.owner, `retired/${randomUUID()}`, old],
        );
    }
    await pool.query(
      "INSERT INTO audio_presentation_attempts(token,asset_id,asset_generation,output_prefix,writer_finished_at,cleaned_at) SELECT $1,id,generation,$2,$3,$3 FROM assets WHERE id=$4",
      [randomUUID(), `retired/${randomUUID()}`, old, parent],
    );
    await pool.query(
      "INSERT INTO image_attempts(token,image_id,generation,output_prefix,writer_finished_at,cleaned_at) SELECT $1,$2,generation,$3,$4,$4 FROM assets WHERE id=$5",
      [randomUUID(), image, `retired/${randomUUID()}`, old, parent],
    );
  }
  const first = await sweep({ limit: 2 });
  expect(Object.values(first)).toEqual([
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  ]);
  const second = await sweep({ limit: 2 });
  expect(Object.values(second)).toEqual([
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  ]);
});

it("preserves active current events, fresh events and independent webhook history", async () => {
  const terminal = await asset(),
    active = await asset("processing", 2);
  for (const [owner, generation, age] of [
    [terminal, 1, old],
    [active, 1, old],
    [active, 2, old],
    [terminal, 1, fresh],
  ] as const) {
    await pool.query(
      "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,$2,'ready',$3)",
      [owner, generation, age],
    );
  }
  const webhooks = (
    await pool.query("SELECT id,payload FROM webhook_events ORDER BY id")
  ).rows;
  expect(webhooks).toHaveLength(4);
  expect((await sweep()).asset_events).toBe(2);
  expect(
    (await pool.query("SELECT id,payload FROM webhook_events ORDER BY id"))
      .rows,
  ).toEqual(webhooks);
  expect(
    (await pool.query("SELECT count(*)::int n FROM asset_events")).rows[0].n,
  ).toBe(2);
});

it("skips locked parents and receipts without delaying unrelated cleanup", async () => {
  const p = policies[0],
    lockedParent = await receipt(p, { generation: 2 }),
    lockedReceipt = await receipt(p, { generation: 2 }),
    free = await receipt(p, { generation: 2 });
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT 1 FROM assets WHERE id=$1 FOR UPDATE", [
      lockedParent.parent,
    ]);
    await lock.query("SELECT 1 FROM job_outbox WHERE id=$1 FOR UPDATE", [
      lockedReceipt.id,
    ]);
    expect((await sweep()).job_outbox).toBe(1);
    expect(await exists(p.table, free.id)).toBe(false);
    expect(await exists(p.table, lockedReceipt.id)).toBe(true);
    expect(await exists(p.table, lockedParent.id)).toBe(true);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect((await sweep()).job_outbox).toBe(2);
});

it("rechecks a resend committed after candidate selection before deleting its receipt", async () => {
  const row = await receipt(policies[0], { generation: 2 });
  const db = await pool.connect();
  let raced = false;
  const wrapped = {
    query: async (sql: string, args?: unknown[]) => {
      const result = await db.query(sql, args);
      if (
        !raced &&
        sql.startsWith("SELECT o.id") &&
        sql.includes("job_outbox")
      ) {
        raced = true;
        await pool.query("UPDATE job_outbox SET sent_at=NULL WHERE id=$1", [
          row.id,
        ]);
      }
      return result;
    },
  } as Pick<pg.PoolClient, "query">;
  try {
    await db.query("BEGIN");
    expect((await pruneMediaHistory(wrapped, { now })).job_outbox).toBe(0);
    await db.query("COMMIT");
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
  expect(raced).toBe(true);
  expect(await exists("job_outbox", row.id)).toBe(true);
});

it("acknowledges actual legacy cleanup only after storage succeeds and retains recent acknowledgements", async () => {
  const p = policies[4],
    row = await receipt(p, { kind: p.cleanup, generation: 1 });
  const job = { data: { assetId: row.parent, generation: 1 } } as never;
  const send = vi
    .spyOn(s3, "send")
    .mockRejectedValue(Error("Storage unavailable"));
  await expect(processLegacyMP4Cleanup(job)).rejects.toThrow(
    "Storage unavailable",
  );
  expect(
    (
      await pool.query(
        "SELECT completed_at FROM legacy_mp4_outbox WHERE id=$1",
        [row.id],
      )
    ).rows[0].completed_at,
  ).toBeNull();
  send.mockImplementation(async (command: unknown) => {
    if (command instanceof ListObjectsV2Command)
      return { Contents: [], IsTruncated: false } as never;
    throw Error("Unexpected object write");
  });
  await processLegacyMP4Cleanup(job);
  const completed = (
    await pool.query("SELECT completed_at FROM legacy_mp4_outbox WHERE id=$1", [
      row.id,
    ])
  ).rows[0].completed_at;
  expect(completed).toBeInstanceOf(Date);
  await processLegacyMP4Cleanup(job);
  expect(
    (
      await pool.query(
        "SELECT completed_at FROM legacy_mp4_outbox WHERE id=$1",
        [row.id],
      )
    ).rows[0].completed_at,
  ).toEqual(completed);
  await sweep();
  expect(await exists(p.table, row.id)).toBe(true);
});

it("retains durable attempt tombstones, idempotency and active source bookkeeping", async () => {
  const row = await receipt(policies[1], { generation: 2 });
  const token = randomUUID();
  await pool.query(
    "INSERT INTO static_attempts(token,rendition_id,output_prefix,created_at) VALUES($1,$2,'unwritten/attempt',$3)",
    [token, row.owner, old],
  );
  await pool.query(
    "INSERT INTO asset_clip_requests(tenant_id,idempotency_key,request_hash,asset_id,created_at) VALUES($1,$2,'fixture',$3,$4)",
    [tenant, randomUUID(), row.parent, old],
  );
  await sweep();
  expect(
    (await pool.query("SELECT count(*)::int n FROM static_attempts")).rows[0].n,
  ).toBe(1);
  expect(
    (await pool.query("SELECT count(*)::int n FROM asset_clip_requests"))
      .rows[0].n,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT source_size,source_reserved_bytes FROM assets WHERE id=$1",
        [row.parent],
      )
    ).rows[0],
  ).toEqual({ source_size: "1", source_reserved_bytes: "1" });
});

it("uses confirmed aggregate deletion to retire legacy receipts without historical acknowledgements", async () => {
  const row = await receipt(policies[4], { kind: "legacy-mp4-cleanup" });
  await sweep();
  expect(await exists("legacy_mp4_outbox", row.id)).toBe(true);
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
    row.parent,
  ]);
  await sweep();
  expect(await exists("legacy_mp4_outbox", row.id)).toBe(false);
});

it("rolls back earlier categories if a later history deletion fails", async () => {
  const row = await receipt(policies[0], { generation: 2 });
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,2,'ready',$2)",
    [row.parent, old],
  );
  await pool.query(
    "CREATE FUNCTION fail_history_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'History deletion fixture'; END $$; CREATE TRIGGER fail_history_fixture BEFORE DELETE ON asset_events FOR EACH ROW EXECUTE FUNCTION fail_history_fixture()",
  );
  try {
    await expect(sweep()).rejects.toThrow("History deletion fixture");
    expect(await exists("job_outbox", row.id)).toBe(true);
    expect(
      (await pool.query("SELECT count(*)::int n FROM asset_events")).rows[0].n,
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER fail_history_fixture ON asset_events; DROP FUNCTION fail_history_fixture()",
    );
  }
});

it("preserves successful cleanup acknowledgements and history indexes on migration rerun", async () => {
  const row = await receipt(policies[4], {
    kind: "legacy-mp4-cleanup",
    completed: old,
  });
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(
    (
      await pool.query(
        "SELECT completed_at FROM legacy_mp4_outbox WHERE id=$1",
        [row.id],
      )
    ).rows[0].completed_at,
  ).toEqual(old);
  const indexes = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname=ANY($1::text[])",
    [
      [
        "asset_events_retention",
        ...policies.map((p) => p.table + "_retention"),
      ],
    ],
  );
  expect(indexes.rowCount).toBe(6);
});

it.each([-1, 0.5, 3651, NaN])(
  "rejects invalid configured media retention %s during bootstrap",
  async (value) => {
    const original = config.mediaHistoryRetentionDays;
    try {
      config.mediaHistoryRetentionDays = value;
      expect(() => requireConfig()).toThrow(
        "Invalid MEDIA_HISTORY_RETENTION_DAYS",
      );
    } finally {
      config.mediaHistoryRetentionDays = original;
    }
  },
);

it("disables retention without executing SQL", async () => {
  const query = vi.fn();
  const result = await pruneMediaHistory({ query } as never, {
    retentionDays: 0,
  });
  expect(Object.values(result).every((count) => count === 0)).toBe(true);
  expect(query).not.toHaveBeenCalled();
});
it.each([
  { limit: 0 },
  { limit: 1001 },
  { retentionDays: -1 },
  { retentionDays: 3651 },
  { retentionDays: 0.5 },
  { now: -1 },
  { now: Number.MAX_SAFE_INTEGER },
])("rejects invalid maintenance bounds %j before SQL", async (options) => {
  const query = vi.fn();
  await expect(pruneMediaHistory({ query } as never, options)).rejects.toThrow(
    "Invalid media history maintenance bounds",
  );
  expect(query).not.toHaveBeenCalled();
});
