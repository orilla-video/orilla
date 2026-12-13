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
import type { Readable } from "node:stream";
import pg from "pg";
import { PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

const fixture = vi.hoisted(() => ({
  name:
    "dataexporthistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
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
    throw Error("Loopback fixtures only");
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
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { renderDataViewExport } from "../apps/worker/src/jobs/data-exports.js";
import {
  cleanupDataViewExportFile,
  reconcileDataViewExports,
  recoverDataViewExports,
} from "../apps/api/src/modules/analytics/export-jobs.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";

let admin: pg.Pool,
  created = false,
  tenant: string;
const objects = new Map<string, Buffer>();
const now = Date.now(),
  day = 86400000,
  old = new Date(now - 100 * day);
beforeAll(async () => {
  admin = new pg.Pool({ connectionString: config.databaseUrl });
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  created = true;
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
  await pool.query("TRUNCATE data_view_export_files");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Export history fixture')",
    [tenant],
  );
  objects.clear();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  if (created) await admin.query(`DROP DATABASE "${fixture.name}"`);
  await admin?.end();
});
async function exportDay() {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO data_view_exports(id,tenant_id,export_date) VALUES($1,$2,(now() AT TIME ZONE 'UTC')::date-1)",
    [id, tenant],
  );
  return id;
}
function storage({
  attempts = 1,
  failPut = false,
  failDelete = false,
  metadata = true,
} = {}) {
  return vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const bytes: Buffer[] = [];
      for await (const b of command.input.Body as Readable)
        bytes.push(Buffer.from(b));
      if (failPut) throw Error("Uncertain export write");
      objects.set(command.input.Key!, Buffer.concat(bytes));
      return {
        $metadata: metadata ? { attempts, httpStatusCode: 200 } : undefined,
      } as never;
    }
    if (command instanceof DeleteObjectCommand) {
      if (failDelete) throw Error("Unavailable export cleanup");
      objects.delete(command.input.Key!);
      return {} as never;
    }
    throw Error("Unexpected storage action");
  });
}
async function file(id?: string) {
  return (
    await pool.query(
      "SELECT * FROM data_view_export_files WHERE ($1::uuid IS NULL OR id=$1) ORDER BY created_at LIMIT 1",
      [id ?? null],
    )
  ).rows[0];
}
it("acknowledges an actual single-request CSV writer without marking published bytes cleaned", async () => {
  const id = await exportDay();
  storage();
  await renderDataViewExport({ exportId: id, generation: "1" });
  const row = await file();
  expect(row.writer_finished_at).toBeInstanceOf(Date);
  expect(row.cleaned_at).toBeNull();
  expect(row.status).toBe("published");
  expect(objects.get(row.object_key)?.length).toBeGreaterThan(0);
});

it.each([
  { attempts: 2 },
  { attempts: 0 },
  { metadata: false },
  { failPut: true },
])("retains uncertain export writers (%j)", async (options) => {
  const id = await exportDay();
  storage(options);
  const pending = renderDataViewExport({ exportId: id, generation: "1" });
  if (options.failPut)
    await expect(pending).rejects.toThrow("Uncertain export write");
  else await pending;
  expect((await file()).writer_finished_at).toBeNull();
});
it("records known completion when snapshot limits reject before any PUT starts", async () => {
  const id = await exportDay(),
    original = config.dataExportMaxCompressedBytes;
  storage();
  try {
    config.dataExportMaxCompressedBytes = 1;
    await expect(
      renderDataViewExport({ exportId: id, generation: "1" }),
    ).rejects.toThrow("resource limits");
  } finally {
    config.dataExportMaxCompressedBytes = original;
  }
  const row = await file();
  expect(row.writer_finished_at).toBeInstanceOf(Date);
  expect(row.status).toBe("obsolete");
  expect(objects.size).toBe(0);
});

