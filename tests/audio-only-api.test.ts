import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import {
  UploadPartCommand,
  CompleteMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { importPKCS8, SignJWT } from "jose";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  deletePrefix,
  downloadObject,
} from "../packages/core/infrastructure/storage.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import { processRendition } from "../apps/worker/src/jobs/renditions.js";
import { processMaster } from "../apps/worker/src/jobs/master.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const app = await buildApp(),
  tenant = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  native = randomBytes(24).toString("hex"),
  headers = { authorization: "Bearer " + native };
const job = <T>(data: T) =>
  ({ data, retryCount: 0, retryLimit: 2 }) as JobWithMetadata<T>;
let sdk: Mux, dir: string, input: string;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Audio-only API test",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:write"],
    ],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(native).digest("hex"),
    tenant,
  ]);
  sdk = new Mux({
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "audio-only-api-"));
  input = join(dir, "source.wav");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.005*sin(2*PI*440*t):s=48000:c=mono",
    "-t",
    "8",
    input,
  ]);
});
afterAll(async () => {
  for (const u of (
    await pool.query("SELECT id FROM uploads WHERE tenant_id=$1", [tenant])
  ).rows)
    await app.inject({ method: "DELETE", url: `/v1/uploads/${u.id}`, headers });
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
  ).rows.map((r) => r.id);
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM direct_uploads WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function decoded(path: string, duration = 8) {
  const info = JSON.parse(
    await runMediaProcess(config.ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      path,
    ]),
  );
  expect(info.streams.map((s: { codec_type: string }) => s.codec_type)).toEqual(
    ["audio"],
  );
  expect(info.streams[0].channels).toBe(1);
  expect(Math.abs(Number(info.format.duration) - duration)).toBeLessThan(0.15);
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-xerror",
    "-i",
    path,
    "-map",
    "0:a:0",
    "-f",
    "null",
    "-",
  ]);
}
async function hls(url: string, name: string, duration = 8) {
  const master = await app.inject(url);
  expect(master.statusCode).toBe(200);
  expect(master.body).not.toMatch(/RESOLUTION=|FRAME-RATE=/);
  const variant = await app.inject(
    master.body.split("\n").find((l) => l && !l.startsWith("#"))!,
  );
  expect(variant.statusCode).toBe(200);
  let text = variant.body;
  const refs = [...text.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]);
  refs.push(...text.split("\n").filter((l) => l && !l.startsWith("#")));
  for (const [i, url] of refs.entries()) {
    const r = await app.inject(url);
    expect(r.statusCode).toBe(200);
    const file = `${name}-${i}.mp4`;
    await writeFile(join(dir, file), r.rawPayload);
    text = text.replaceAll(url, file);
  }
  const path = join(dir, name + ".m3u8");
  await writeFile(path, text);
  await decoded(path, duration);
  return path;
}
it("publishes SDK audio uploads, derivatives, signed playback and independent clips without video or images", async () => {
  const upload = await sdk.video.uploads.create({
      cors_origin: "*",
      new_asset_settings: {
        normalize_audio: true,
        playback_policies: ["public", "signed"],
        static_renditions: [
          { resolution: "highest" },
          { resolution: "audio-only" },
        ],
        master_access: "temporary",
      },
    }),
    u = new URL(upload.url!);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: u.pathname + u.search,
        headers: { "content-type": "audio/wav" },
        payload: await readFile(input),
      })
    ).statusCode,
  ).toBe(200);
  const id = (await sdk.video.uploads.retrieve(upload.id)).asset_id!;
  await processEncoding(job({ assetId: id, generation: 1 }));
  const ready = await sdk.video.assets.retrieve(id);
  expect(ready.status).toBe("ready");
  expect(ready.tracks!.map((t) => t.type)).toEqual(["audio"]);
  expect(ready.tracks![0].max_channels).toBe(1);
  expect(ready.resolution_tier).toBe("audio-only");
  expect(ready.max_stored_frame_rate).toBeUndefined();
  const publicId = ready.playback_ids!.find((p) => p.policy === "public")!.id,
    signedId = ready.playback_ids!.find((p) => p.policy === "signed")!.id;
  const playable = await hls(`/stream/${publicId}.m3u8`, "published");
  const measured = JSON.parse(
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-i",
      playable,
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
      "-f",
      "null",
      "-",
    ]),
  );
  expect(Math.abs(Number(measured.input_i) + 24)).toBeLessThanOrEqual(1);
  const descriptor = (await app.inject(`/playback/${publicId}`)).json();
  expect(descriptor.posterUrl).toBeUndefined();
  expect(descriptor.storyboardUrl).toBeUndefined();
  expect(
    (await app.inject(`/image/${publicId}/thumbnail.jpg`)).statusCode,
  ).toBe(404);
  expect(
    (await pool.query("SELECT id FROM image_cache WHERE asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
  const privateDescriptor = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/playback`,
    headers,
  });
  expect(privateDescriptor.statusCode).toBe(200);
  expect(privateDescriptor.json().posterUrl).toBeUndefined();
  await hls(
    new URL(privateDescriptor.json().url).pathname +
      new URL(privateDescriptor.json().url).search,
    "native",
  );
  expect((await app.inject(`/stream/${signedId}.m3u8`)).statusCode).toBe(401);
  const signing = await sdk.system.signingKeys.create(),
    key = await importPKCS8(
      Buffer.from(signing.private_key!, "base64").toString(),
      "RS256",
    ),
    jwt = await new SignJWT({ kid: signing.id })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience("v")
      .setSubject(signedId)
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .sign(key);
  await hls(`/stream/${signedId}.m3u8?token=${jwt}`, "signed");
  for (const r of (
    await pool.query("SELECT * FROM static_renditions WHERE asset_id=$1", [id])
  ).rows) {
    await processRendition(job({ renditionId: r.id, generation: 1 }));
    const current = (
      await pool.query("SELECT * FROM static_renditions WHERE id=$1", [r.id])
    ).rows[0];
    expect(current.status).toBe(
      r.resolution === "audio-only" ? "ready" : "skipped",
    );
    if (r.resolution === "highest")
      expect(current.error_code).toBe("NO_VIDEO_RENDITION");
    else {
      const response = await app.inject(`/stream/${publicId}/audio.m4a`);
      expect(response.statusCode).toBe(200);
      const path = join(dir, "delivery.m4a");
      await writeFile(path, response.rawPayload);
      await decoded(path);
    }
  }
  const exportId = (
    await pool.query("SELECT id FROM master_exports WHERE asset_id=$1", [id])
  ).rows[0].id;
  await processMaster(job({ exportId, generation: 1 }));
  const master = (
    await pool.query("SELECT * FROM master_exports WHERE id=$1", [exportId])
  ).rows[0];
  expect(master.status).toBe("ready");
  const m = await app.inject(
    new URL(master.url).pathname + new URL(master.url).search,
  );
  expect(m.statusCode).toBe(200);
  await writeFile(join(dir, "master.mp4"), m.rawPayload);
  await decoded(join(dir, "master.mp4"));
  const clip = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/clips`,
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: { title: "Audio clip", start_time: 1, end_time: 5 },
  });
  expect(clip.statusCode).toBe(201);
  await processEncoding(job({ assetId: clip.json().id, generation: 1 }));
  const parent = (
      await pool.query("SELECT source_key FROM assets WHERE id=$1", [id])
    ).rows[0],
    original = join(dir, "retained.wav");
  await downloadObject(parent.source_key, original);
  expect(await readFile(original)).toEqual(await readFile(input));
  await sdk.video.assets.delete(id);
  await processCleanup(job({ assetId: id, generation: 2 }));
  expect((await app.inject(`/stream/${publicId}.m3u8`)).statusCode).toBe(404);
  const child = await app.inject({
    method: "GET",
    url: `/v1/assets/${clip.json().id}`,
    headers,
  });
  expect(child.json().status).toBe("ready");
  expect(child.json().media_type).toBe("audio");
  const grant = await app.inject({
    method: "POST",
    url: `/v1/assets/${clip.json().id}/playback`,
    headers,
  });
  await hls(
    new URL(grant.json().url).pathname + new URL(grant.json().url).search,
    "clip",
    4,
  );
}, 120000);
it("accepts URL audio inputs and native multipart audio with actual retained bytes", async () => {
  const imported = await sdk.video.assets.create({
    inputs: [{ url: "https://example.com/source.wav", type: "audio" }],
  });
  await processEncoding(
    job({ assetId: imported.id, generation: 1 }),
    async (_url, path) => {
      await copyFile(input, path);
      return (await readFile(input)).length;
    },
  );
  expect((await sdk.video.assets.retrieve(imported.id)).status).toBe("ready");
  const bytes = await readFile(input),
    created = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: {
        filename: "source.wav",
        sizeBytes: bytes.length,
        contentType: "audio/wav",
        title: "Native audio",
      },
    });
  expect(created.statusCode).toBe(201);
  const session = created.json();
  const part = await s3.send(
    new UploadPartCommand({
      Bucket: config.bucket,
      Key: session.key,
      UploadId: session.s3UploadId,
      PartNumber: 1,
      Body: bytes,
    }),
  );
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: config.bucket,
      Key: session.key,
      UploadId: session.s3UploadId,
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
    }),
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${session.uploadId}/complete`,
        headers,
      })
    ).statusCode,
  ).toBe(202);
  await processEncoding(job({ assetId: session.assetId, generation: 1 }));
  expect(
    (
      await app.inject({
        method: "GET",
        url: `/v1/assets/${session.assetId}`,
        headers,
      })
    ).json().media_type,
  ).toBe("audio");
}, 120000);
