import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { JobWithMetadata } from "pg-boss";
import { Orilla } from "../packages/sdk/src/index.js";

const database = "text_uploads_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  secret = randomUUID();
const auth = { authorization: "Bearer " + secret },
  basic = {
    authorization:
      "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
  };
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  sdk: Orilla;
let created = false;
const owned: string[] = [];
const srt = Buffer.from(
  "1\n00:00:00,000 --> 00:00:01,250\nHola desde un archivo\n",
);
const vtt = Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nInicio\n");
const input = (size = srt.length) => ({
  filename: "spanish.srt",
  sizeBytes: size,
  contentType: "application/x-subrip",
  fingerprint: "a".repeat(64),
  text_type: "subtitles" as const,
  language_code: "es",
  name: "Español",
  closed_captions: true,
});
const create = (id: string, body: object = input(), key = randomUUID()) =>
  app.inject({
    method: "POST",
    url: `/v1/assets/${id}/text-uploads`,
    headers: { ...auth, "idempotency-key": key },
    payload: body,
  });
const job = (trackId: string) =>
  ({
    data: { trackId, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ trackId: string; generation: number }>;
const row = async (id: string) =>
  (await pool.query("SELECT * FROM text_tracks WHERE id=$1", [id])).rows[0];
const receipt = async (id: string) =>
  (
    await pool.query("SELECT * FROM track_ingest_receipts WHERE track_id=$1", [
      id,
    ])
  ).rows;
async function parent() {
  const id = randomUUID(),
    playback = randomUUID();
  owned.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,output_prefix,mux_managed) VALUES($1,$2,$3,'Texto local','fixture.mp4','ready','fixture/source',1,2,'fixture/hls',true)",
    [id, tenant, randomUUID()],
  );
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [playback, id],
  );
  return { id, playback };
}
async function raw(u: any, data = srt, metadata = u.uploadId) {
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { PutObjectCommand } = await import("@aws-sdk/client-s3");
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: u.key,
      Body: data,
      Metadata: { upload: metadata },
    }),
  );
}
async function multipart(u: any, data: Buffer) {
  const signed = await sdk.trackUploads.sign(u.uploadId, {
    method: "PUT",
    key: u.key,
    uploadId: u.s3UploadId,
    partNumber: 1,
  });
  const part = await fetch(signed.url, {
    method: "PUT",
    body: new Uint8Array(data),
    headers: { "content-length": String(data.length) },
  });
  expect(part.ok).toBe(true);
  const listing = await sdk.trackUploads.sign(u.uploadId, {
    method: "GET",
    key: u.key,
    uploadId: u.s3UploadId,
  });
  expect(await (await fetch(listing.url)).text()).toContain(
    part.headers.get("etag")!.replaceAll('"', ""),
  );
  const complete = await sdk.trackUploads.sign(u.uploadId, {
    method: "POST",
    key: u.key,
    uploadId: u.s3UploadId,
  });
  const response = await fetch(complete.url, {
    method: "POST",
    body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.get("etag")}</ETag></Part></CompleteMultipartUpload>`,
    headers: { "content-type": "application/xml" },
  });
  expect(response.ok).toBe(true);
}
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
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Text upload tests'),($2,'Foreign text upload tests')",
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
});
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
      for (const r of (
        await pool.query(
          "SELECT id FROM text_tracks WHERE asset_id=ANY($1::uuid[])",
          [owned],
        )
      ).rows)
        await abortTrackMultipart(r.id);
      for (const id of owned) await deletePrefix(`assets/${id}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database}`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("reserves one attached text source and exposes pending metadata without counting or scheduling early", async () => {
  const { id } = await parent(),
    key = randomUUID(),
    r = await create(id, input(), key);
  expect(r.statusCode).toBe(201);
  const u = r.json();
  expect(u).toMatchObject({
    assetId: id,
    filename: "spanish.srt",
    sizeBytes: srt.length,
    status: "uploading",
  });
  expect(u.trackId).toBeTruthy();
  expect((await create(id, input(), key)).json().uploadId).toBe(u.uploadId);
  expect((await create(id, { ...input(), name: "Otro" }, key)).statusCode).toBe(
    409,
  );
  expect(await row(u.trackId)).toMatchObject({
    track_type: "text",
    text_type: "subtitles",
    status: "preparing",
    source_url: null,
    is_internal_source: false,
    source_ingested_at: null,
  });
  expect(await receipt(u.trackId)).toHaveLength(0);
  expect(
    (
      await pool.query("SELECT 1 FROM track_outbox WHERE track_id=$1", [
        u.trackId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM assets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(owned.length);
  const list = await app.inject({
    url: `/v1/assets/${id}/tracks`,
    headers: auth,
  });
  expect(list.json().data[0]).toMatchObject({
    id: u.trackId,
    upload: {
      id: u.uploadId,
      filename: "spanish.srt",
      fingerprint: "a".repeat(64),
      sizeBytes: srt.length,
      status: "uploading",
    },
  });
});
it("uses owned SDK Basic transport, actual signed S3 multipart and independent text publication", async () => {
  const { id, playback } = await parent(),
    key = randomUUID(),
    u = await sdk.trackUploads.createText(id, input(), { idempotencyKey: key });
  expect(
    (await sdk.trackUploads.createText(id, input(), { idempotencyKey: key }))
      .uploadId,
  ).toBe(u.uploadId);
  expect((await sdk.trackUploads.prepare(u.uploadId)).s3UploadId).toBe(
    u.s3UploadId,
  );
  expect(await sdk.trackUploads.retrieve(u.uploadId)).toMatchObject({
    trackId: u.trackId,
    sizeBytes: srt.length,
  });
  const start = await sdk.trackUploads.sign(u.uploadId, {
    method: "POST",
    key: u.key,
  });
  expect(new URL(start.url).pathname).toBe(
    `/video/v1/track-uploads/${u.uploadId}/s3-create`,
  );
  const xml = await app.inject({
    method: "POST",
    url: new URL(start.url).pathname,
    headers: start.headers,
  });
  expect(xml.statusCode).toBe(200);
  expect(xml.headers["content-type"]).toContain("application/xml");
  expect(xml.body).toContain(u.s3UploadId);
  await multipart(u, srt);
  expect(await sdk.trackUploads.complete(u.uploadId)).toMatchObject({
    assetId: id,
    trackId: u.trackId,
    status: "completed",
  });
  await sdk.trackUploads.complete(u.uploadId);
  expect(await receipt(u.trackId)).toMatchObject([
    {
      track_type: "text",
      kind: "upload",
      accepted_bytes: String(srt.length),
      duration_ms: null,
    },
  ]);
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(u.trackId));
  expect((await row(u.trackId)).status).toBe("ready");
  const response = await app.inject(
    `/stream/${playback}/text/${u.trackId}.vtt`,
  );
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain("WEBVTT");
  expect(response.body).toContain("Hola desde un archivo");
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
  expect((await sdk.assets.retrieve(id)).tracks).toContainEqual(
    expect.objectContaining({
      id: u.trackId,
      text_type: "subtitles",
      closed_captions: true,
      status: "ready",
    }),
  );
});
it("recovers an omitted completion callback once and handles uploaded chapter text without audio duration", async () => {
  const { id } = await parent(),
    { closed_captions: _cc, ...file } = input(vtt.length),
    body = {
      ...file,
      filename: "chapters.vtt",
      text_type: "chapters" as const,
      name: "Capítulos",
    };
  const u = await sdk.trackUploads.createText(id, body, {
    idempotencyKey: randomUUID(),
  });
  await multipart(u, vtt);
  const { reconcileTrackUploads } = await import(
    "../apps/api/src/modules/uploads/audio-upload-outbox.js"
  );
  await reconcileTrackUploads();
  await reconcileTrackUploads();
  expect(await receipt(u.trackId)).toHaveLength(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(1);
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(u.trackId));
  expect(await row(u.trackId)).toMatchObject({
    status: "ready",
    text_type: "chapters",
    closed_captions: null,
  });
  expect(await receipt(u.trackId)).toMatchObject([
    { track_type: "text", duration_ms: null },
  ]);
  expect(
    (await sdk.usage.retrieve({ assetId: id })).data.auxiliary_ingest,
  ).toMatchObject({
    text_sources: 1,
    audio_sources: 0,
    unknown_audio_duration_sources: 0,
  });
});
it("validates raw fields, 5MiB bounds, language, chapters CC rules, names and parent readiness", async () => {
  const { id } = await parent();
  for (const patch of [
    { sizeBytes: 0 },
    { sizeBytes: 5242881 },
    { sizeBytes: "10" },
    { closed_captions: "false" },
    { filename: 123 },
    { name: 123 },
    { text_type: "chapters", closed_captions: false },
    { language_code: "not valid" },
    { name: 'bad"name' },
    { unexpected: true },
  ])
    expect(
      (await create(id, { ...input(), ...patch })).statusCode,
      JSON.stringify(patch),
    ).toBe(400);
  const r = await create(id);
  expect(r.statusCode).toBe(201);
  expect((await create(id)).statusCode).toBe(400);
  await pool.query("UPDATE assets SET status='processing' WHERE id=$1", [id]);
  expect((await create(id, { ...input(), name: "Otro" })).statusCode).toBe(400);
});
it("verifies S3 length/metadata and keeps malformed accepted captions independent from parent readiness", async () => {
  const { id } = await parent(),
    r = await create(id, input(3)),
    u = r.json(),
    complete = () =>
      app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers: auth,
      });
  expect((await complete()).statusCode).toBe(409);
  await raw(u, Buffer.from("bad"), "wrong");
  expect((await complete()).statusCode).toBe(422);
  expect(await receipt(u.trackId)).toHaveLength(0);
  await raw(u, Buffer.from("bad"));
  expect((await complete()).statusCode).toBe(202);
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(u.trackId));
  expect(await row(u.trackId)).toMatchObject({
    status: "errored",
    error_code: "INVALID_CAPTION_FILE",
  });
  expect(await receipt(u.trackId)).toMatchObject([
    { accepted_bytes: "3", duration_ms: null },
  ]);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
});
it("scopes Basic aliases to attached tracks and enforces token and tenant ownership", async () => {
  const { id } = await parent(),
    u = (await create(id)).json(),
    primary = randomUUID();
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,status) VALUES($1,$2,$3,$1::uuid::text,'test',$4,1,'uploading')",
    [primary, tenant, id, `assets/${id}/source`],
  );
  for (const [method, suffix, payload] of [
    ["GET", "", undefined],
    ["POST", "/prepare", undefined],
    [
      "POST",
      "/sign",
      { method: "PUT", key: u.key, uploadId: u.s3UploadId, partNumber: 1 },
    ],
    ["POST", "/complete", undefined],
    ["POST", "/s3-create", undefined],
    ["DELETE", "", undefined],
  ] as const)
    expect(
      (
        await app.inject({
          method,
          url: `/video/v1/track-uploads/${primary}${suffix}`,
          headers: basic,
          ...(payload ? { payload } : {}),
        })
      ).statusCode,
    ).toBe(404);
  await pool.query(
    "UPDATE access_tokens SET scopes=ARRAY['video:read'] WHERE id=$1",
    [token],
  );
  expect((await sdk.trackUploads.retrieve(u.uploadId)).trackId).toBe(u.trackId);
  await expect(sdk.trackUploads.cancel(u.uploadId)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    sdk.trackUploads.createText(
      id,
      { ...input(), name: "Read only" },
      { idempotencyKey: randomUUID() },
    ),
  ).rejects.toMatchObject({ status: 403 });
  await pool.query(
    "UPDATE access_tokens SET tenant_id=$2,scopes=ARRAY['video:read','video:write'] WHERE id=$1",
    [token, foreign],
  );
  await expect(sdk.trackUploads.retrieve(u.uploadId)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    sdk.trackUploads.createText(id, input(), { idempotencyKey: randomUUID() }),
  ).rejects.toMatchObject({ status: 404 });
  await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
    token,
    tenant,
  ]);
  expect(
    (await pool.query("SELECT status FROM uploads WHERE id=$1", [primary]))
      .rows[0].status,
  ).toBe("uploading");
});
it("cancels or expires only the attached track and rejects finalization after parent deletion", async () => {
  const { processTrackCleanup } = await import(
      "../apps/worker/src/jobs/tracks.js"
    ),
    { reconcileTrackUploads } = await import(
      "../apps/api/src/modules/uploads/audio-upload-outbox.js"
    );
  for (const expired of [false, true]) {
    const { id } = await parent(),
      u = await sdk.trackUploads.createText(id, input(), {
        idempotencyKey: randomUUID(),
      });
    if (expired) {
      await pool.query(
        "UPDATE uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
        [u.uploadId],
      );
      await reconcileTrackUploads();
    } else await sdk.trackUploads.cancel(u.uploadId);
    expect((await row(u.trackId)).status).toBe("deleting");
    const generation = (await row(u.trackId)).generation;
    await processTrackCleanup({
      ...job(u.trackId),
      data: { trackId: u.trackId, generation },
    });
    expect((await row(u.trackId)).status).toBe("deleted");
    expect(
      (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
        .status,
    ).toBe("ready");
    expect(await receipt(u.trackId)).toHaveLength(0);
  }
  const { id } = await parent(),
    u = await sdk.trackUploads.createText(id, input(), {
      idempotencyKey: randomUUID(),
    });
  await raw(u);
  await pool.query(
    "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1",
    [id],
  );
  await expect(sdk.trackUploads.complete(u.uploadId)).rejects.toMatchObject({
    status: 409,
  });
  expect(await receipt(u.trackId)).toHaveLength(0);
});

it("uploads a text file through one SDK call, publishes it and replays a completed reservation without retransmitting", async () => {
  const { id, playback } = await parent(),
    key = randomUUID(),
    { sizeBytes: _size, fingerprint: _hash, ...metadata } = input();
  let session: any;
  let puts = 0;
  const progress: number[] = [];
  const storageFetch: typeof fetch = async (url, options) => {
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
    expect(options?.credentials).toBe("omit");
    expect(options?.redirect).toBe("error");
    if (options?.method === "PUT") puts++;
    return fetch(url, options);
  };
  const result = await sdk.trackUploads.uploadText(id, srt, metadata, {
    idempotencyKey: key,
    fetch: storageFetch,
    onSession: (value) => {
      session = value;
    },
    onProgress: (n) => {
      progress.push(n);
    },
  });
  expect(result).toEqual({
    assetId: id,
    trackId: session.trackId,
    status: "completed",
  });
  expect(puts).toBe(1);
  expect(progress.at(-1)).toBe(srt.length);
  expect(await receipt(session.trackId)).toMatchObject([
    { accepted_bytes: String(srt.length), track_type: "text" },
  ]);
  await processTrackWithSource(session.trackId);
  expect((await row(session.trackId)).status).toBe("ready");
  expect(
    (await app.inject(`/stream/${playback}/text/${session.trackId}.vtt`)).body,
  ).toContain("Hola desde un archivo");
  expect(
    await sdk.trackUploads.uploadText(id, new Blob([srt]), metadata, {
      idempotencyKey: key,
      fetch: storageFetch,
    }),
  ).toEqual(result);
  expect(puts).toBe(1);
  expect(await receipt(session.trackId)).toHaveLength(1);
});
async function processTrackWithSource(trackId: string) {
  const { processTrack } = await import("../apps/worker/src/jobs/tracks.js");
  await processTrack(job(trackId));
}

it.each(["retained part", "lost S3 completion acknowledgement"])(
  "resumes SDK transfer after %s without uploading the accepted part again",
  async (mode) => {
    const { id } = await parent(),
      { sizeBytes: _size, fingerprint: _hash, ...metadata } = input();
    let session: any,
      puts = 0;
    const interrupted: typeof fetch = async (url, options) => {
      if (options?.method === "PUT") puts++;
      if (options?.method === "POST") {
        if (mode === "lost S3 completion acknowledgement") {
          const response = await fetch(url, options);
          expect(response.ok).toBe(true);
          await response.body?.cancel();
        }
        throw new Error("Interrupted multipart confirmation");
      }
      return fetch(url, options);
    };
    await expect(
      sdk.trackUploads.uploadText(id, srt, metadata, {
        idempotencyKey: randomUUID(),
        fetch: interrupted,
        onSession: (value) => {
          session = value;
        },
      }),
    ).rejects.toThrow("Interrupted multipart confirmation");
    expect(puts).toBe(1);
    expect(await receipt(session.trackId)).toHaveLength(0);
    const resumeFetch: typeof fetch = async (url, options) => {
      if (options?.method === "PUT") puts++;
      return fetch(url, options);
    };
    const wrong = Buffer.from(srt);
    wrong[wrong.length - 2] = 65;
    await expect(
      sdk.trackUploads.resumeText(session.uploadId, wrong, {
        filename: metadata.filename,
        fetch: resumeFetch,
      }),
    ).rejects.toThrow(/original file/);
    expect(puts).toBe(1);
    expect(
      await sdk.trackUploads.resumeText(session.uploadId, srt, {
        filename: metadata.filename,
        fetch: resumeFetch,
      }),
    ).toEqual({ assetId: id, trackId: session.trackId, status: "completed" });
    expect(puts).toBe(1);
    expect(await receipt(session.trackId)).toHaveLength(1);
    expect(
      (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
        .status,
    ).toBe("ready");
  },
);