async function retained({
  writer = old as Date | null,
  cleaned = old as Date | null,
  retire = old,
  purge = old,
  attached = false,
  generation = 1,
} = {}) {
  const id = randomUUID(),
    parent = attached ? await exportDay() : null;
  if (parent)
    await pool.query(
      "UPDATE data_view_exports SET completed_generation=1,status='ready' WHERE id=$1",
      [parent],
    );
  await pool.query(
    `INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key,
    writer_finished_at,cleaned_at,retire_at,purge_after,next_cleanup_at)
    VALUES($1,$2,$3,(now() AT TIME ZONE 'UTC')::date-1,$4,'orilla.data.views.v1','obsolete',$5,$6,$7,$8,$9,now())`,
    [
      id,
      tenant,
      parent,
      generation,
      "fixture/" + id,
      writer,
      cleaned,
      retire,
      purge,
    ],
  );
  return { id, parent };
}
async function prune(options: { retentionDays?: number; limit?: number } = {}) {
  return transaction((db) => pruneMediaHistory(db, { now, ...options }));
}
it("acknowledges cleanup once after a finished writer and stops spending recurring S3 calls", async () => {
  const row = await retained({ cleaned: null });
  objects.set((await file(row.id)).object_key, Buffer.from("old"));
  const spy = storage();
  expect(await cleanupDataViewExportFile(row.id)).toBe(true);
  const confirmed = await file(row.id);
  expect(confirmed.cleaned_at).toBeInstanceOf(Date);
  expect(objects.size).toBe(0);
  await pool.query(
    "UPDATE data_view_export_files SET next_cleanup_at=now() WHERE id=$1",
    [row.id],
  );
  expect(await cleanupDataViewExportFile(row.id)).toBe(false);
  await reconcileDataViewExports({ tenantId: tenant });
  expect(spy).toHaveBeenCalledTimes(1);
  expect((await file(row.id)).cleaned_at).toEqual(confirmed.cleaned_at);
});
it("keeps failed cleanup unacknowledged for later retry", async () => {
  const row = await retained({ cleaned: null });
  storage({ failDelete: true });
  expect(await cleanupDataViewExportFile(row.id)).toBe(false);
  expect((await file(row.id)).cleaned_at).toBeNull();
});
it("continues sweeping an unknown writer after a late object reappears", async () => {
  const row = await retained({ writer: null, cleaned: null });
  storage();
  expect(await cleanupDataViewExportFile(row.id)).toBe(true);
  expect((await file(row.id)).cleaned_at).toBeNull();
  objects.set((await file(row.id)).object_key, Buffer.from("late"));
  await pool.query(
    "UPDATE data_view_export_files SET next_cleanup_at=now() WHERE id=$1",
    [row.id],
  );
  await reconcileDataViewExports({ tenantId: tenant });
  expect(objects.size).toBe(0);
  expect((await file(row.id)).cleaned_at).toBeNull();
  await prune();
  expect(await file(row.id)).toBeDefined();
});
it("preserves the download grant grace period before acknowledging retired-file cleanup", async () => {
  const row = await retained({
    cleaned: null,
    retire: new Date(now + 15 * 60000),
  });
  objects.set((await file(row.id)).object_key, Buffer.from("download"));
  storage();
  expect(await cleanupDataViewExportFile(row.id)).toBe(false);
  expect((await file(row.id)).cleaned_at).toBeNull();
  expect(objects.size).toBe(1);
});
it("preserves the current live export writer even when a sweep is due", async () => {
  const id = await exportDay(),
    token = randomUUID();
  await pool.query(
    "UPDATE data_view_exports SET processing_token=$2,processing_started_at=now(),status='preparing' WHERE id=$1",
    [id, token],
  );
  await pool.query(
    `INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key,next_cleanup_at)
    VALUES($1,$2,$3,(now() AT TIME ZONE 'UTC')::date-1,1,'orilla.data.views.v1','writing',$4,now())`,
    [token, tenant, id, "fixture/" + token],
  );
  storage();
  expect(await cleanupDataViewExportFile(token)).toBe(false);
  expect((await file(token)).status).toBe("writing");
  expect((await file(token)).cleaned_at).toBeNull();
});
it("retains a late PUT across lease recovery and requires cleanup after writer completion", async () => {
  const id = await exportDay();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const bytes: Buffer[] = [];
      for await (const b of command.input.Body as Readable)
        bytes.push(Buffer.from(b));
      entered();
      await gate;
      objects.set(command.input.Key!, Buffer.concat(bytes));
      return { $metadata: { attempts: 1, httpStatusCode: 200 } } as never;
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
      return {} as never;
    }
    throw Error("Unexpected storage action");
  });
  const pending = renderDataViewExport({ exportId: id, generation: "1" });
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw Error("Writer did not reach PUT");
      }),
    ]);
    const row = await file();
    await pool.query(
      "UPDATE data_view_exports SET processing_started_at=now()-interval '10 minutes' WHERE id=$1",
      [id],
    );
    await recoverDataViewExports({ tenantId: tenant });
    expect(await cleanupDataViewExportFile(row.id)).toBe(true);
    expect((await file()).cleaned_at).toBeNull();
    release();
    await pending;
    expect((await file()).writer_finished_at).toBeInstanceOf(Date);
    expect(objects.has(row.object_key)).toBe(true);
    await pool.query(
      "UPDATE data_view_export_files SET next_cleanup_at=now() WHERE id=$1",
      [row.id],
    );
    expect(await cleanupDataViewExportFile(row.id)).toBe(true);
    expect((await file()).cleaned_at).toBeInstanceOf(Date);
    expect((await file()).cleaned_at.getTime()).toBeGreaterThanOrEqual(
      (await file()).writer_finished_at.getTime(),
    );
    expect(objects.size).toBe(0);
  } finally {
    release();
    await pending.catch(() => {});
  }
});

