import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import {
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  deletePrefix,
  downloadObject,
} from "../packages/core/infrastructure/storage.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const app = await buildApp(),
  tenants = [randomUUID(), randomUUID()],
  keys = tenants.map(() => randomBytes(24).toString("hex")),
  tokens = Array.from({ length: 3 }, () => ({
    id: randomUUID(),
    secret: randomBytes(24).toString("hex"),
  }));
let sdk: Mux, foreign: Mux, reader: Mux, dir: string, bytes: Buffer;
const headers = (i = 0) => ({ authorization: "Bearer " + keys[i] }),
  job = <T>(data: T) =>
    ({ data, retryCount: 0, retryLimit: 2 }) as JobWithMetadata<T>,
  relative = (url: string) => {
    const u = new URL(url);
    return u.pathname + u.search;
  };
beforeAll(async () => {
  for (const [i, id] of tenants.entries()) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Native SDK integration",
    ]);
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      id,
      createHash("sha256").update(keys[i]).digest("hex"),
    ]);
  }
  for (const [i, t] of tokens.entries())
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [
        t.id,
        hashSecret(t.secret),
        tenants[i === 1 ? 1 : 0],
        i === 2
          ? ["video:read"]
          : ["video:read", "video:write", "system:read", "system:write"],
      ],
    );
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 }),
    clients = tokens.map(
      (t) =>
        new Mux({
          tokenId: t.id,
          tokenSecret: t.secret,
          baseURL,
          maxRetries: 0,
        }),
    );
  [sdk, foreign, reader] = clients;
  dir = await mkdtemp(join(tmpdir(), "native-sdk-"));
  const file = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=640x360:rate=24",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.005*sin(2*PI*440*t):s=44100:c=mono",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    "-c:a",
    "aac",
    file,
  ]);
  bytes = await readFile(file);
});
afterAll(async () => {
  for (const u of (
    await pool.query("SELECT * FROM uploads WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ])
  ).rows)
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
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      tenants,
    ])
  ).rows.map((r) => r.id);
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM uploads WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function session(size = bytes.length) {
  const r = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...headers(), "idempotency-key": randomUUID() },
    payload: {
      filename: "source.mp4",
      title: "Panel origin",
      contentType: "video/mp4",
      sizeBytes: size,
      normalize_audio: true,
      max_resolution_tier: "1440p",
    },
  });
  expect(r.statusCode).toBe(201);
  return r.json();
}
async function stored(u: any) {
  const part = await s3.send(
    new UploadPartCommand({
      Bucket: config.bucket,
      Key: u.key,
      UploadId: u.s3UploadId,
      PartNumber: 1,
      Body: bytes,
    }),
  );
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: config.bucket,
      Key: u.key,
      UploadId: u.s3UploadId,
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
    }),
  );
}
const complete = (u: any) =>
  app.inject({
    method: "POST",
    url: `/v1/uploads/${u.uploadId}/complete`,
    headers: headers(),
  });
