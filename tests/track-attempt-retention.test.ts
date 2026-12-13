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
  name: "trackhistory_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
  lostPublication: false,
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
        const r = await fn(db);
        await db.query("COMMIT");
        committed = true;
        if (fixture.lostPublication && r === true) {
          fixture.lostPublication = false;
          throw Error("Lost publication acknowledgement");
        }
        return r;
      } catch (error) {
        if (!committed) await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
  };
});
vi.mock("../packages/media/audio/alternate-audio.js", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises"),
    { dirname, join } = await import("node:path");
  return {
    encodeAlternateAudio: async (_input: string, directory: string) => {
      const files = ["audio/index.m3u8", "audio/init.mp4"];
      for (const file of files) {
        await mkdir(dirname(join(directory, file)), { recursive: true });
        await writeFile(join(directory, file), "audio");
      }
      return {
        directory,
        files,
        duration: 10,
        sourceDuration: 10,
        variants: [{ name: "audio", width: 0, height: 0, bandwidth: 128000 }],
        hasAudio: true,
        audioChannels: 2,
        inputFile: {
          container_format: "wav",
          tracks: [{ type: "audio", channels: 2, duration: 10 }],
        },
      };
    },
  };
});
vi.mock("../packages/media/audio/audio-presentation.js", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises"),
    { dirname, join } = await import("node:path");
  return {
    splitAudioPresentation: async (
      _input: string,
      _variants: unknown,
      directory: string,
    ) => {
      const files = ["audio/index.m3u8", "v/index.m3u8"];
      for (const file of files) {
        await mkdir(dirname(join(directory, file)), { recursive: true });
        await writeFile(join(directory, file), "presentation");
      }
      return files;
    },
  };
});
import { config } from "../packages/core/infrastructure/config.js";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import {
  processTrack,
  processTrackCleanup,
} from "../apps/worker/src/jobs/tracks.js";
import { ensureAudioPresentation } from "../apps/worker/src/jobs/audio-presentation.js";
import { reconcileTracks } from "../apps/api/src/modules/tracks/track-outbox.js";
import { reconcileAudioPresentations } from "../apps/api/src/modules/assets/audio-presentation-cleanup.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
import { processCleanup } from "../apps/worker/src/jobs/cleanup.js";
import { reserveAudioUpload } from "../apps/api/src/modules/uploads/audio-upload-service.js";
import { reserveTextUpload } from "../apps/api/src/modules/uploads/text-upload-service.js";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
const now = Date.now(),
  day = 86400000,
  old = new Date(now - 100 * day);