it.each([false, true])(
  "retires confirmed obsolete export files (attached=%s)",
  async (attached) => {
    const row = await retained({ attached });
    expect((await prune()).data_view_export_files).toBe(1);
    expect(await file(row.id)).toBeUndefined();
    if (row.parent)
      expect(
        (
          await pool.query("SELECT status FROM data_view_exports WHERE id=$1", [
            row.parent,
          ])
        ).rows[0].status,
      ).toBe("ready");
  },
);
it.each([
  { writer: null },
  { cleaned: null },
  { writer: new Date(now - 90 * day) },
  { cleaned: new Date(now - day) },
  { writer: new Date(now - 99 * day), cleaned: old },
  { retire: new Date(now + day) },
  { retire: new Date(now - day) },
  { purge: new Date(now + day) },
  { attached: true, generation: 2 },
])(
  "preserves uncertain, recent, invalid-order, future and protected export intent (%j)",
  async (options) => {
    const row = await retained(options);
    await prune();
    expect(await file(row.id)).toBeDefined();
  },
);
it.each(["published_file_id", "processing_token"])(
  "preserves %s references even on otherwise retired files",
  async (column) => {
    const row = await retained({ attached: true });
    await pool.query(`UPDATE data_view_exports SET ${column}=$2 WHERE id=$1`, [
      row.parent,
      row.id,
    ]);
    await prune();
    expect(await file(row.id)).toBeDefined();
  },
);
it("honors disabled/custom retention without dropping unknown writers", async () => {
  const row = await retained({
    writer: new Date(now - 2 * day),
    cleaned: new Date(now - 2 * day),
  });
  await prune({ retentionDays: 0 });
  expect(await file(row.id)).toBeDefined();
  await prune();
  expect(await file(row.id)).toBeDefined();
  await prune({ retentionDays: 1 });
  expect(await file(row.id)).toBeUndefined();
});
it.each(["parent", "file", "attached-file"])(
  "skips a locked %s and fills the available one-row budget",
  async (kind) => {
    const busy = await retained({ attached: kind !== "file" }),
      available = await retained();
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(
        kind === "parent"
          ? "SELECT 1 FROM data_view_exports WHERE id=$1 FOR UPDATE"
          : "SELECT 1 FROM data_view_export_files WHERE id=$1 FOR UPDATE",
        [kind === "parent" ? busy.parent : busy.id],
      );
      expect((await prune({ limit: 1 })).data_view_export_files).toBe(1);
      expect(await file(busy.id)).toBeDefined();
      expect(await file(available.id)).toBeUndefined();
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  },
);
it("bounds concurrent retirement passes by actual file rows", async () => {
  for (let i = 0; i < 5; i++) await retained({ attached: i === 0 });
  const runs = await Promise.all([prune({ limit: 2 }), prune({ limit: 2 })]);
  expect(runs.every((r) => r.data_view_export_files <= 2)).toBe(true);
  expect(
    (await pool.query("SELECT count(*)::int n FROM data_view_export_files"))
      .rows[0].n,
  ).toBe(5 - runs.reduce((n, r) => n + r.data_view_export_files, 0));
});
it("preserves cleanup intent after tenant deletion and retires it only with both confirmations", async () => {
  const uncertain = await retained({ writer: null }),
    confirmed = await retained({ attached: true });
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await prune();
  expect(await file(uncertain.id)).toBeDefined();
  expect(await file(confirmed.id)).toBeUndefined();
});
it("leaves historical markers unknown and preserves confirmations on migration rerun", async () => {
  const row = await retained();
  await pool.query(
    "ALTER TABLE data_view_export_files DROP COLUMN writer_finished_at CASCADE; ALTER TABLE data_view_export_files DROP COLUMN cleaned_at CASCADE",
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(await file(row.id)).toMatchObject({
    writer_finished_at: null,
    cleaned_at: null,
  });
  await pool.query(
    "UPDATE data_view_export_files SET writer_finished_at=$2,cleaned_at=$2 WHERE id=$1",
    [row.id, old],
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(await file(row.id)).toMatchObject({
    writer_finished_at: old,
    cleaned_at: old,
  });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM pg_indexes WHERE indexname IN ('data_view_export_files_retention','data_view_export_files_pending_cleanup')",
      )
    ).rows[0].n,
  ).toBe(2);
});
it("rolls back earlier history deletion if export retirement fails", async () => {
  const row = await retained();
  const asset = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'fixture','fixture','ready','source',1)",
    [asset, tenant, randomUUID()],
  );
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',$2)",
    [asset, old],
  );
  await pool.query(
    "CREATE FUNCTION reject_export_retirement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Export retirement fixture'; END $$; CREATE TRIGGER reject_export_retirement BEFORE DELETE ON data_view_export_files FOR EACH ROW EXECUTE FUNCTION reject_export_retirement()",
  );
  try {
    await expect(prune()).rejects.toThrow("Export retirement fixture");
    expect(await file(row.id)).toBeDefined();
    expect(
      (await pool.query("SELECT count(*)::int n FROM asset_events")).rows[0].n,
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_export_retirement ON data_view_export_files; DROP FUNCTION reject_export_retirement()",
    );
  }
});
