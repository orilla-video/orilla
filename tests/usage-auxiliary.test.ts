import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool, Client } from "pg";
import { randomUUID, createHash } from "node:crypto";
import {
  readFile,
  mkdtemp,
  rm,
  copyFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import { Orilla } from "../packages/sdk/src/index.js";
import { parseCsv } from "./helpers/parse-csv.js";
const fault = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/audio/alternate-audio.js", async (original) => {
  const actual =
    await original<
      typeof import("../packages/media/audio/alternate-audio.js")
    >();
  return {
    ...actual,
    encodeAlternateAudio: (
      ...args: Parameters<typeof actual.encodeAlternateAudio>
    ) => {
      if (fault.encode) throw new Error("transient auxiliary encoder");
      return actual.encodeAlternateAudio(...args);
    },
  };
});
const database = "auxiliary_usage_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  owned: string[] = [];
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  dir: string,
  sdk: Orilla,
  created = false,
  videoOutput: Awaited<
    ReturnType<
      typeof import("../packages/media/processing/encode.js").encodeVideo
    >
  >;
const auth = {
    authorization:
      "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
  },
  native = { authorization: "Bearer " + secret };
const job = (id: string) =>
  ({
    data: { trackId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ trackId: string; generation: number }>;
const receipts = async (id: string) =>
  (
    await pool.query("SELECT * FROM track_ingest_receipts WHERE track_id=$1", [
      id,
    ])
  ).rows;
const trackRow = async (id: string) =>
  (await pool.query("SELECT * FROM text_tracks WHERE id=$1", [id])).rows[0];
const usage = async (id: string) =>
  (await sdk.usage.retrieve({ assetId: id })).data.auxiliary_ingest;
async function parent() {
  const id = randomUUID();
  owned.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,output_prefix,output_files,variants,media_tracks,mux_managed) VALUES($1,$2,$3,'Fuentes auxiliares','fixture.mp4','ready',$4,1,2,$5,$6,$7,$8,true)",
    [
      id,
      tenant,
      randomUUID(),
      `assets/${id}/source`,
      `assets/${id}/hls`,
      JSON.stringify(videoOutput.files),
      JSON.stringify(videoOutput.variants),
      JSON.stringify([
        {
          id: randomUUID(),
          type: "audio",
          primary: true,
          status: "ready",
          name: "English",
          language_code: "en",
          max_channels: 1,
          duration: 2,
        },
      ]),
    ],
  );
  const { uploadFile } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  await uploadFile(`assets/${id}/source`, join(dir, "video.mp4"));
  for (const file of videoOutput.files)
    await uploadFile(
      `assets/${id}/hls/${file}`,
      join(videoOutput.directory, file),
    );
  return id;
}
async function track(asset: string, type: "audio" | "text", name: string) {
  const { createTextTrack } = await import(
    "../apps/api/src/modules/tracks/track-service.js"
  );
  return (
    await createTextTrack(tenant, asset, {
      url: "https://example.com/source?private-capability",
      language_code: "es",
      name,
      ...(type === "text"
        ? { type: "text" as const, text_type: "subtitles" as const }
        : { type: "audio" as const }),
    })
  ).id as string;
}
async function audio(_url: string, path: string) {
  await copyFile(join(dir, "audio.wav"), path);
  return (await stat(path)).size;
}
const captions = Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHola\n");
const text = async (_url: string, path: string) => {
  await writeFile(path, captions);
  return captions.length;
};
beforeAll(async () => {
  const local = JSON.parse(await readFile(".local/runtime.json", "utf8")),
    root = previous ?? local.DATABASE_URL;
  admin = new Pool({ connectionString: root, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(root);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Orilla({ baseURL: origin, tokenId: token, tokenSecret: secret });
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Auxiliary usage fixture'),($2,'Other auxiliary fixture')",
    [tenant, other],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write"],
    ],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  dir = await mkdtemp(join(tmpdir(), "orilla-auxiliary-usage-"));
  const { config } = await import("../packages/core/infrastructure/config.js"),
    { runMediaProcess, encodeVideo } = await import(
      "../packages/media/processing/encode.js"
    );
  const video = join(dir, "video.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    video,
  ]);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:sample_rate=48000",
    "-t",
    "1.25",
    join(dir, "audio.wav"),
  ]);
  videoOutput = await encodeVideo(video, join(dir, "hls"));
});
afterAll(async () => {
  try {
    await app?.close();
    if (pool) {
      const { abortTrackMultipart } = await import(
        "../packages/core/assets/track-uploads.js"
      );
      for (const t of (
        await pool.query(
          "SELECT id FROM text_tracks WHERE asset_id=ANY($1::uuid[])",
          [owned],
        )
      ).rows)
        await abortTrackMultipart(t.id);
      const { deletePrefix } = await import(
        "../packages/core/infrastructure/storage.js"
      );
      for (const id of owned) await deletePrefix(`assets/${id}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("reports auxiliary legacy coverage without inventing accepted sources or duration", async () => {
  const id = await parent();
  await track(id, "text", "Legacy");
  expect(await usage(id)).toEqual({
    accepted_bytes: "0",
    accepted_sources: 0,
    audio_sources: 0,
    text_sources: 0,
    known_audio_duration_ms: null,
    known_audio_duration_sources: 0,
    unknown_audio_duration_sources: 0,
    tracks_without_history: 1,
  });
});
it("records verified native audio completion atomically once and measures original audio rather than padding", async () => {
  const id = await parent(),
    bytes = await readFile(join(dir, "audio.wav"));
  const r = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/audio-uploads`,
    headers: { ...native, "idempotency-key": randomUUID() },
    payload: {
      filename: "audio.wav",
      sizeBytes: bytes.length,
      contentType: "audio/wav",
      fingerprint: "a".repeat(64),
      language_code: "es",
      name: "Subido",
    },
  });
  expect(r.statusCode).toBe(201);
  const u = r.json(),
    { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { PutObjectCommand } = await import("@aws-sdk/client-s3");
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: u.key,
      Body: bytes,
      Metadata: { upload: u.uploadId },
    }),
  );
  await pool.query(
    "CREATE FUNCTION fail_auxiliary_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'auxiliary unavailable'; END $$; CREATE TRIGGER fail_auxiliary_receipt BEFORE INSERT ON track_ingest_receipts FOR EACH ROW EXECUTE FUNCTION fail_auxiliary_receipt()",
  );
  const complete = () =>
    app.inject({
      method: "POST",
      url: `/v1/uploads/${u.uploadId}/complete`,
      headers: native,
    });
  try {
    expect((await complete()).statusCode).toBe(500);
    expect(
      (await pool.query("SELECT status FROM uploads WHERE id=$1", [u.uploadId]))
        .rows[0].status,
    ).toBe("uploading");
    expect((await trackRow(u.trackId)).source_ingested_at).toBeNull();
  } finally {
    await pool.query(
      "DROP TRIGGER fail_auxiliary_receipt ON track_ingest_receipts; DROP FUNCTION fail_auxiliary_receipt()",
    );
  }
  expect((await complete()).statusCode).toBe(202);
  expect((await complete()).statusCode).toBe(202);
  expect(await receipts(u.trackId)).toMatchObject([
    { kind: "upload", accepted_bytes: String(bytes.length), duration_ms: null },
  ]);
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(u.trackId));
  expect((await trackRow(u.trackId)).duration).toBe(2);
  expect(await receipts(u.trackId)).toMatchObject([{ duration_ms: "1250" }]);
});
it("accepts raw URL sources before encode/validation, reuses retries and separates text from unknown audio", async () => {
  const id = await parent(),
    a = await track(id, "audio", "URL"),
    { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  let calls = 0;
  const ingest = async (url: string, path: string) => {
    calls++;
    return audio(url, path);
  };
  fault.encode = true;
  try {
    await expect(processTrack(job(a), ingest)).rejects.toThrow(
      "transient auxiliary encoder",
    );
    expect(await receipts(a)).toMatchObject([
      { kind: "url_import", duration_ms: null },
    ]);
  } finally {
    fault.encode = false;
  }
  await processTrack(job(a), ingest);
  expect(calls).toBe(1);
  expect(await receipts(a)).toMatchObject([{ duration_ms: "1250" }]);
  const t = await track(id, "text", "Subtítulos");
  await processTrack(job(t), text);
  const badAudio = await track(id, "audio", "Inválido");
  await processTrack(job(badAudio), async (_url, path) => {
    await writeFile(path, "bad audio");
    return 9;
  });
  const badText = await track(id, "text", "Texto inválido");
  await processTrack(job(badText), async (_url, path) => {
    await writeFile(path, "bad captions");
    return 12;
  });
  expect((await trackRow(badAudio)).status).toBe("errored");
  expect((await trackRow(badText)).status).toBe("errored");
  expect(await usage(id)).toMatchObject({
    accepted_sources: 4,
    audio_sources: 2,
    text_sources: 2,
    known_audio_duration_ms: "1250",
    known_audio_duration_sources: 1,
    unknown_audio_duration_sources: 1,
    tracks_without_history: 0,
  });
  expect(await receipts(t)).toMatchObject([
    { duration_ms: null, accepted_bytes: String(captions.length) },
  ]);
  expect(JSON.stringify(await receipts(a))).not.toContain("private-capability");
});
it("fences parent generation and stale track ownership before source acceptance", async () => {
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  for (const staleParent of [true, false]) {
    const id = await parent(),
      t = await track(id, "text", "Superseded");
    await processTrack(job(t), async (url, path) => {
      await text(url, path);
      if (staleParent)
        await pool.query(
          "UPDATE assets SET generation=2,status='deleting' WHERE id=$1",
          [id],
        );
      else
        await pool.query(
          "UPDATE text_tracks SET processing_token=$2 WHERE id=$1",
          [t, randomUUID()],
        );
      return captions.length;
    });
    expect(await receipts(t)).toHaveLength(0);
    expect((await trackRow(t)).source_ingested_at).toBeNull();
  }
});
it("keeps adopted raw sources and receipts across lost source and ready COMMIT acknowledgements", async () => {
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  for (const ready of [false, true]) {
    const id = await parent(),
      t = await track(id, "audio", "ACK"),
      real = Client.prototype.query;
    let armed = false,
      lost = false,
      calls = 0;
    const spy = vi
      .spyOn(Client.prototype, "query")
      .mockImplementation(function (this: Client, ...args: any[]) {
        const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
        if (
          typeof sql === "string" &&
          args[1]?.[0] === t &&
          sql.includes(
            ready
              ? "UPDATE text_tracks SET status='ready'"
              : "UPDATE text_tracks SET source_key=",
          )
        )
          armed = true;
        const result = (real as Function).apply(this, args);
        if (sql === "COMMIT" && armed && !lost) {
          lost = true;
          armed = false;
          return Promise.resolve(result).then(() => {
            throw new Error("auxiliary COMMIT acknowledgement lost");
          });
        }
        return result;
      } as typeof Client.prototype.query);
    const ingest = async (url: string, path: string) => {
      calls++;
      return audio(url, path);
    };
    try {
      if (ready) await processTrack(job(t), ingest);
      else
        await expect(processTrack(job(t), ingest)).rejects.toThrow(
          "acknowledgement lost",
        );
    } finally {
      spy.mockRestore();
    }
    expect(lost).toBe(true);
    const raw = join(dir, randomUUID() + ".wav"),
      { downloadObject } = await import(
        "../packages/core/infrastructure/storage.js"
      );
    await downloadObject((await trackRow(t)).source_key, raw);
    expect(await readFile(raw)).toEqual(await readFile(join(dir, "audio.wav")));
    await processTrack(job(t), ingest);
    expect(calls).toBe(1);
    expect(await receipts(t)).toMatchObject([{ duration_ms: "1250" }]);
  }
});
it("excludes copied internal audio and text after publication but counts a new external input on a clip", async () => {
  const id = await parent(),
    a = await track(id, "audio", "Heredado"),
    t = await track(id, "text", "Texto heredado"),
    { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(a), audio);
  await processTrack(job(t), text);
  const { createClippedAsset } = await import(
      "../apps/api/src/modules/assets/clip-service.js"
    ),
    child = await createClippedAsset(
      tenant,
      `mux://assets/${id}`,
      { start_time: 0, end_time: 1 },
      {},
    );
  owned.push(child.id);
  const { processEncoding } = await import("../apps/worker/src/index.js");
  await processEncoding({
    data: { assetId: child.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  for (const r of (
    await pool.query("SELECT id FROM text_tracks WHERE asset_id=$1", [child.id])
  ).rows)
    await processTrack(job(r.id));
  expect(await usage(child.id)).toMatchObject({
    accepted_sources: 0,
    tracks_without_history: 0,
  });
  const extra = await track(child.id, "text", "Externo nuevo");
  await processTrack(job(extra), text);
  expect(await usage(child.id)).toMatchObject({
    accepted_sources: 1,
    text_sources: 1,
    audio_sources: 0,
    tracks_without_history: 0,
  });
});
it("retains deleted exact receipts, source cohorts, independent coverage and versioned CSV contracts", async () => {
  const id = await parent(),
    t = await track(id, "audio", "Exacto"),
    { recordAuxiliaryIngest, measureAuxiliaryIngest } = await import(
      "../packages/core/usage/usage-auxiliary.js"
    );
  await pool.query(
    "UPDATE text_tracks SET source_key='private/source',source_url=NULL,source_ingested_at=now()-interval '2 days',source_size=9007199254740993,source_kind='url_import',is_internal_source=false WHERE id=$1",
    [t],
  );
  expect(await recordAuxiliaryIngest(pool, t, 1)).toBe(true);
  await pool.query("UPDATE text_tracks SET status='ready' WHERE id=$1", [t]);
  expect(await measureAuxiliaryIngest(pool, t, 1, 1.25)).toBe(true);
  expect(await measureAuxiliaryIngest(pool, t, 1, 8)).toBe(false);
  expect(await usage(id)).toMatchObject({
    accepted_sources: 0,
    tracks_without_history: 0,
  });
  await pool.query("DELETE FROM assets WHERE id=$1", [id]);
  await pool.query("DELETE FROM video_storage_usage WHERE asset_id=$1", [id]);
  const result = await sdk.usage.retrieve({
    assetId: id,
    timeframe: ["7:days"],
  });
  expect(result.data.assets[0]).toMatchObject({
    title: "Fuentes auxiliares",
    status: "deleted",
    auxiliary_ingest: {
      accepted_bytes: "9007199254740993",
      known_audio_duration_ms: "1250",
    },
  });
  const csv = await sdk.usage.exportCSV({
      assetId: id,
      timeframe: ["7:days"],
      schema: "v3",
    }),
    [header, summary] = parseCsv(csv.replace(/^\uFEFF/, ""));
  expect(header).toHaveLength(42);
  expect(summary[header.indexOf("schema_version")]).toBe("orilla.usage.csv.v3");
  expect(summary[header.indexOf("auxiliary_ingest_accepted_bytes")]).toBe(
    "9007199254740993",
  );
  for (const [schema, size] of [
    ["v1", 28],
    ["v2", 34],
  ] as const)
    expect(
      parseCsv(
        (await sdk.usage.exportCSV({ assetId: id, schema })).replace(
          /^\uFEFF/,
          "",
        ),
      )[0],
    ).toHaveLength(size);
  const r = await app.inject({
    url: "/video/v1/usage/export.csv?schema=v4",
    headers: auth,
  });
  expect(r.statusCode).toBe(400);
});
it("prunes bounded unlocked receipts, rejects expired recreation and isolates tenant history", async () => {
  const { recordAuxiliaryIngest, pruneAuxiliaryIngest } = await import(
      "../packages/core/usage/usage-auxiliary.js"
    ),
    id = await parent(),
    t = await track(id, "text", "Caducado");
  await pool.query(
    "UPDATE text_tracks SET source_key='private/source',source_url=NULL,source_ingested_at=now()-interval '91 days',source_size=1,source_kind='url_import',is_internal_source=false WHERE id=$1",
    [t],
  );
  expect(await recordAuxiliaryIngest(pool, t, 1)).toBe(false);
  const foreign = randomUUID();
  await pool.query(
    "INSERT INTO track_ingest_receipts(track_id,asset_id,tenant_id,generation,track_type,kind,title,accepted_bytes,accepted_at) VALUES($1,$2,$3,1,'text','upload','Foreign',999,now())",
    [randomUUID(), foreign, other],
  );
  expect(await usage(foreign)).toMatchObject({ accepted_sources: 0 });
  await pool.query(
    "INSERT INTO track_ingest_receipts(track_id,asset_id,tenant_id,generation,track_type,kind,title,accepted_bytes,accepted_at) SELECT gen_random_uuid(),gen_random_uuid(),$1,1,'text','url_import','Old',1,now()-interval '91 days' FROM generate_series(1,1002)",
    [other],
  );
  const lock = await pool.connect();
  await lock.query("BEGIN");
  const locked = (
    await lock.query(
      "SELECT track_id FROM track_ingest_receipts WHERE tenant_id=$1 ORDER BY track_id LIMIT 1 FOR UPDATE",
      [other],
    )
  ).rows[0].track_id;
  try {
    expect(await pruneAuxiliaryIngest(pool)).toBe(1000);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM track_ingest_receipts WHERE track_id=$1",
          [locked],
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect(await pruneAuxiliaryIngest(pool)).toBe(2);
  await pool.query("DELETE FROM tenants WHERE id=$1", [other]);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM track_ingest_receipts WHERE tenant_id=$1",
        [other],
      )
    ).rowCount,
  ).toBe(0);
});

it("measures selected audio duration when an auxiliary AV container has longer video", async () => {
  const input = join(dir, "short-audio.mov"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    );
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=10:d=2",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:sample_rate=48000:duration=1.25",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "pcm_s16le",
    input,
  ]);
  const id = await parent(),
    t = await track(id, "audio", "AV corto"),
    { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(t), async (_url, path) => {
    await copyFile(input, path);
    return (await stat(path)).size;
  });
  expect((await trackRow(t)).status).toBe("ready");
  expect((await trackRow(t)).duration).toBe(2);
  expect(await receipts(t)).toMatchObject([{ duration_ms: "1250" }]);
});
