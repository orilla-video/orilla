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
import { readFile, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import pg from "pg";
import type { JobWithMetadata } from "pg-boss";
import {
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
const fixture = vi.hoisted(() => ({
  name: "derivedhistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
  lostPublication: false,
  failEncoding: false,
}));
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg"),
    { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + fixture.name;
  const pool = new pg.Pool({ connectionString: url.href });
  return {
    pool,
    transaction: async (fn: (db: pg.PoolClient) => Promise<unknown>) => {
      const db = await pool.connect();
      let committed = false;
      try {
        await db.query("BEGIN");
        const result = await fn(db);
        await db.query("COMMIT");
        committed = true;
        if (fixture.lostPublication && result === true) {
          fixture.lostPublication = false;
          throw Error("Lost publication acknowledgement");
        }
        return result;
      } catch (error) {
        if (!committed) await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
  };
});
import { config } from "../packages/core/infrastructure/config.js";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import {
  processRendition,
  processRenditionCleanup,
} from "../apps/worker/src/jobs/renditions.js";
import {
  processMaster,
  processMasterCleanup,
} from "../apps/worker/src/jobs/master.js";
import { processImage } from "../apps/worker/src/jobs/images.js";
import { processCleanup } from "../apps/worker/src/jobs/cleanup.js";
import { reconcileRenditions } from "../apps/api/src/modules/uploads/outbox.js";
import { reconcileMasters } from "../apps/api/src/modules/renditions/master-outbox.js";
import { reconcileImages } from "../apps/api/src/modules/playback/image-outbox.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
const now = Date.now(),
  day = 86400000,
  old = new Date(now - 100 * day);
let tenant: string;
const objects = new Map<string, Buffer>(),
  lateWrites = new Map<string, Buffer>();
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
    "INSERT INTO tenants(id,name) VALUES($1,'Derived attempt fixture')",
    [tenant],
  );
  objects.clear();
  lateWrites.clear();
  fixture.lostPublication = false;
  fixture.failEncoding = false;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixture.name}"`);
  await admin.end();
});
const job = <T>(data: T) =>
  ({ data, retryCount: 0, retryLimit: 2 }) as JobWithMetadata<T>;
