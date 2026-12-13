import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { openAsBlob } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orilla, type TrackUploadSession } from "../packages/sdk/src/index.js";
const database = "audio_sdk_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL,
  tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  assets: string[] = [];
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  sdk: Orilla,
  dir: string,
  created = false,
  wav: Buffer,
  output: Awaited<
    ReturnType<
      typeof import("../packages/media/processing/encode.js").encodeVideo
    >
  >;
const metadata = {
  filename: "es.wav",
  contentType: "audio/wav",
  language_code: "es",
  name: "Español",
};
const basic = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
async function parent() {
  const id = randomUUID();
  assets.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed,media_tracks) VALUES($1,$2,$3,'SDK audio','video.mp4','ready','fixture/source',1,$4,$5,$6,2,true,$7)",
    [
      id,
      tenant,
      randomUUID(),
      `assets/${id}/hls`,
      JSON.stringify(output.files),
      JSON.stringify(output.variants),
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
  for (const file of output.files)
    await uploadFile(`assets/${id}/hls/${file}`, join(output.directory, file));
  return id;
}
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? runtime.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? runtime.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Audio SDK'),($2,'Foreign')",
    [tenant, foreign],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write"],
    ],
  );
  const { runMediaProcess, encodeVideo } = await import(
      "../packages/media/processing/encode.js"
    ),
    { config } = await import("../packages/core/infrastructure/config.js");
  dir = await mkdtemp(join(tmpdir(), "orilla-audio-sdk-"));
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=size=320x180:rate=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "aac",
    join(dir, "video.mp4"),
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
    "2",
    "-c:a",
    "pcm_s16le",
    join(dir, "es.wav"),
  ]);
  wav = await readFile(join(dir, "es.wav"));
  output = await encodeVideo(join(dir, "video.mp4"), join(dir, "hls"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  sdk = new Orilla({
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenId: token,
    tokenSecret: secret,
  });
}, 30000);
afterAll(async () => {
  try {
    await app?.close();
    if (pool) {
      const { abortTrackMultipart } = await import(
          "../packages/core/assets/track-uploads.js"
        ),
        { deletePrefix } = await import(
          "../packages/core/infrastructure/storage.js"
        );
      for (const row of (
        await pool.query(
          "SELECT id FROM text_tracks WHERE asset_id=ANY($1::uuid[])",
          [assets],
        )
      ).rows)
        await abortTrackMultipart(row.id);
      for (const id of assets) await deletePrefix(`assets/${id}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
it("enforces Basic scope/tenant and preserves native audio response", async () => {
  const assetId = await parent(),
    body = {
      ...metadata,
      sizeBytes: wav.length,
      fingerprint: createHash("sha256").update(wav).digest("hex"),
    },
    key = randomUUID();
  const response = await app.inject({
    method: "POST",
    url: `/video/v1/assets/${assetId}/audio-uploads`,
    headers: { ...basic, "idempotency-key": key },
    payload: body,
  });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().data).toMatchObject({
    assetId,
    trackType: "audio",
    status: "uploading",
  });
  expect(
    (await sdk.trackUploads.createAudio(assetId, body, { idempotencyKey: key }))
      .uploadId,
  ).toBe(response.json().data.uploadId);
  await pool.query(
    "UPDATE access_tokens SET scopes=ARRAY['video:read'] WHERE id=$1",
    [token],
  );
  await expect(
    sdk.trackUploads.createAudio(
      assetId,
      { ...body, name: "Other" },
      { idempotencyKey: randomUUID() },
    ),
  ).rejects.toMatchObject({ status: 403 });
  await pool.query(
    "UPDATE access_tokens SET scopes=ARRAY['video:read','video:write'],tenant_id=$2 WHERE id=$1",
    [token, foreign],
  );
  await expect(
    sdk.trackUploads.createAudio(assetId, body, {
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 404 });
  await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
    token,
    tenant,
  ]);
  const native = await app.inject({
    method: "POST",
    url: `/v1/assets/${await parent()}/audio-uploads`,
    headers: {
      authorization: "Bearer " + secret,
      "idempotency-key": randomUUID(),
    },
    payload: body,
  });
  expect(native.statusCode, native.body).toBe(201);
  expect(native.json().data).toBeUndefined();
  expect(native.json().trackId).toBeTruthy();
});
it("resumes two real S3 parts, records one receipt and publishes FFmpeg audio while parent remains ready", async () => {
  const assetId = await parent(),
    { config } = await import("../packages/core/infrastructure/config.js");
  const padding = Buffer.alloc(config.partSize + 128),
    header = Buffer.alloc(8);
  header.write("JUNK");
  header.writeUInt32LE(padding.length, 4);
  const source = Buffer.concat([wav, header, padding]);
  source.writeUInt32LE(source.length - 8, 4);
  let session!: TrackUploadSession,
    puts = 0;
  const controller = new AbortController(),
    progress: number[] = [];
  const storage: typeof fetch = async (url, options) => {
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
    expect(options?.credentials).toBe("omit");
    if (options?.method === "PUT") puts++;
    return fetch(url, options);
  };
  await expect(
    sdk.trackUploads.uploadAudio(assetId, source, metadata, {
      idempotencyKey: randomUUID(),
      fetch: storage,
      signal: controller.signal,
      onSession: (s) => {
        session = s;
      },
      onProgress: (n) => {
        if (n === config.partSize) controller.abort();
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(puts).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM track_ingest_receipts WHERE track_id=$1",
        [session.trackId],
      )
    ).rowCount,
  ).toBe(0);
  const changed = Buffer.from(source);
  changed[config.partSize / 2] = 1;
  await expect(
    sdk.trackUploads.resumeAudio(session.uploadId, changed, {
      filename: metadata.filename,
      fetch: storage,
    }),
  ).rejects.toThrow(/original|match/);
  expect(puts).toBe(1);
  expect(
    await sdk.trackUploads.resumeAudio(session.uploadId, new Blob([source]), {
      filename: metadata.filename,
      fetch: storage,
      onProgress: (n) => {
        progress.push(n);
      },
    }),
  ).toEqual({ assetId, trackId: session.trackId, status: "completed" });
  expect(puts).toBe(2);
  expect(progress).toEqual([0, config.partSize, source.length]);
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { GetObjectCommand } = await import("@aws-sdk/client-s3");
  expect(
    Buffer.compare(
      Buffer.from(
        await (
          await s3.send(
            new GetObjectCommand({ Bucket: config.bucket, Key: session.key }),
          )
        ).Body!.transformToByteArray(),
      ),
      source,
    ),
  ).toBe(0);
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack({
    data: { trackId: session.trackId, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as any);
  expect(
    (
      await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
        session.trackId,
      ])
    ).rows[0].status,
  ).toBe("ready");
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [assetId]))
      .rows[0].status,
  ).toBe("ready");
  expect(
    (
      await pool.query(
        "SELECT accepted_bytes FROM track_ingest_receipts WHERE track_id=$1",
        [session.trackId],
      )
    ).rows,
  ).toEqual([{ accepted_bytes: String(source.length) }]);
});
it("heals lost S3 completion acknowledgement with a file-backed Blob and replays the same reservation", async () => {
  const assetId = await parent(),
    key = randomUUID();
  let session!: TrackUploadSession,
    puts = 0;
  const storage: typeof fetch = async (url, options) => {
    if (options?.method === "PUT") puts++;
    const r = await fetch(url, options);
    if (options?.method === "POST") {
      expect(r.ok).toBe(true);
      await r.body?.cancel();
      throw Error("Lost S3 ACK");
    }
    return r;
  };
  const blob = await openAsBlob(join(dir, "es.wav"));
  await expect(
    sdk.trackUploads.uploadAudio(assetId, blob, metadata, {
      idempotencyKey: key,
      fetch: storage,
      onSession: (s) => {
        session = s;
      },
    }),
  ).rejects.toThrow("Lost S3 ACK");
  expect(puts).toBe(1);
  const result = await sdk.trackUploads.resumeAudio(
    session.uploadId,
    await openAsBlob(join(dir, "es.wav")),
    { filename: metadata.filename, fetch: storage },
  );
  expect(result.status).toBe("completed");
  expect(
    await sdk.trackUploads.uploadAudio(assetId, wav, metadata, {
      idempotencyKey: key,
      fetch: storage,
    }),
  ).toEqual(result);
  expect(puts).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM track_ingest_receipts WHERE track_id=$1",
        [session.trackId],
      )
    ).rowCount,
  ).toBe(1);
});

it("fails a modified file-backed Blob without accepting a different source", async () => {
  const assetId = await parent(),
    path = join(dir, "changed.wav");
  await writeFile(path, wav);
  const blob = await openAsBlob(path);
  let session!: TrackUploadSession;
  await expect(
    sdk.trackUploads.uploadAudio(assetId, blob, metadata, {
      idempotencyKey: randomUUID(),
      onSession: async (s) => {
        session = s;
        await writeFile(path, Buffer.concat([wav, Buffer.from([1])]));
      },
    }),
  ).rejects.toThrow();
  expect(
    (
      await pool.query(
        "SELECT 1 FROM track_ingest_receipts WHERE track_id=$1",
        [session.trackId],
      )
    ).rowCount,
  ).toBe(0);
  expect((await sdk.trackUploads.retrieve(session.uploadId)).status).toBe(
    "uploading",
  );
});
