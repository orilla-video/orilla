import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
} from "@aws-sdk/client-s3";
import type { JobWithMetadata } from "pg-boss";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  uploadFile,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import {
  encodeVideo,
  runMediaProcess,
} from "../packages/media/processing/encode.js";
import {
  processTrack,
  processTrackCleanup,
  type TrackJob,
} from "../apps/worker/src/jobs/tracks.js";
import { reconcileTracks } from "../apps/api/src/modules/tracks/track-outbox.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
const app = await buildApp(),
  tenant = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  assets: string[] = [];
const headers = { authorization: "Bearer " + secret };
let dir: string, bytes: Buffer, output: Awaited<ReturnType<typeof encodeVideo>>;
async function parent() {
  const id = randomUUID(),
    primary = randomUUID();
  assets.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,variants,duration,mux_managed,media_tracks) VALUES($1,$2,$3,'Track upload fixture','video.mp4','ready',$4,1,$5,$6,$7,2,true,$8)",
    [
      id,
      tenant,
      randomUUID(),
      `assets/${id}/source`,
      `assets/${id}/hls`,
      JSON.stringify(output.files),
      JSON.stringify(output.variants),
      JSON.stringify([
        {
          id: primary,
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
  for (const file of output.files)
    await uploadFile(`assets/${id}/hls/${file}`, join(output.directory, file));
  return id;
}
const request = (sizeBytes?: number) => ({
  filename: "spanish.wav",
  sizeBytes: sizeBytes ?? bytes.length,
  contentType: "audio/wav",
  fingerprint: "a".repeat(64),
  language_code: "es",
  name: "Español",
});
const create = (id: string, idem = randomUUID(), body = request()) =>
  app.inject({
    method: "POST",
    url: `/v1/assets/${id}/audio-uploads`,
    headers: { ...headers, "idempotency-key": idem },
    payload: body,
  });
async function sign(
  u: any,
  method: string,
  extra: Record<string, unknown> = {},
) {
  return app.inject({
    method: "POST",
    url: `/v1/uploads/${u.uploadId}/sign`,
    headers,
    payload: { method, key: u.key, uploadId: u.s3UploadId, ...extra },
  });
}
async function put(u: any, data = bytes) {
  const signed = await sign(u, "PUT", { partNumber: 1 });
  expect(signed.statusCode).toBe(200);
  const response = await fetch(signed.json().url, {
    method: "PUT",
    body: new Uint8Array(data),
    headers: { "content-length": String(data.length) },
  });
  expect(response.ok).toBe(true);
  return response.headers.get("etag")!;
}
async function completeS3(u: any, etag: string) {
  const signed = await sign(u, "POST");
  expect(signed.statusCode).toBe(200);
  const response = await fetch(signed.json().url, {
    method: "POST",
    body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>`,
    headers: { "content-type": "application/xml" },
  });
  expect(response.ok).toBe(true);
}
const job = (id: string, generation = 1) =>
  ({
    data: { trackId: id, generation },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<TrackJob>;
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Audio track upload tests')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  dir = await mkdtemp(join(tmpdir(), "audio-track-upload-"));
  const video = join(dir, "video.mp4"),
    wav = join(dir, "spanish.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24",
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
    "2",
    "-c:a",
    "pcm_s16le",
    wav,
  ]);
  bytes = await readFile(wav);
  output = await encodeVideo(video, join(dir, "hls"));
});
afterAll(async () => {
  const rows = (
    await pool.query("SELECT * FROM uploads WHERE tenant_id=$1", [tenant])
  ).rows;
  for (const u of rows) {
    const { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    if (u.s3_id)
      await s3
        .send(
          new AbortMultipartUploadCommand({
            Bucket: config.bucket,
            Key: u.object_key,
            UploadId: u.s3_id,
          }),
        )
        .catch(() => {});
  }
  for (const id of assets) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN (SELECT id FROM assets WHERE tenant_id=$1)`,
      [tenant],
    );
  await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});
it("reserves one track/session/source tombstone without another asset or premature ingestion", async () => {
  const id = await parent(),
    idem = randomUUID(),
    created = await create(id, idem);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  expect(u.assetId).toBe(id);
  expect(u.trackId).toBeTruthy();
  expect((await create(id, idem)).json().uploadId).toBe(u.uploadId);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM assets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1 AND kind='track-ingest'",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_attempts WHERE track_id=$1",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(1);
  const list = (
    await app.inject({ url: `/v1/assets/${id}/audio-tracks`, headers })
  ).json().data;
  expect(list.find((t: any) => t.id === u.trackId)).toMatchObject({
    upload: {
      id: u.uploadId,
      status: "uploading",
      filename: "spanish.wav",
      fingerprint: "a".repeat(64),
      sizeBytes: bytes.length,
    },
  });
});
it("protects a completed raw upload until callback and materializes actual ready audio independently", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  await completeS3(u, await put(u));
  await pool.query(
    "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
    [u.trackId],
  );
  await reconcileTracks();
  expect(
    (
      await s3.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: u.key }),
      )
    ).ContentLength,
  ).toBe(bytes.length);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(202);
  await processTrack(job(u.trackId));
  const row = (
    await pool.query("SELECT * FROM text_tracks WHERE id=$1", [u.trackId])
  ).rows[0];
  expect(row.status).toBe("ready");
  expect(row.source_key).not.toBe(u.key);
  expect(
    Buffer.from(
      await (
        await s3.send(
          new GetObjectCommand({ Bucket: config.bucket, Key: row.source_key }),
        )
      ).Body!.transformToByteArray(),
    ),
  ).toEqual(bytes);
  await pool.query(
    "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
    [u.trackId],
  );
  await expect
    .poll(
      async () => {
        await reconcileTracks();
        try {
          await s3.send(
            new HeadObjectCommand({ Bucket: config.bucket, Key: u.key }),
          );
          return false;
        } catch (cause) {
          if (
            (cause as { $metadata?: { httpStatusCode?: number } }).$metadata
              ?.httpStatusCode === 404
          )
            return true;
          throw cause;
        }
      },
      { timeout: 10000, interval: 100 },
    )
    .toBe(true);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
});
it("recovers a lost completion callback exactly once", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  await completeS3(u, await put(u));
  await reconcileUploads();
  await reconcileUploads();
  expect(
    (await pool.query("SELECT status FROM uploads WHERE id=$1", [u.uploadId]))
      .rows[0].status,
  ).toBe("completed");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1 AND kind='track-ingest'",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(202);
});
it("cancels only the attached track and aborts its multipart while keeping parent ready", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  await put(u);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `/v1/uploads/${u.uploadId}`,
        headers,
      })
    ).statusCode,
  ).toBe(202);
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
  expect((await sign(u, "PUT", { partNumber: 1 })).statusCode).toBe(409);
  const row = (
    await pool.query("SELECT generation FROM text_tracks WHERE id=$1", [
      u.trackId,
    ])
  ).rows[0];
  await processTrackCleanup(job(u.trackId, row.generation));
  expect(
    (
      await s3.send(
        new ListMultipartUploadsCommand({
          Bucket: config.bucket,
          Prefix: u.key,
        }),
      )
    ).Uploads ?? [],
  ).toHaveLength(0);
});
it("expires a pending upload without deleting its parent or consuming a permanent slot", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  await pool.query(
    "UPDATE uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
    [u.uploadId],
  );
  await reconcileUploads();
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
      .status,
  ).toBe("ready");
  expect(
    (await pool.query("SELECT status FROM uploads WHERE id=$1", [u.uploadId]))
      .rows[0].status,
  ).toBe("expired");
  expect(
    (
      await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
        u.trackId,
      ])
    ).rows[0].status,
  ).toBe("deleting");
});
it("scopes signing and verifies complete bytes and metadata before enqueueing", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  expect(
    (await sign(u, "PUT", { key: "wrong", partNumber: 1 })).statusCode,
  ).toBe(403);
  expect((await sign(u, "PUT", { partNumber: 2 })).statusCode).toBe(400);
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: u.key,
      Body: bytes,
      Metadata: { upload: "wrong" },
    }),
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(0);
});
it("reuses an ambiguous S3 creation acknowledgement without duplicate tracks or multipart uploads", async () => {
  const id = await parent(),
    idem = randomUUID(),
    original = s3.send.bind(s3);
  let fault = true;
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: any,
    ...args: any[]
  ) => {
    const result = await (original as any)(command, ...args);
    if (fault && command.constructor.name === "CreateMultipartUploadCommand") {
      fault = false;
      throw Error("Lost create acknowledgement");
    }
    return result;
  }) as typeof s3.send);
  try {
    expect((await create(id, idem)).statusCode).toBe(500);
  } finally {
    spy.mockRestore();
  }
  const retry = await create(id, idem);
  expect(retry.statusCode).toBe(201);
  const u = retry.json();
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM text_tracks WHERE asset_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(
    (
      await s3.send(
        new ListMultipartUploadsCommand({
          Bucket: config.bucket,
          Prefix: u.key,
        }),
      )
    ).Uploads,
  ).toHaveLength(1);
});
it("continues cleaning retired text attempts whose source key is null", async () => {
  const id = await parent(),
    track = randomUUID(),
    token = randomUUID(),
    prefix = `assets/${id}/tracks/${track}/retired`;
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status,output_prefix) VALUES($1,$2,'subtitles','en','Caption','ready',$3)",
    [track, id, `assets/${id}/tracks/${track}/current`],
  );
  await pool.query(
    "INSERT INTO track_attempts(token,track_id,output_prefix) VALUES($1,$2,$3)",
    [token, track, prefix],
  );
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: prefix + "/track.vtt",
      Body: "WEBVTT\n",
    }),
  );
  await reconcileTracks();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/track.vtt",
      }),
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});
it("reserves a shared quota across local files and public URLs", async () => {
  const id = await parent(),
    calls = Array.from({ length: 11 }, (_, i) =>
      i % 2 === 0
        ? create(id, randomUUID(), { ...request(), name: "Audio " + i })
        : app.inject({
            method: "POST",
            url: `/v1/assets/${id}/audio-tracks`,
            headers: { ...headers, "idempotency-key": randomUUID() },
            payload: {
              type: "audio",
              url: "https://audio.example/file.wav",
              name: "Audio " + i,
              language_code: "es",
            },
          }),
    );
  const responses = await Promise.all(calls);
  expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(10);
  expect(responses.filter((r) => r.statusCode === 400)).toHaveLength(1);
});
it.each(["track", "parent"])(
  "fences completion after %s removal while HEAD is pending",
  async (target) => {
    const id = await parent(),
      created = await create(id);
    expect(created.statusCode).toBe(201);
    const u = created.json();
    await completeS3(u, await put(u));
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => {
        entered = r;
      }),
      gate = new Promise<void>((r) => {
        release = r;
      }),
      original = s3.send.bind(s3);
    const spy = vi.spyOn(s3, "send").mockImplementation((async (
      command: any,
      ...args: any[]
    ) => {
      if (
        command.constructor.name === "HeadObjectCommand" &&
        command.input.Key === u.key
      ) {
        entered();
        await gate;
      }
      return (original as any)(command, ...args);
    }) as typeof s3.send);
    const pending = app
      .inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
      .then((r) => r);
    try {
      await Promise.race([
        started,
        pending.then((r) => {
          throw Error("HEAD gate not reached: " + r.statusCode);
        }),
      ]);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url:
              target === "track"
                ? `/v1/assets/${id}/audio-tracks/${u.trackId}`
                : `/v1/assets/${id}`,
            headers,
          })
        ).statusCode,
      ).toBe(target === "track" ? 204 : 202);
      release();
      expect((await pending).statusCode).toBe(409);
    } finally {
      release();
      await pending;
      spy.mockRestore();
    }
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1 AND kind='track-ingest'",
          [u.trackId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
        .status,
    ).toBe(target === "track" ? "ready" : "deleting");
  },
);
it.each(["upload", "parent"])(
  "aborts ambiguous multipart creation and resweeps writes after exhausted %s cleanup",
  async (target) => {
    const id = await parent(),
      idem = randomUUID(),
      original = s3.send.bind(s3);
    let fault = true;
    const spy = vi.spyOn(s3, "send").mockImplementation((async (
      command: any,
      ...args: any[]
    ) => {
      const result = await (original as any)(command, ...args);
      if (
        fault &&
        command.constructor.name === "CreateMultipartUploadCommand"
      ) {
        fault = false;
        throw Error("Lost create acknowledgement");
      }
      return result;
    }) as typeof s3.send);
    try {
      expect((await create(id, idem)).statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const u = (
      await pool.query("SELECT * FROM uploads WHERE asset_id=$1", [id])
    ).rows[0];
    expect(u.s3_id).toBeNull();
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: target === "upload" ? `/v1/uploads/${u.id}` : `/v1/assets/${id}`,
          headers,
        })
      ).statusCode,
    ).toBe(202);
    await reconcileUploads();
    await pool.query(
      "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
      [u.track_id],
    );
    await reconcileTracks();
    expect(
      (
        await s3.send(
          new ListMultipartUploadsCommand({
            Bucket: config.bucket,
            Prefix: u.object_key,
          }),
        )
      ).Uploads ?? [],
    ).toHaveLength(0);
    expect(
      (
        await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
          u.track_id,
        ])
      ).rows[0].status,
    ).toBe("deleted");
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: u.object_key,
        Body: bytes,
      }),
    );
    await pool.query(
      "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
      [u.track_id],
    );
    await reconcileTracks();
    await expect(
      s3.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: u.object_key }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  },
);
it("resumes the same multipart session with a real two-part source", async () => {
  const id = await parent(),
    padding = Buffer.alloc(config.partSize + 128),
    chunkHeader = Buffer.alloc(8);
  chunkHeader.write("JUNK");
  chunkHeader.writeUInt32LE(padding.length, 4);
  const source = Buffer.concat([bytes, chunkHeader, padding]);
  source.writeUInt32LE(source.length - 8, 4);
  const result = await create(id, randomUUID(), {
    ...request(source.length),
    filename: "large.wav",
  });
  expect(result.statusCode).toBe(201);
  const u = result.json(),
    etags: string[] = [];
  async function part(number: number, chunk: Buffer) {
    const signed = await sign(u, "PUT", { partNumber: number });
    expect(signed.statusCode).toBe(200);
    const sent = await fetch(signed.json().url, {
      method: "PUT",
      body: new Uint8Array(chunk),
      headers: { "content-length": String(chunk.length) },
    });
    expect(sent.ok).toBe(true);
    etags.push(sent.headers.get("etag")!);
  }
  await part(1, source.subarray(0, config.partSize));
  const resume = await app.inject({
    method: "POST",
    url: `/v1/uploads/${u.uploadId}/prepare`,
    headers,
  });
  expect(resume.statusCode).toBe(200);
  expect(resume.json().s3UploadId).toBe(u.s3UploadId);
  const list = await sign(u, "GET");
  expect(list.statusCode).toBe(200);
  expect(await (await fetch(list.json().url)).text()).toContain(
    "<PartNumber>1</PartNumber>",
  );
  await part(2, source.subarray(config.partSize));
  const complete = await sign(u, "POST"),
    response = await fetch(complete.json().url, {
      method: "POST",
      body:
        "<CompleteMultipartUpload>" +
        etags
          .map(
            (tag, i) =>
              `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`,
          )
          .join("") +
        "</CompleteMultipartUpload>",
      headers: { "content-type": "application/xml" },
    });
  expect(response.ok).toBe(true);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(202);
  const stored = await (
    await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key: u.key }))
  ).Body!.transformToByteArray();
  expect(stored.byteLength).toBe(source.length);
  expect(createHash("sha256").update(stored).digest("hex")).toBe(
    createHash("sha256").update(source).digest("hex"),
  );
});
it("rejects a stale S3 completion after parent deletion with a signed PUT still in flight", async () => {
  const id = await parent(),
    created = await create(id);
  expect(created.statusCode).toBe(201);
  const u = created.json();
  const part = await sign(u, "PUT", { partNumber: 1 }),
    complete = await sign(u, "POST");
  expect(part.statusCode).toBe(200);
  expect(complete.statusCode).toBe(200);
  expect(
    (await app.inject({ method: "DELETE", url: `/v1/assets/${id}`, headers }))
      .statusCode,
  ).toBe(202);
  const sent = await fetch(part.json().url, {
    method: "PUT",
    body: new Uint8Array(bytes),
    headers: { "content-length": String(bytes.length) },
  });
  expect(sent.ok).toBe(true);
  const finished = await fetch(complete.json().url, {
    method: "POST",
    body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${sent.headers.get("etag")}</ETag></Part></CompleteMultipartUpload>`,
    headers: { "content-type": "application/xml" },
  });
  expect(finished.ok).toBe(true);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${u.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM track_outbox WHERE track_id=$1 AND kind='track-ingest'",
        [u.trackId],
      )
    ).rows[0].n,
  ).toBe(0);
  await reconcileUploads();
  expect(
    (
      await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
        u.trackId,
      ])
    ).rows[0].status,
  ).toBe("deleting");
  await pool.query("DELETE FROM job_outbox WHERE asset_id=$1", [id]);
  await pool.query(
    "UPDATE track_attempts SET next_cleanup_at=now() WHERE track_id=$1",
    [u.trackId],
  );
  await reconcileTracks();
  await expect(
    s3.send(new HeadObjectCommand({ Bucket: config.bucket, Key: u.key })),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
});
