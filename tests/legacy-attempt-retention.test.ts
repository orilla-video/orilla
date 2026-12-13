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
import { join } from "node:path";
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
  name: "legacyhistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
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
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import { processLegacyMP4 } from "../apps/worker/src/jobs/legacy-mp4.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
import { reconcileLegacyMP4 } from "../apps/api/src/modules/renditions/legacy-mp4-outbox.js";
import { requestLegacyMP4 } from "../packages/core/assets/legacy-mp4.js";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
const now = Date.now(),
  day = 86400000,
  old = new Date(now - 100 * day);
let tenant: string;
const objects = new Map<string, Buffer>();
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
    "INSERT INTO tenants(id,name) VALUES($1,'Legacy attempt history fixture')",
    [tenant],
  );
  objects.clear();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixture.name}" WITH (FORCE)`);
  await admin.end();
});
async function asset() {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'fixture','fixture','ready','source',1)",
    [id, tenant, randomUUID()],
  );
  await pool.query(
    "INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation) VALUES($1,'standard','preparing',1)",
    [id],
  );
  return id;
}
function storage({
  attempts = 1,
  failPut = false,
  failDelete = false,
  metadata = true,
  perFileAttempts = [] as number[],
  failPutAt = 0,
} = {}) {
  let writes = 0;
  return vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof GetObjectCommand)
      return { Body: Readable.from([Buffer.from("source")]) } as never;
    if (command instanceof PutObjectCommand) {
      writes++;
      const chunks: Buffer[] = [];
      for await (const chunk of command.input.Body as Readable)
        chunks.push(Buffer.from(chunk));
      if (failPut || writes === failPutAt)
        throw Error("Uncertain storage write");
      objects.set(command.input.Key!, Buffer.concat(chunks));
      return {
        $metadata: metadata
          ? {
              httpStatusCode: 200,
              attempts: perFileAttempts[writes - 1] ?? attempts,
            }
          : undefined,
      } as never;
    }
    if (command instanceof ListObjectsV2Command)
      return {
        IsTruncated: false,
        Contents: [...objects.keys()]
          .filter((key) => key.startsWith(command.input.Prefix!))
          .map((Key) => ({ Key })),
      } as never;
    if (command instanceof DeleteObjectsCommand) {
      if (failDelete) throw Error("Storage cleanup unavailable");
      for (const item of command.input.Delete!.Objects!)
        objects.delete(item.Key!);
      return {} as never;
    }
    throw Error("Unexpected storage operation");
  });
}
async function render(
  id: string,
  files = ["high.mp4"],
  afterEncode?: () => Promise<unknown>,
) {
  await processLegacyMP4(
    {
      data: { assetId: id, generation: 1 },
      retryCount: 0,
      retryLimit: 2,
    } as JobWithMetadata<{ assetId: string; generation: number }>,
    async (_input, directory) => {
      for (const name of files)
        await writeFile(join(directory, name), "encoded");
      await afterEncode?.();
      return files.map((name) => ({
        name,
        ext: "mp4" as const,
        bitrate: 1,
        filesize: "7",
      }));
    },
  );
}
async function attempt() {
  return (
    await pool.query(
      "SELECT to_jsonb(t) AS data FROM legacy_mp4_attempts t LIMIT 1",
    )
  ).rows[0]?.data;
}
it("acknowledges a finished writer after all single-attempt PUTs succeed, while retaining its published prefix", async () => {
  const id = await asset();
  storage();
  await render(id);
  const row = await attempt();
  expect(row.writer_finished_at).toEqual(expect.any(String));
  expect(row.cleaned_at).toBeNull();
  expect(objects.get(row.output_prefix + "/high.mp4")?.toString()).toBe(
    "encoded",
  );
  expect(
    (
      await pool.query(
        "SELECT status FROM legacy_mp4_exports WHERE asset_id=$1",
        [id],
      )
    ).rows[0].status,
  ).toBe("ready");
});
async function retained({
  writer = old as Date | null,
  cleaned = old as Date | null,
  generation = 1,
  published = false,
  active = false,
} = {}) {
  const id = await asset(),
    token = randomUUID(),
    prefix = `assets/${id}/legacy-mp4/${generation}/${token}`;
  await pool.query(
    "UPDATE legacy_mp4_exports SET generation=2,status=$2,output_prefix=$3,processing_token=$4,processing_started_at=CASE WHEN $4::uuid IS NULL THEN NULL ELSE now() END WHERE asset_id=$1",
    [
      id,
      active ? "preparing" : "ready",
      published ? prefix : `assets/${id}/winning`,
      active ? token : null,
    ],
  );
  await pool.query(
    "INSERT INTO legacy_mp4_attempts(token,asset_id,generation,output_prefix,writer_finished_at,cleaned_at) VALUES($1,$2,$3,$4,$5,$6)",
    [token, id, generation, prefix, writer, cleaned],
  );
  return { id, token, prefix };
}
async function prune(options: { retentionDays?: number; limit?: number } = {}) {
  return transaction((db) => pruneMediaHistory(db, { now, ...options }));
}
async function exists(token: string) {
  return Boolean(
    (
      await pool.query("SELECT 1 FROM legacy_mp4_attempts WHERE token=$1", [
        token,
      ])
    ).rowCount,
  );
}
it.each([null, old])(
  "does not resweep acknowledged cleanup or consume its batch (unknown writer cleanup %s)",
  async (cleaned) => {
    for (let i = 0; i < 10; i++) await retained();
    const pending = await retained({ writer: null, cleaned });
    objects.set(pending.prefix + "/late", Buffer.from("late"));
    storage();
    await reconcileLegacyMP4();
    expect(objects.size).toBe(0);
    expect(
      (await pool.query("SELECT count(*)::int n FROM legacy_mp4_attempts"))
        .rows[0].n,
    ).toBe(11);
  },
);
it.each([2, 0])(
  "retains an uncertain writer when a successful response reports %i requests",
  async (attempts) => {
    const id = await asset();
    storage({ attempts });
    await render(id);
    expect((await attempt()).writer_finished_at).toBeNull();
  },
);
it("retains a writer when request acknowledgement metadata is absent", async () => {
  const id = await asset();
  storage({ metadata: false });
  await render(id);
  expect((await attempt()).writer_finished_at).toBeNull();
});
it("does not infer a finished writer from failed storage followed by cleanup", async () => {
  const id = await asset();
  storage({ failPut: true });
  await expect(render(id)).rejects.toThrow("Uncertain storage write");
  expect((await attempt()).writer_finished_at).toBeNull();
});
it("requires every file acknowledgement rather than only the last response", async () => {
  const id = await asset();
  storage({ perFileAttempts: [2, 1] });
  await render(id, ["high.mp4", "low.mp4"]);
  expect((await attempt()).writer_finished_at).toBeNull();
});
it("keeps a partial upload uncertain even after an earlier file was acknowledged", async () => {
  const id = await asset();
  storage({ failPutAt: 2 });
  await expect(render(id, ["high.mp4", "low.mp4"])).rejects.toThrow(
    "Uncertain storage write",
  );
  expect((await attempt()).writer_finished_at).toBeNull();
});
it("preserves confirmed writer completion even when the first cleanup fails", async () => {
  const id = await asset();
  storage({ failDelete: true });
  await expect(
    render(id, ["high.mp4"], () =>
      transaction((db) => requestLegacyMP4(db, id, "none")),
    ),
  ).rejects.toThrow("Storage cleanup unavailable");
  expect((await attempt()).writer_finished_at).toEqual(expect.any(String));
  expect((await attempt()).cleaned_at).toBeNull();
});
it("retires a real finished render after disable, acknowledged sweep and retention", async () => {
  const id = await asset();
  storage();
  await render(id);
  const row = await attempt();
  await transaction((db) => requestLegacyMP4(db, id, "none"));
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now() WHERE token=$1",
    [row.token],
  );
  await reconcileLegacyMP4();
  expect((await attempt()).cleaned_at).toEqual(expect.any(String));
  expect(objects.size).toBe(0);
  await prune();
  expect(await exists(row.token)).toBe(true);
  await pool.query(
    "UPDATE legacy_mp4_attempts SET writer_finished_at=$2,cleaned_at=$2 WHERE token=$1",
    [row.token, old],
  );
  await prune();
  expect(await exists(row.token)).toBe(false);
  expect(
    (
      await pool.query(
        "SELECT mode,status FROM legacy_mp4_exports WHERE asset_id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({ mode: "none", status: "disabled" });
});
it("records the first successful cleanup only after observing an acknowledged writer", async () => {
  const row = await retained({ cleaned: null });
  objects.set(row.prefix + "/high.mp4", Buffer.from("old"));
  storage();
  await reconcileLegacyMP4();
  const first = await attempt();
  expect(first.cleaned_at).toEqual(expect.any(String));
  expect(objects.has(row.prefix + "/high.mp4")).toBe(false);
  await pool.query(
    "UPDATE legacy_mp4_attempts SET next_cleanup_at=now() WHERE token=$1",
    [row.token],
  );
  await reconcileLegacyMP4();
  expect((await attempt()).cleaned_at).toBe(first.cleaned_at);
});
it("keeps cleanup unacknowledged after a storage deletion failure", async () => {
  const row = await retained({ cleaned: null });
  objects.set(row.prefix + "/high.mp4", Buffer.from("old"));
  storage({ failDelete: true });
  await reconcileLegacyMP4();
  expect((await attempt()).cleaned_at).toBeNull();
  expect(objects.has(row.prefix + "/high.mp4")).toBe(true);
});
it("does not credit a sweep selected before the writer acknowledgement", async () => {
  const row = await retained({ writer: null, cleaned: null });
  vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (!(command instanceof ListObjectsV2Command))
      throw Error("Unexpected storage operation");
    await pool.query(
      "UPDATE legacy_mp4_attempts SET writer_finished_at=clock_timestamp() WHERE token=$1",
      [row.token],
    );
    return { Contents: [], IsTruncated: false } as never;
  });
  await reconcileLegacyMP4();
  expect((await attempt()).writer_finished_at).toEqual(expect.any(String));
  expect((await attempt()).cleaned_at).toBeNull();
});
it("retires obsolete intent only after both writer and cleanup confirmations pass retention", async () => {
  const row = await retained();
  expect((await prune()).legacy_mp4_attempts).toBe(1);
  expect(await exists(row.token)).toBe(false);
  expect(
    (
      await pool.query(
        "SELECT status,output_prefix FROM legacy_mp4_exports WHERE asset_id=$1",
        [row.id],
      )
    ).rows[0],
  ).toEqual({ status: "ready", output_prefix: `assets/${row.id}/winning` });
});
it.each([
  { writer: null },
  { cleaned: null },
  { writer: new Date(now - day) },
  { cleaned: new Date(now - day) },
  { writer: new Date(now - 90 * day) },
  { cleaned: new Date(now - 90 * day) },
  { writer: new Date(now - 99 * day), cleaned: old },
  { generation: 3 },
  { published: true },
  { active: true },
])(
  "preserves live, uncertain, future and boundary intent: %j",
  async (options) => {
    const row = await retained(options);
    await prune();
    expect(await exists(row.token)).toBe(true);
  },
);
it("supports disabling and a custom window for acknowledged obsolete intent", async () => {
  const row = await retained({
    writer: new Date(now - 2 * day),
    cleaned: new Date(now - 2 * day),
  });
  await prune({ retentionDays: 0 });
  expect(await exists(row.token)).toBe(true);
  await prune();
  expect(await exists(row.token)).toBe(true);
  await prune({ retentionDays: 1 });
  expect(await exists(row.token)).toBe(false);
});
it.each(["assets", "legacy_mp4_exports", "legacy_mp4_attempts"])(
  "skips a locked %s row and retires independent intent",
  async (table) => {
    const busy = await retained(),
      available = await retained(),
      locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      const key =
        table === "assets"
          ? "id"
          : table === "legacy_mp4_exports"
            ? "asset_id"
            : "token";
      await locker.query(`SELECT 1 FROM ${table} WHERE ${key}=$1 FOR UPDATE`, [
        table === "legacy_mp4_attempts" ? busy.token : busy.id,
      ]);
      await prune();
      expect(await exists(busy.token)).toBe(true);
      expect(await exists(available.token)).toBe(false);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await prune();
    expect(await exists(busy.token)).toBe(false);
  },
);
it("bounds concurrent passes by actual attempt rows", async () => {
  for (let i = 0; i < 5; i++) await retained();
  const runs = await Promise.all([prune({ limit: 2 }), prune({ limit: 2 })]);
  expect(runs.every((r) => r.legacy_mp4_attempts <= 2)).toBe(true);
  expect(
    (await pool.query("SELECT count(*)::int n FROM legacy_mp4_attempts"))
      .rows[0].n,
  ).toBe(5 - runs.reduce((n, r) => n + r.legacy_mp4_attempts, 0));
  const last = await prune({ limit: 2 });
  expect(last.legacy_mp4_attempts).toBeGreaterThan(0);
});
it("fills a one-row retirement budget past a locked oldest attempt", async () => {
  const busy = await retained({
      writer: new Date(now - 102 * day),
      cleaned: new Date(now - 101 * day),
    }),
    available = await retained(),
    locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(
      "SELECT 1 FROM legacy_mp4_attempts WHERE token=$1 FOR UPDATE",
      [busy.token],
    );
    expect((await prune({ limit: 1 })).legacy_mp4_attempts).toBe(1);
    expect(await exists(busy.token)).toBe(true);
    expect(await exists(available.token)).toBe(false);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
});
it("leaves historical completion unknown and preserves acknowledged markers on migration rerun", async () => {
  const row = await retained({ writer: null, cleaned: null });
  await pool.query(
    "ALTER TABLE legacy_mp4_attempts DROP COLUMN writer_finished_at CASCADE; ALTER TABLE legacy_mp4_attempts DROP COLUMN cleaned_at CASCADE",
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(await attempt()).toMatchObject({
    writer_finished_at: null,
    cleaned_at: null,
  });
  await pool.query(
    "UPDATE legacy_mp4_attempts SET writer_finished_at=$2,cleaned_at=$2 WHERE token=$1",
    [row.token, old],
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const acknowledged = (
    await pool.query(
      "SELECT writer_finished_at,cleaned_at FROM legacy_mp4_attempts WHERE token=$1",
      [row.token],
    )
  ).rows[0];
  expect(acknowledged).toEqual({ writer_finished_at: old, cleaned_at: old });
});
it("rolls back preceding history categories if attempt retirement fails", async () => {
  const row = await retained();
  const receipt = (
    await pool.query(
      "INSERT INTO legacy_mp4_outbox(asset_id,kind,generation,sent_at) VALUES($1,'legacy-mp4-render',1,$2) RETURNING id",
      [row.id, old],
    )
  ).rows[0].id;
  await pool.query(
    "CREATE FUNCTION reject_attempt_retirement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Retirement fixture'; END $$; CREATE TRIGGER reject_attempt_retirement BEFORE DELETE ON legacy_mp4_attempts FOR EACH ROW EXECUTE FUNCTION reject_attempt_retirement()",
  );
  try {
    await expect(prune()).rejects.toThrow("Retirement fixture");
    expect(await exists(row.token)).toBe(true);
    expect(
      (
        await pool.query("SELECT 1 FROM legacy_mp4_outbox WHERE id=$1", [
          receipt,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_attempt_retirement ON legacy_mp4_attempts; DROP FUNCTION reject_attempt_retirement()",
    );
  }
});