async function counts(id: string) {
  return (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM webhook_events WHERE tenant_id=$2 AND type='video.asset.created' AND payload->'data'->>'id'=$1::text) AS created,
 (SELECT count(*)::int FROM job_outbox WHERE asset_id=$1::uuid AND kind='encode') AS encoding`,
      [id, tenants[0]],
    )
  ).rows[0];
}
it("completed native multipart assets support SDK metadata signed playback and deletion while preserving native grants", async () => {
  const u = await session();
  await expect(sdk.video.assets.retrieve(u.assetId)).rejects.toMatchObject({
    status: 404,
  });
  await stored(u);
  const responses = await Promise.all([complete(u), complete(u)]);
  expect(responses.map((r) => r.statusCode)).toEqual([202, 202]);
  const asset = await sdk.video.assets.retrieve(u.assetId);
  expect(asset).toMatchObject({
    status: "preparing",
    meta: { title: "Panel origin" },
    normalize_audio: true,
    max_resolution_tier: "1440p",
    playback_ids: [],
  });
  expect((await sdk.video.assets.list()).data.map((a) => a.id)).toContain(
    u.assetId,
  );
  expect(await counts(u.assetId)).toEqual({ created: 1, encoding: 1 });
  expect(await sdk.video.assets.retrieveInputInfo(u.assetId)).toEqual([
    { settings: {} },
  ]);
  await expect(foreign.video.assets.retrieve(u.assetId)).rejects.toMatchObject({
    status: 404,
  });
  await processEncoding(job({ assetId: u.assetId, generation: 1 }));
  expect((await sdk.video.assets.retrieve(u.assetId)).status).toBe("ready");
  const grant = await app.inject({
    method: "POST",
    url: `/v1/assets/${u.assetId}/playback`,
    headers: headers(),
  });
  expect(grant.statusCode).toBe(200);
  const old = grant.json().url;
  expect((await app.inject(relative(old))).statusCode).toBe(200);
  const edited = await sdk.video.assets.update(u.assetId, {
    meta: { title: "SDK edit", external_id: "external-1" },
  });
  expect(edited.meta).toMatchObject({
    title: "SDK edit",
    external_id: "external-1",
  });
  expect(
    (
      await app.inject({ url: `/v1/assets/${u.assetId}`, headers: headers() })
    ).json().title,
  ).toBe("SDK edit");
  await expect(
    reader.video.assets.update(u.assetId, { meta: { title: "Denied" } }),
  ).rejects.toMatchObject({ status: 403 });
  const inputs = await sdk.video.assets.retrieveInputInfo(u.assetId);
  expect(inputs[0].file).toMatchObject({
    container_format: "mp4",
    tracks: [
      { type: "video", width: 640, height: 360 },
      { type: "audio", sample_rate: 44100, channels: 1 },
    ],
  });
  const retained = join(dir, "retained.mp4");
  await downloadObject(u.key, retained);
  expect(await readFile(retained)).toEqual(bytes);
  const id = await sdk.video.assets.createPlaybackId(u.assetId, {
      policy: "signed",
    }),
    key = await sdk.system.signingKeys.create(),
    token = await sdk.jwt.signPlaybackId(id.id!, {
      keyId: key.id!,
      keySecret: key.private_key!,
      expiration: "5m",
    });
  expect((await app.inject(`/stream/${id.id}.m3u8`)).statusCode).toBe(401);
  expect(
    (await app.inject(`/stream/${id.id}.m3u8?token=${token}`)).statusCode,
  ).toBe(200);
  await sdk.video.assets.deletePlaybackId(u.assetId, id.id!);
  expect((await app.inject(relative(old))).statusCode).toBe(200);
  await sdk.video.assets.delete(u.assetId);
  expect((await app.inject(relative(old))).statusCode).toBe(404);
  await processCleanup(job({ assetId: u.assetId, generation: 2 }));
  await expect(sdk.video.assets.retrieve(u.assetId)).rejects.toMatchObject({
    status: 404,
  });
  expect(await counts(u.assetId)).toEqual({ created: 1, encoding: 1 });
}, 60000);
it("reconciliation of lost native confirmation adopts once and completion replay creates no duplicate", async () => {
  const u = await session();
  await stored(u);
  await reconcileUploads();
  expect(await sdk.video.assets.retrieve(u.assetId)).toMatchObject({
    status: "preparing",
    meta: { title: "Panel origin" },
  });
  expect((await complete(u)).statusCode).toBe(202);
  await reconcileUploads();
  expect(await counts(u.assetId)).toEqual({ created: 1, encoding: 1 });
});
it("mismatched sources foreign sessions expired sessions and deleted assets never become SDK assets", async () => {
  const wrong = await session(bytes.length + 1);
  await stored(wrong);
  expect((await complete(wrong)).statusCode).toBe(422);
  await expect(sdk.video.assets.retrieve(wrong.assetId)).rejects.toMatchObject({
    status: 404,
  });
  const meta = await session();
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: meta.key,
      Body: bytes,
      Metadata: { upload: "not-this-session" },
    }),
  );
  expect((await complete(meta)).statusCode).toBe(422);
  const expired = await session();
  await stored(expired);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/uploads/${expired.uploadId}/complete`,
        headers: headers(1),
      })
    ).statusCode,
  ).toBe(404);
  await pool.query(
    "UPDATE uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
    [expired.uploadId],
  );
  expect((await complete(expired)).statusCode).toBe(409);
  const removed = await session();
  await stored(removed);
  await app.inject({
    method: "DELETE",
    url: `/v1/assets/${removed.assetId}`,
    headers: headers(),
  });
  expect((await complete(removed)).statusCode).toBe(409);
  await reconcileUploads();
  for (const u of [wrong, meta, expired, removed]) {
    await expect(sdk.video.assets.retrieve(u.assetId)).rejects.toMatchObject({
      status: 404,
    });
    expect((await counts(u.assetId)).created).toBe(0);
  }
});
it("expiration while completion waits for the parent lock is rechecked before asset creation", async () => {
  const u = await session();
  await stored(u);
  const locker = await pool.connect();
  let pending: ReturnType<typeof complete> | undefined,
    committed = false;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [
      u.assetId,
    ]);
    pending = complete(u);
    const response = Promise.resolve(pending);
    await expect
      .poll(
        async () =>
          Number(
            (
              await pool.query(
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FROM assets%FOR UPDATE%' AND pid<>pg_backend_pid()",
              )
            ).rows[0].count,
          ),
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await locker.query(
      "UPDATE uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
      [u.uploadId],
    );
    await locker.query("COMMIT");
    committed = true;
    expect((await response).statusCode).toBe(409);
    await expect(sdk.video.assets.retrieve(u.assetId)).rejects.toMatchObject({
      status: 404,
    });
    expect((await counts(u.assetId)).created).toBe(0);
  } finally {
    if (!committed) await locker.query("ROLLBACK");
    locker.release();
    if (pending) await pending;
  }
});