const families = [
  {
    table: "static_attempts",
    parent: "static_renditions",
    key: "rendition_id",
    sweep: reconcileRenditions,
    render: async (id: string) =>
      processRendition(
        job({ renditionId: id, generation: 1 }),
        async (_source, path) => {
          if (fixture.failEncoding) throw Error("Before any PUT");
          await writeFile(path, "derived");
          return {
            width: 10,
            height: 10,
            filesize: 7,
            bitrate: 1,
            resolutionTier: "1080p" as const,
          };
        },
      ),
  },
  {
    table: "master_attempts",
    parent: "master_exports",
    key: "export_id",
    sweep: reconcileMasters,
    render: async (id: string) =>
      processMaster(
        job({ exportId: id, generation: 1 }),
        async (_source, path) => {
          if (fixture.failEncoding) throw Error("Before any PUT");
          await writeFile(path, "derived");
        },
      ),
  },
  {
    table: "image_attempts",
    parent: "image_cache",
    key: "image_id",
    sweep: reconcileImages,
    render: async (id: string) =>
      processImage(job({ imageId: id }), async (_source, path) => {
        if (fixture.failEncoding) throw Error("Before any PUT");
        await writeFile(path, "derived");
        return { width: 10, height: 10 };
      }),
  },
] as const;
type Family = (typeof families)[number];
async function resource(f: Family) {
  const assetId = randomUUID(),
    id = randomUUID();
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,variants,duration)
 VALUES($1,$2,$3,'fixture','fixture','ready','source',1,'[{"name":"v","width":10,"height":10,"bandwidth":1}]',10)`,
    [assetId, tenant, randomUUID()],
  );
  if (f.table === "static_attempts")
    await pool.query(
      "INSERT INTO static_renditions(id,asset_id,resolution,name) VALUES($1,$2,'highest','highest.mp4')",
      [id, assetId],
    );
  else if (f.table === "master_attempts")
    await pool.query(
      "INSERT INTO master_exports(id,asset_id,asset_generation) VALUES($1,$2,1)",
      [id, assetId],
    );
  else
    await pool.query(
      `INSERT INTO image_cache(id,asset_id,generation,cache_key,options) VALUES($1,$2,1,'fixture','{"kind":"thumbnail","format":"png","duration":10}')`,
      [id, assetId],
    );
  return { id, assetId };
}
function storage({
  uncertain = false,
  attempts = 1,
  failDelete = false,
  afterPut = undefined as (() => Promise<void>) | undefined,
} = {}) {
  return vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof GetObjectCommand)
      return { Body: Readable.from([Buffer.from("source")]) } as never;
    if (command instanceof PutObjectCommand) {
      const chunks: Buffer[] = [];
      for await (const chunk of command.input.Body as Readable)
        chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      if (uncertain) {
        lateWrites.set(command.input.Key!, bytes);
        throw Error("Uncertain PUT");
      }
      objects.set(command.input.Key!, bytes);
      await afterPut?.();
      return { $metadata: { httpStatusCode: 200, attempts } } as never;
    }
    if (command instanceof ListObjectsV2Command)
      return {
        IsTruncated: false,
        Contents: [...objects.keys()]
          .filter((key) => key.startsWith(command.input.Prefix!))
          .map((Key) => ({ Key })),
      } as never;
    if (command instanceof DeleteObjectsCommand) {
      if (failDelete) throw Error("Cleanup unavailable");
      for (const item of command.input.Delete!.Objects!)
        objects.delete(item.Key!);
      return {} as never;
    }
    throw Error("Unexpected storage operation");
  });
}
async function row(f: Family) {
  return (await pool.query(`SELECT to_jsonb(t) data FROM ${f.table} t LIMIT 1`))
    .rows[0]?.data;
}
async function prune(options: { retentionDays?: number; limit?: number } = {}) {
  return transaction((db) => pruneMediaHistory(db, { now, ...options }));
}
async function retained(
  f: Family,
  {
    writer = old as Date | null,
    cleaned = old as Date | null,
    generation = 1 as number | null,
    published = false,
    active = false,
  } = {},
) {
  const r = await resource(f),
    token = randomUUID(),
    prefix = `assets/${r.assetId}/obsolete/${token}`;
  await pool.query(
    `UPDATE ${f.parent} SET status=$2,generation=2,output_prefix=$3,processing_token=$4,processing_started_at=CASE WHEN $4::uuid IS NULL THEN NULL ELSE now() END WHERE id=$1`,
    [
      r.id,
      active ? "preparing" : "ready",
      published ? prefix : `assets/${r.assetId}/winning`,
      active ? token : null,
    ],
  );
  if (f.table === "image_attempts")
    await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [r.assetId]);
  await pool.query(
    `INSERT INTO ${f.table}(token,${f.key},output_prefix,generation,writer_finished_at,cleaned_at,next_cleanup_at) VALUES($1,$2,$3,$4,$5,$6,now())`,
    [token, r.id, prefix, generation, writer, cleaned],
  );
  return { ...r, token, prefix };
}
async function exists(f: Family, token: string) {
  return Boolean(
    (await pool.query(`SELECT 1 FROM ${f.table} WHERE token=$1`, [token]))
      .rowCount,
  );
}
for (const f of families) {
  it.each([null, old])(
    `${f.table}: does not resweep acknowledged cleanup or consume its batch (unknown writer cleanup %s)`,
    async (cleaned) => {
      for (let i = 0; i < 10; i++) await retained(f);
      const pending = await retained(f, { writer: null, cleaned });
      objects.set(pending.prefix + "/late", Buffer.from("late"));
      storage();
      await f.sweep();
      expect(objects.size).toBe(0);
      expect(
        (await pool.query(`SELECT count(*)::int n FROM ${f.table}`)).rows[0].n,
      ).toBe(11);
    },
  );
  it(`${f.table}: sweeps a late uncertain PUT after worker finalization`, async () => {
    const r = await resource(f);
    storage({ uncertain: true });
    await expect(f.render(r.id)).rejects.toThrow("Uncertain PUT");
    expect(lateWrites.size).toBe(1);
    for (const [key, bytes] of lateWrites) objects.set(key, bytes);
    await pool.query(`UPDATE ${f.table} SET next_cleanup_at=now()`);
    await f.sweep();
    expect(objects.size).toBe(0);
    const remaining = await row(f);
    expect(remaining.writer_finished_at).toBeNull();
    expect(remaining.cleaned_at).toBeNull();
    await transaction((db) => pruneMediaHistory(db, { now: now + 100 * day }));
    expect(await exists(f, remaining.token)).toBe(true);
  });
  it(`${f.table}: acknowledges a finished writer and preserves its published output`, async () => {
    const r = await resource(f);
    storage();
    await f.render(r.id);
    const attempt = await row(f);
    expect(attempt).toBeDefined();
    expect(attempt.writer_finished_at).toEqual(expect.any(String));
    expect(attempt.cleaned_at).toBeNull();
    expect(attempt.generation).toBe(1);
    const current = (
      await pool.query(
        `SELECT status,output_prefix FROM ${f.parent} WHERE id=$1`,
        [r.id],
      )
    ).rows[0];
    expect(current).toEqual({
      status: "ready",
      output_prefix: attempt.output_prefix,
    });
    expect([...objects.values()]).toEqual([Buffer.from("derived")]);
  });
  it(`${f.table}: confirms a writer that failed before starting any PUT`, async () => {
    const r = await resource(f);
    storage();
    fixture.failEncoding = true;
    await expect(f.render(r.id)).rejects.toThrow("Before any PUT");
    expect((await row(f)).writer_finished_at).toEqual(expect.any(String));
    expect(objects.size).toBe(0);
  });
  it(`${f.table}: retires only old acknowledged obsolete intent`, async () => {
    const r = await retained(f);
    expect((await prune())[f.table]).toBe(1);
    expect(await exists(f, r.token)).toBe(false);
    expect(
      (
        await pool.query(
          `SELECT status,output_prefix FROM ${f.parent} WHERE id=$1`,
          [r.id],
        )
      ).rows[0],
    ).toEqual({
      status: "ready",
      output_prefix: `assets/${r.assetId}/winning`,
    });
  });
  it.each([
    { writer: null },
    { cleaned: null },
    { generation: null },
    { generation: 3 },
    { active: true },
    { published: true },
    { writer: new Date(now - day) },
    { cleaned: new Date(now - day) },
    { writer: new Date(now - 90 * day) },
    { cleaned: new Date(now - 90 * day) },
    { writer: new Date(now - 99 * day), cleaned: old },
  ])(
    `${f.table}: retains uncertain, current and boundary intent %j`,
    async (options) => {
      const r = await retained(f, options);
      await prune();
      expect(await exists(f, r.token)).toBe(true);
    },
  );
  it(`${f.table}: records the first successful sweep after writer confirmation`, async () => {
    const r = await retained(f, { cleaned: null });
    objects.set(r.prefix + "/file", Buffer.from("old"));
    storage();
    await f.sweep();
    const first = await row(f);
    expect(first.cleaned_at).toEqual(expect.any(String));
    expect(objects.size).toBe(0);
    await pool.query(
      `UPDATE ${f.table} SET next_cleanup_at=now() WHERE token=$1`,
      [r.token],
    );
    await f.sweep();
    expect((await row(f)).cleaned_at).toBe(first.cleaned_at);
  });
  it(`${f.table}: leaves cleanup unknown after failed deletion`, async () => {
    const r = await retained(f, { cleaned: null });
    objects.set(r.prefix + "/file", Buffer.from("old"));
    storage({ failDelete: true });
    await f.sweep();
    expect((await row(f)).cleaned_at).toBeNull();
    expect(objects.size).toBe(1);
  });
  it(`${f.table}: preserves published output after a lost COMMIT acknowledgement`, async () => {
    const r = await resource(f);
    storage();
    fixture.lostPublication = true;
    await f.render(r.id);
    const a = await row(f);
    expect(a.writer_finished_at).toEqual(expect.any(String));
    expect([...objects.values()]).toEqual([Buffer.from("derived")]);
    expect(
      (
        await pool.query(
          `SELECT status,output_prefix FROM ${f.parent} WHERE id=$1`,
          [r.id],
        )
      ).rows[0],
    ).toEqual({ status: "ready", output_prefix: a.output_prefix });
  });
  it(`${f.table}: keeps a successful retried PUT uncertain`, async () => {
    const r = await resource(f);
    storage({ attempts: 2 });
    await f.render(r.id);
    expect((await row(f)).writer_finished_at).toBeNull();
    expect(objects.size).toBe(1);
  });
  it(`${f.table}: retains known completion when cancellation cleanup fails`, async () => {
    const r = await resource(f);
    storage({
      failDelete: true,
      afterPut: async () => {
        await pool.query("UPDATE assets SET status='deleting' WHERE id=$1", [
          r.assetId,
        ]);
      },
    });
    await expect(f.render(r.id)).rejects.toThrow("Cleanup unavailable");
    expect((await row(f)).writer_finished_at).toEqual(expect.any(String));
    expect((await row(f)).cleaned_at).toBeNull();
  });
  it(`${f.table}: supports disabling and a custom retention window`, async () => {
    const r = await retained(f, {
      writer: new Date(now - 2 * day),
      cleaned: new Date(now - 2 * day),
    });
    await prune({ retentionDays: 0 });
    expect(await exists(f, r.token)).toBe(true);
    await prune();
    expect(await exists(f, r.token)).toBe(true);
    await prune({ retentionDays: 1 });
    expect(await exists(f, r.token)).toBe(false);
  });
  it.each(["assets", f.parent, f.table])(
    `${f.table}: skips a locked %s and retires independent intent`,
    async (table) => {
      const busy = await retained(f),
        available = await retained(f),
        locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        const key = table === f.table ? "token" : "id";
        await locker.query(
          `SELECT 1 FROM ${table} WHERE ${key}=$1 FOR UPDATE`,
          [
            table === f.table
              ? busy.token
              : table === "assets"
                ? busy.assetId
                : busy.id,
          ],
        );
        await prune();
        expect(await exists(f, busy.token)).toBe(true);
        expect(await exists(f, available.token)).toBe(false);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    },
  );
  it(`${f.table}: skips a locked oldest row before consuming its budget`, async () => {
    const busy = await retained(f, {
        writer: new Date(now - 102 * day),
        cleaned: new Date(now - 101 * day),
      }),
      available = await retained(f),
      locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(`SELECT 1 FROM ${f.table} WHERE token=$1 FOR UPDATE`, [
        busy.token,
      ]);
      expect((await prune({ limit: 1 }))[f.table]).toBe(1);
      expect(await exists(f, busy.token)).toBe(true);
      expect(await exists(f, available.token)).toBe(false);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  });
  it(`${f.table}: bounds two concurrent retirement passes`, async () => {
    for (let i = 0; i < 5; i++) await retained(f);
    const results = await Promise.all([
      prune({ limit: 2 }),
      prune({ limit: 2 }),
    ]);
    expect(results.map((r) => r[f.table]).sort()).toEqual([2, 2]);
    expect(
      (await pool.query(`SELECT count(*)::int n FROM ${f.table}`)).rows[0].n,
    ).toBe(1);
  });
  it(`${f.table}: follows actual resource cleanup with sweep and retention`, async () => {
    const r = await resource(f);
    storage();
    await f.render(r.id);
    const a = await row(f);
    if (f.table === "image_attempts") {
      await pool.query(
        "UPDATE assets SET status='deleting',generation=2 WHERE id=$1",
        [r.assetId],
      );
      await processCleanup(job({ assetId: r.assetId, generation: 2 }));
    } else {
      await pool.query(`UPDATE ${f.parent} SET status='deleting' WHERE id=$1`, [
        r.id,
      ]);
      if (f.table === "static_attempts")
        await processRenditionCleanup(
          job({ renditionId: r.id, generation: 1 }),
        );
      else await processMasterCleanup(job({ exportId: r.id, generation: 1 }));
    }
    await pool.query(
      `UPDATE ${f.table} SET next_cleanup_at=now() WHERE token=$1`,
      [a.token],
    );
    await f.sweep();
    expect((await row(f)).cleaned_at).toEqual(expect.any(String));
    await prune();
    expect(await exists(f, a.token)).toBe(true);
    await pool.query(
      `UPDATE ${f.table} SET writer_finished_at=$2,cleaned_at=$2 WHERE token=$1`,
      [a.token, old],
    );
    await prune();
    expect(await exists(f, a.token)).toBe(false);
  });
}
it("does not retire an image attempt newer than its owning asset", async () => {
  const f = families[2],
    r = await retained(f, { generation: 2 });
  await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [r.assetId]);
  await prune();
  expect(await exists(f, r.token)).toBe(true);
});
it("leaves migration history unknown and preserves confirmed markers on rerun", async () => {
  const rows = await Promise.all(
    families.map((f) =>
      retained(f, { writer: null, cleaned: null, generation: null }),
    ),
  );
  for (const f of families)
    await pool.query(
      `ALTER TABLE ${f.table} DROP COLUMN generation CASCADE; ALTER TABLE ${f.table} DROP COLUMN writer_finished_at CASCADE; ALTER TABLE ${f.table} DROP COLUMN cleaned_at CASCADE`,
    );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  for (const f of families)
    expect(await row(f)).toMatchObject({
      generation: null,
      writer_finished_at: null,
      cleaned_at: null,
    });
  for (const [i, f] of families.entries())
    await pool.query(
      `UPDATE ${f.table} SET generation=1,writer_finished_at=$2,cleaned_at=$2 WHERE token=$1`,
      [rows[i].token, old],
    );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  for (const [i, f] of families.entries())
    expect(
      (
        await pool.query(
          `SELECT generation,writer_finished_at,cleaned_at FROM ${f.table} WHERE token=$1`,
          [rows[i].token],
        )
      ).rows[0],
    ).toEqual({ generation: 1, writer_finished_at: old, cleaned_at: old });
});
it("rolls back earlier events, chunks and attempts when final-family retirement fails", async () => {
  const s = await retained(families[0]),
    i = await retained(families[2]),
    upload = randomUUID();
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',$2)",
    [s.assetId, old],
  );
  await pool.query(
    "INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,status,token_hash,cors_origin,settings,timeout,expires_at,cleaned_at) VALUES($1,$2,$3,'cancelled','fixture','*','{}',3600,$4,$4)",
    [upload, tenant, randomUUID(), old],
  );
  await pool.query(
    "INSERT INTO upload_chunks(upload_id,start_byte,size_bytes,digest,object_key) VALUES($1,0,1,'fixture','fixture')",
    [upload],
  );
  await pool.query(
    "CREATE FUNCTION fail_image_retirement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Image retirement fixture'; END $$; CREATE TRIGGER fail_image_retirement BEFORE DELETE ON image_attempts FOR EACH ROW EXECUTE FUNCTION fail_image_retirement()",
  );
  try {
    await expect(prune()).rejects.toThrow("Image retirement fixture");
    expect(await exists(families[0], s.token)).toBe(true);
    expect(await exists(families[2], i.token)).toBe(true);
    expect(
      (await pool.query("SELECT count(*)::int n FROM asset_events")).rows[0].n,
    ).toBe(1);
    expect(
      (await pool.query("SELECT count(*)::int n FROM upload_chunks")).rows[0].n,
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER fail_image_retirement ON image_attempts; DROP FUNCTION fail_image_retirement()",
    );
  }
});