const captions = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nCaption\n";
const objects = new Map<string, Buffer>();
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
  fixture.lostPublication = false;
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Track attempt history fixture')",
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
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration)
 VALUES($1,$2,$3,'fixture','fixture','ready','source',1,$4,'["v/index.m3u8"]','[{"name":"v","width":10,"height":10,"bandwidth":1}]',10)`,
    [id, tenant, randomUUID(), `assets/${id}/primary`],
  );
  return id;
}
async function track(kind = "text", source = "inline") {
  const assetId = await asset(),
    id = randomUUID();
  await pool.query(
    `INSERT INTO text_tracks(id,asset_id,track_type,text_type,language_code,name,source_text,source_key,source_url,is_internal_source)
 VALUES($1,$2,$3,CASE WHEN $3='text' THEN 'subtitles' ELSE NULL END,'en','fixture',$4,$5,$6,true)`,
    [
      id,
      assetId,
      kind,
      kind === "text" && source === "inline" ? captions : null,
      kind === "audio" ? "original" : null,
      source === "url" ? "https://fixture.invalid/source.vtt" : null,
    ],
  );
  return { id, assetId };
}
function storage({
  attempts = 1,
  failPut = false,
  failDelete = false,
  perPut = [] as number[],
  failPutAt = 0,
  afterPut = undefined as ((key: string) => Promise<void>) | undefined,
} = {}) {
  let writes = 0;
  return vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof GetObjectCommand)
      return {
        Body: Readable.from([
          objects.get(command.input.Key!) ?? Buffer.from("source"),
        ]),
      } as never;
    if (command instanceof PutObjectCommand) {
      writes++;
      const chunks: Buffer[] = [];
      for await (const chunk of command.input.Body as Readable)
        chunks.push(Buffer.from(chunk));
      if (failPut || writes === failPutAt)
        throw Error("Uncertain storage write");
      objects.set(command.input.Key!, Buffer.concat(chunks));
      await afterPut?.(command.input.Key!);
      return {
        $metadata: {
          httpStatusCode: 200,
          attempts: perPut[writes - 1] ?? attempts,
        },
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
      if (failDelete) throw Error("Cleanup unavailable");
      for (const item of command.input.Delete!.Objects!)
        objects.delete(item.Key!);
      return {} as never;
    }
    throw Error("Unexpected storage operation");
  });
}
async function render(id: string) {
  await processTrack(
    {
      data: { trackId: id, generation: 1 },
      retryCount: 0,
      retryLimit: 2,
    } as JobWithMetadata<{ trackId: string; generation: number }>,
    async (_url, path) => {
      await writeFile(path, captions);
      return Buffer.byteLength(captions);
    },
  );
}
async function row(table: string) {
  return (await pool.query(`SELECT to_jsonb(t) data FROM ${table} t LIMIT 1`))
    .rows[0]?.data;
}
it("records a finished caption writer while retaining the published subtitle", async () => {
  const t = await track();
  storage();
  await render(t.id);
  const r = await row("track_attempts");
  expect(r.writer_finished_at).toEqual(expect.any(String));
  expect(r.cleaned_at).toBeNull();
  expect(r.generation).toBe(1);
  expect(objects.get(r.output_prefix + "/track.vtt")?.toString()).toContain(
    "Caption",
  );
});
it("records alternate-audio and shared-presentation writers independently", async () => {
  const t = await track("audio");
  storage();
  await render(t.id);
  const r = await row("track_attempts"),
    p = await row("audio_presentation_attempts");
  expect(r.writer_finished_at).toEqual(expect.any(String));
  expect(p.writer_finished_at).toEqual(expect.any(String));
  expect(p.asset_generation).toBe(1);
  expect(objects.get(r.output_prefix + "/original")?.toString()).toBe("source");
  expect(
    (await pool.query("SELECT status FROM text_tracks WHERE id=$1", [t.id]))
      .rows[0].status,
  ).toBe("ready");
});
it("records a standalone presentation writer without an additional track", async () => {
  const id = await asset();
  storage();
  await ensureAudioPresentation(
    (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0],
    new AbortController().signal,
  );
  expect((await row("audio_presentation_attempts")).writer_finished_at).toEqual(
    expect.any(String),
  );
});

const families = [
  {
    table: "track_attempts",
    parent: "text_tracks",
    parentKey: "id",
    key: "track_id",
    generation: "generation",
    sweep: reconcileTracks,
  },
  {
    table: "audio_presentation_attempts",
    parent: "audio_presentations",
    parentKey: "asset_id",
    key: "asset_id",
    generation: "asset_generation",
    sweep: reconcileAudioPresentations,
  },
] as const;
type Family = (typeof families)[number];
async function retained(
  family: Family,
  {
    writer = old as Date | null,
    cleaned = old as Date | null,
    generation = 1 as number | null,
    published = false,
    active = false,
  } = {},
) {
  let id: string, assetId: string;
  if (family.table === "track_attempts") {
    const t = await track("audio");
    id = t.id;
    assetId = t.assetId;
    await pool.query(
      "UPDATE text_tracks SET status='ready',generation=2,source_key=NULL WHERE id=$1",
      [id],
    );
  } else {
    id = assetId = await asset();
    await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [id]);
    await pool.query(
      "INSERT INTO audio_presentations(asset_id,asset_generation,status) VALUES($1,2,'ready')",
      [id],
    );
  }
  const token = randomUUID(),
    prefix = `assets/${assetId}/obsolete/${token}`;
  await pool.query(
    `UPDATE ${family.parent} SET output_prefix=$2,processing_token=$3,processing_started_at=CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END WHERE ${family.parentKey}=$1`,
    [
      id,
      published ? prefix : `assets/${assetId}/winning`,
      active ? token : null,
    ],
  );
  await pool.query(
    `INSERT INTO ${family.table}(token,${family.key},output_prefix,${family.generation},writer_finished_at,cleaned_at) VALUES($1,$2,$3,$4,$5,$6)`,
    [token, id, prefix, generation, writer, cleaned],
  );
  return { id, assetId, token, prefix };
}
async function prune(options: { retentionDays?: number; limit?: number } = {}) {
  return transaction((db) => pruneMediaHistory(db, { now, ...options }));
}
async function exists(family: Family, token: string) {
  return Boolean(
    (await pool.query(`SELECT 1 FROM ${family.table} WHERE token=$1`, [token]))
      .rowCount,
  );
}
for (const family of families) {
  it.each([null, old])(
    `${family.table}: does not resweep acknowledged cleanup or consume its batch (unknown writer cleanup %s)`,
    async (cleaned) => {
      for (let i = 0; i < 10; i++) await retained(family);
      const pending = await retained(family, { writer: null, cleaned });
      objects.set(pending.prefix + "/late", Buffer.from("late"));
      storage();
      await family.sweep();
      expect(objects.size).toBe(0);
      expect(
        (await pool.query(`SELECT count(*)::int n FROM ${family.table}`))
          .rows[0].n,
      ).toBe(11);
    },
  );
  it(`${family.table}: retires only old acknowledged obsolete intent`, async () => {
    const r = await retained(family);
    expect((await prune())[family.table]).toBe(1);
    expect(await exists(family, r.token)).toBe(false);
    expect(
      (
        await pool.query(
          `SELECT status,output_prefix FROM ${family.parent} WHERE ${family.parentKey}=$1`,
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
    `${family.table}: retains uncertain, live, future or boundary intent %j`,
    async (options) => {
      const r = await retained(family, options);
      await prune();
      expect(await exists(family, r.token)).toBe(true);
    },
  );
  it(`${family.table}: confirms the first successful sweep after observing the finished writer`, async () => {
    const r = await retained(family, { cleaned: null });
    objects.set(r.prefix + "/file", Buffer.from("old"));
    storage();
    await family.sweep();
    const first = await row(family.table);
    expect(first.cleaned_at).toEqual(expect.any(String));
    expect(objects.has(r.prefix + "/file")).toBe(false);
    await pool.query(
      `UPDATE ${family.table} SET next_cleanup_at=now() WHERE token=$1`,
      [r.token],
    );
    await family.sweep();
    expect((await row(family.table)).cleaned_at).toBe(first.cleaned_at);
  });
  it(`${family.table}: failed deletion leaves cleanup unknown`, async () => {
    const r = await retained(family, { cleaned: null });
    objects.set(r.prefix + "/file", Buffer.from("old"));
    storage({ failDelete: true });
    await family.sweep();
    expect((await row(family.table)).cleaned_at).toBeNull();
    expect(objects.has(r.prefix + "/file")).toBe(true);
  });
  it(`${family.table}: a sweep selected without writer confirmation receives no credit`, async () => {
    await retained(family, { writer: null, cleaned: null });
    storage();
    await family.sweep();
    expect((await row(family.table)).cleaned_at).toBeNull();
  });
  it(`${family.table}: supports disabled and custom retention`, async () => {
    const r = await retained(family, {
      writer: new Date(now - 2 * day),
      cleaned: new Date(now - 2 * day),
    });
    await prune({ retentionDays: 0 });
    expect(await exists(family, r.token)).toBe(true);
    await prune();
    expect(await exists(family, r.token)).toBe(true);
    await prune({ retentionDays: 1 });
    expect(await exists(family, r.token)).toBe(false);
  });
  it.each(["assets", family.parent, family.table])(
    `${family.table}: skips a locked %s without blocking independent retirement`,
    async (table) => {
      const busy = await retained(family),
        available = await retained(family),
        locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        const key =
          table === "assets"
            ? "id"
            : table === family.parent
              ? family.parentKey
              : "token";
        await locker.query(
          `SELECT 1 FROM ${table} WHERE ${key}=$1 FOR UPDATE`,
          [
            table === "assets"
              ? busy.assetId
              : table === family.parent
                ? busy.id
                : busy.token,
          ],
        );
        await prune();
        expect(await exists(family, busy.token)).toBe(true);
        expect(await exists(family, available.token)).toBe(false);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    },
  );
  it(`${family.table}: skips a locked oldest attempt before consuming a one-row budget`, async () => {
    const busy = await retained(family, {
        writer: new Date(now - 102 * day),
        cleaned: new Date(now - 101 * day),
      }),
      available = await retained(family),
      locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(
        `SELECT 1 FROM ${family.table} WHERE token=$1 FOR UPDATE`,
        [busy.token],
      );
      expect((await prune({ limit: 1 }))[family.table]).toBe(1);
      expect(await exists(family, busy.token)).toBe(true);
      expect(await exists(family, available.token)).toBe(false);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  });
  it(`${family.table}: bounds concurrent passes by actual attempt rows`, async () => {
    for (let i = 0; i < 5; i++) await retained(family);
    const results = await Promise.all([
      prune({ limit: 2 }),
      prune({ limit: 2 }),
    ]);
    expect(results.map((r) => r[family.table]).sort()).toEqual([2, 2]);
    expect(
      (await pool.query(`SELECT count(*)::int n FROM ${family.table}`)).rows[0]
        .n,
    ).toBe(1);
  });
}
it("preserves an original still referenced by its track and does not sweep it", async () => {
  const f = families[0],
    r = await retained(f);
  await pool.query("UPDATE text_tracks SET source_key=$2 WHERE id=$1", [
    r.id,
    r.prefix + "/original",
  ]);
  objects.set(r.prefix + "/original", Buffer.from("source"));
  storage();
  await reconcileTracks();
  await prune();
  expect(await exists(f, r.token)).toBe(true);
  expect(objects.has(r.prefix + "/original")).toBe(true);
});
it("preserves source-track recovery intent while an active clip is materializing", async () => {
  const f = families[0],
    r = await retained(f),
    child = await track("audio");
  await pool.query("UPDATE text_tracks SET source_track_id=$2 WHERE id=$1", [
    child.id,
    r.id,
  ]);
  await prune();
  expect(await exists(f, r.token)).toBe(true);
  await pool.query(
    "UPDATE text_tracks SET status='ready',source_track_id=NULL WHERE id=$1",
    [child.id],
  );
  await prune();
  expect(await exists(f, r.token)).toBe(false);
});
it("finishes caption cleanup, acknowledges its sweep and retires only after retention", async () => {
  const t = await track();
  storage();
  await render(t.id);
  const r = await row("track_attempts");
  await pool.query("UPDATE text_tracks SET status='deleting' WHERE id=$1", [
    t.id,
  ]);
  await processTrackCleanup({
    data: { trackId: t.id, generation: 1 },
  } as JobWithMetadata<{ trackId: string; generation: number }>);
  await pool.query(
    "UPDATE track_attempts SET next_cleanup_at=now() WHERE token=$1",
    [r.token],
  );
  await reconcileTracks();
  expect((await row("track_attempts")).cleaned_at).toEqual(expect.any(String));
  await prune();
  expect(await exists(families[0], r.token)).toBe(true);
  await pool.query(
    "UPDATE track_attempts SET writer_finished_at=$2,cleaned_at=$2 WHERE token=$1",
    [r.token, old],
  );
  await prune();
  expect(await exists(families[0], r.token)).toBe(false);
  expect(
    (await pool.query("SELECT status FROM text_tracks WHERE id=$1", [t.id]))
      .rows[0].status,
  ).toBe("deleted");
});
it("retires an acknowledged presentation after aggregate asset cleanup and a later sweep", async () => {
  const id = await asset();
  storage();
  await ensureAudioPresentation(
    (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0],
    new AbortController().signal,
  );
  const r = await row("audio_presentation_attempts");
  await pool.query(
    "UPDATE assets SET status='deleting',generation=2 WHERE id=$1",
    [id],
  );
  await processCleanup({
    data: { assetId: id, generation: 2 },
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  await pool.query(
    "UPDATE audio_presentation_attempts SET next_cleanup_at=now() WHERE token=$1",
    [r.token],
  );
  await reconcileAudioPresentations();
  expect((await row("audio_presentation_attempts")).cleaned_at).toEqual(
    expect.any(String),
  );
  await pool.query(
    "UPDATE audio_presentation_attempts SET writer_finished_at=$2,cleaned_at=$2 WHERE token=$1",
    [r.token, old],
  );
  await prune();
  expect(await exists(families[1], r.token)).toBe(false);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("deleted");
});
it("keeps an imported caption writer uncertain when the original PUT retried", async () => {
  const t = await track("text", "url");
  storage({ perPut: [2, 1] });
  await render(t.id);
  const r = await row("track_attempts");
  expect(r.writer_finished_at).toBeNull();
  expect(objects.get(r.output_prefix + "/original")?.toString()).toBe(captions);
  expect(
    (await pool.query("SELECT status FROM text_tracks WHERE id=$1", [t.id]))
      .rows[0].status,
  ).toBe("ready");
});
it("keeps partial caption import unknown and retains its accepted original", async () => {
  const t = await track("text", "url");
  storage({ failPutAt: 2 });
  await expect(render(t.id)).rejects.toThrow("Uncertain storage write");
  const r = await row("track_attempts");
  expect(r.writer_finished_at).toBeNull();
  expect(objects.get(r.output_prefix + "/original")?.toString()).toBe(captions);
});
it("aggregates every alternate-audio PUT separately from the shared presentation", async () => {
  const t = await track("audio");
  storage({ perPut: [2, 1, 1, 1, 1] });
  await render(t.id);
  expect((await row("track_attempts")).writer_finished_at).toBeNull();
  expect((await row("audio_presentation_attempts")).writer_finished_at).toEqual(
    expect.any(String),
  );
});
it("keeps a retried shared presentation unknown without discarding its published output", async () => {
  const id = await asset();
  storage({ perPut: [2, 1] });
  await ensureAudioPresentation(
    (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0],
    new AbortController().signal,
  );
  const r = await row("audio_presentation_attempts");
  expect(r.writer_finished_at).toBeNull();
  expect(objects.has(r.output_prefix + "/audio/index.m3u8")).toBe(true);
});
it("keeps a partial shared presentation uncertain after a failed second PUT", async () => {
  const id = await asset();
  storage({ failPutAt: 2 });
  await expect(
    ensureAudioPresentation(
      (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0],
      new AbortController().signal,
    ),
  ).rejects.toThrow("Uncertain storage write");
  expect(
    (await row("audio_presentation_attempts")).writer_finished_at,
  ).toBeNull();
});
it.each(["caption", "presentation"])(
  "preserves %s writer completion if cancellation cleanup fails",
  async (kind) => {
    const t =
      kind === "caption" ? await track() : { id: "", assetId: await asset() };
    storage({
      failDelete: true,
      afterPut: async () => {
        await pool.query("UPDATE assets SET status='deleting' WHERE id=$1", [
          t.assetId,
        ]);
      },
    });
    if (kind === "caption")
      await expect(render(t.id)).rejects.toThrow("Cleanup unavailable");
    else
      await expect(
        ensureAudioPresentation(
          (await pool.query("SELECT * FROM assets WHERE id=$1", [t.assetId]))
            .rows[0],
          new AbortController().signal,
        ),
      ).rejects.toThrow("Cleanup unavailable");
    const r = await row(
      kind === "caption" ? "track_attempts" : "audio_presentation_attempts",
    );
    expect(r.writer_finished_at).toEqual(expect.any(String));
    expect(r.cleaned_at).toBeNull();
  },
);
it("does not credit a presentation sweep selected before concurrent writer completion", async () => {
  const f = families[1],
    r = await retained(f, { writer: null, cleaned: null });
  vi.spyOn(s3, "send").mockImplementation(async (command: unknown) => {
    if (!(command instanceof ListObjectsV2Command))
      throw Error("Unexpected storage operation");
    await pool.query(
      "UPDATE audio_presentation_attempts SET writer_finished_at=clock_timestamp() WHERE token=$1",
      [r.token],
    );
    return { Contents: [], IsTruncated: false } as never;
  });
  await reconcileAudioPresentations();
  expect((await row(f.table)).writer_finished_at).toEqual(expect.any(String));
  expect((await row(f.table)).cleaned_at).toBeNull();
});
it("preserves a presentation generation newer than its owning asset", async () => {
  const f = families[1],
    r = await retained(f, { generation: 2 });
  await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [r.assetId]);
  await prune();
  expect(await exists(f, r.token)).toBe(true);
});
it("migration invents neither historical generation nor completion and reruns preserve real markers", async () => {
  const rows = await Promise.all(
    families.map((f) =>
      retained(f, { generation: null, writer: null, cleaned: null }),
    ),
  );
  for (const f of families)
    await pool.query(
      `ALTER TABLE ${f.table} DROP COLUMN ${f.generation} CASCADE; ALTER TABLE ${f.table} DROP COLUMN writer_finished_at CASCADE; ALTER TABLE ${f.table} DROP COLUMN cleaned_at CASCADE`,
    );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  for (const f of families)
    expect(await row(f.table)).toMatchObject({
      [f.generation]: null,
      writer_finished_at: null,
      cleaned_at: null,
    });
  for (const [i, f] of families.entries())
    await pool.query(
      `UPDATE ${f.table} SET ${f.generation}=1,writer_finished_at=$2,cleaned_at=$2 WHERE token=$1`,
      [rows[i].token, old],
    );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  for (const [i, f] of families.entries())
    expect(
      (
        await pool.query(
          `SELECT ${f.generation},writer_finished_at,cleaned_at FROM ${f.table} WHERE token=$1`,
          [rows[i].token],
        )
      ).rows[0],
    ).toEqual({ [f.generation]: 1, writer_finished_at: old, cleaned_at: old });
});
it("rolls back earlier attempt and event retirement if the last family fails", async () => {
  const t = await retained(families[0]),
    p = await retained(families[1]);
  await pool.query(
    "INSERT INTO asset_events(asset_id,generation,type,created_at) VALUES($1,1,'ready',$2)",
    [t.assetId, old],
  );
  await pool.query(
    "CREATE FUNCTION fail_presentation_retirement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Presentation retirement fixture'; END $$; CREATE TRIGGER fail_presentation_retirement BEFORE DELETE ON audio_presentation_attempts FOR EACH ROW EXECUTE FUNCTION fail_presentation_retirement()",
  );
  try {
    await expect(prune()).rejects.toThrow("Presentation retirement fixture");
    expect(await exists(families[0], t.token)).toBe(true);
    expect(await exists(families[1], p.token)).toBe(true);
    expect(
      (await pool.query("SELECT count(*)::int n FROM asset_events")).rows[0].n,
    ).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER fail_presentation_retirement ON audio_presentation_attempts; DROP FUNCTION fail_presentation_retirement()",
    );
  }
});
it.each(["text", "audio"])(
  "preserves native %s reservation identity and unknown writer completion",
  async (kind) => {
    const id = await asset(),
      idem = randomUUID();
    if (kind === "audio")
      await pool.query(
        `UPDATE assets SET media_tracks='[{"type":"audio","primary":true,"name":"Default"}]' WHERE id=$1`,
        [id],
      );
    const reserve = () =>
      kind === "text"
        ? reserveTextUpload(
            tenant,
            id,
            {
              filename: "fixture.vtt",
              sizeBytes: captions.length,
              contentType: "text/vtt",
              fingerprint: "fixture",
              text_type: "subtitles",
              language_code: "en",
              name: "Captions",
            },
            idem,
          )
        : reserveAudioUpload(
            tenant,
            id,
            {
              filename: "fixture.wav",
              sizeBytes: 10,
              contentType: "audio/wav",
              fingerprint: "fixture",
              language_code: "es",
              name: "Audio",
            },
            idem,
          );
    const first = await reserve(),
      again = await reserve();
    expect(again.id).toBe(first.id);
    expect(await row("track_attempts")).toMatchObject({
      generation: null,
      writer_finished_at: null,
      cleaned_at: null,
    });
    await prune();
    expect(
      (await pool.query("SELECT count(*)::int n FROM track_attempts")).rows[0]
        .n,
    ).toBe(1);
  },
);
it("preserves published captions after a lost publication acknowledgement", async () => {
  const t = await track();
  storage();
  fixture.lostPublication = true;
  await render(t.id);
  const r = await row("track_attempts");
  expect(r.writer_finished_at).toEqual(expect.any(String));
  expect(objects.has(r.output_prefix + "/track.vtt")).toBe(true);
  expect(
    (
      await pool.query(
        "SELECT status,output_prefix FROM text_tracks WHERE id=$1",
        [t.id],
      )
    ).rows[0],
  ).toEqual({ status: "ready", output_prefix: r.output_prefix });
});
it("preserves a published presentation after a lost publication acknowledgement", async () => {
  const id = await asset();
  storage();
  fixture.lostPublication = true;
  await expect(
    ensureAudioPresentation(
      (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0],
      new AbortController().signal,
    ),
  ).rejects.toThrow("Lost publication acknowledgement");
  const r = await row("audio_presentation_attempts");
  expect(r.writer_finished_at).toEqual(expect.any(String));
  expect(objects.has(r.output_prefix + "/audio/index.m3u8")).toBe(true);
  expect(
    (
      await pool.query(
        "SELECT status,output_prefix FROM audio_presentations WHERE asset_id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({ status: "ready", output_prefix: r.output_prefix });
});
