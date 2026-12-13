import { createPlaybackSigner } from "../packages/core/assets/playback.js";
import { normalizeImage } from "../packages/media/processing/images.js";
import { PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { processCleanup } from "../apps/worker/src/index.js";
import { reconcileImages } from "../apps/api/src/modules/playback/image-outbox.js";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
import { SignJWT, importPKCS8 } from "jose";
import type { JobWithMetadata } from "pg-boss";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  deletePrefix,
  uploadFile,
  s3,
} from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { processImage, type ImageJob } from "../apps/worker/src/jobs/images.js";
const faults = vi.hoisted(() => ({ commitAck: false }));
vi.mock("../packages/core/infrastructure/db.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../packages/core/infrastructure/db.js")
    >();
  return {
    ...actual,
    transaction: async (fn: Parameters<typeof actual.transaction>[0]) => {
      const result = await actual.transaction(fn);
      if (faults.commitAck && result === true) {
        faults.commitAck = false;
        throw new Error("Commit acknowledgement lost");
      }
      return result;
    },
  };
});
const tenant = randomUUID(),
  asset = randomUUID(),
  playback = randomBytes(24).toString("base64url"),
  signed = randomBytes(24).toString("base64url"),
  keyId = randomUUID(),
  secret = randomUUID();
const app = await buildApp();
let sdk: Mux, dir: string;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Image tests",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      keyId,
      hashSecret(secret),
      tenant,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
  dir = await mkdtemp(join(tmpdir(), "image-api-"));
  const source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    source,
  ]);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,duration) VALUES($1,$2,$3,'Images','image.mp4','ready',$4,1,true,2)",
    [asset, tenant, randomUUID(), `assets/${asset}/source`],
  );
  await uploadFile(`assets/${asset}/source`, source);
  for (const [id, policy] of [
    [playback, "public"],
    [signed, "signed"],
  ])
    await pool.query(
      "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
      [id, asset, policy],
    );
  sdk = new Mux({
    tokenId: keyId,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
});
afterAll(async () => {
  await app.close();
  await deletePrefix(`assets/${asset}/`);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function getImage(url: string) {
  const response = app.inject(url); // Starts the actual HTTP handler while this test acts as the worker.
  let busy = false;
  let work: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    work = pool
      .query(
        "SELECT id FROM image_cache WHERE asset_id=$1 AND status='preparing' AND processing_token IS NULL",
        [asset],
      )
      .then(async (r) => {
        for (const row of r.rows)
          await processImage({
            data: { imageId: row.id },
            retryCount: 2,
            retryLimit: 2,
          } as JobWithMetadata<ImageJob>);
      })
      .finally(() => {
        busy = false;
      });
  }, 50);
  try {
    return await response;
  } finally {
    clearInterval(timer);
    await work;
  }
}
it("sets and resets the default thumbnail through the SDK; explicit time and shared playback IDs reuse cached output", async () => {
  expect(
    (await sdk.video.assets.update(asset, { thumbnail_time: 0 }))
      .thumbnail_time,
  ).toBe(0);
  await expect(
    sdk.video.assets.update(asset, { thumbnail_time: 2 }),
  ).rejects.toMatchObject({ status: 400 });
  const response = await getImage(`/image/${playback}/thumbnail.png?width=100`);
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("image/png");
  const explicit = await getImage(
    `/image/${playback}/thumbnail.png?time=0&width=100`,
  );
  expect(explicit.rawPayload).toEqual(response.rawPayload);
  expect(
    Number(
      (
        await pool.query("SELECT count(*) FROM image_cache WHERE asset_id=$1", [
          asset,
        ])
      ).rows[0].count,
    ),
  ).toBe(1);
  await sdk.video.assets.deleteThumbnailTime(asset);
  expect(await sdk.video.assets.retrieve(asset)).not.toHaveProperty(
    "thumbnail_time",
  );
  const midpoint = await getImage(`/image/${playback}/thumbnail.png?width=100`);
  expect(midpoint.statusCode).toBe(200);
  expect(midpoint.rawPayload).not.toEqual(response.rawPayload);
  const path = join(dir, "thumbnail.png");
  await writeFile(path, midpoint.rawPayload);
  expect(
    JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        path,
      ]),
    ).streams[0],
  ).toMatchObject({ width: 100, height: 56 });
});
it("enforces signed claims, audiences, revoked keys and public-token rejection on cache hits", async () => {
  const signing = await sdk.system.signingKeys.create();
  const key = await importPKCS8(
    Buffer.from(signing.private_key!, "base64").toString(),
    "RS256",
  );
  const sign = (aud: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ kid: signing.id, ...claims })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject(signed)
      .setAudience(aud)
      .setExpirationTime("1h")
      .sign(key);
  const token = await sign("t", { width: 100, time: 0 });
  expect(
    (await getImage(`/image/${signed}/thumbnail.png?token=${token}`))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject(
        `/image/${signed}/thumbnail.png?token=${token}&width=100`,
      )
    ).statusCode,
  ).toBe(400);
  expect(
    (await app.inject(`/image/${playback}/thumbnail.png?token=${token}`))
      .statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject(
        `/image/${signed}/thumbnail.png?token=${await sign("v")}`,
      )
    ).statusCode,
  ).toBe(401);
  const storyboardToken = await sign("s", { format: "webp" });
  const storyboard = await getImage(
    `/image/${signed}/storyboard.json?token=${storyboardToken}`,
  );
  expect(storyboard.statusCode).toBe(200);
  const imageUrl = new URL(storyboard.json().url);
  expect(imageUrl.searchParams.get("token")).toBe(storyboardToken);
  expect((await getImage(imageUrl.pathname + imageUrl.search)).statusCode).toBe(
    200,
  );
  const animationToken = await sign("g", { end: 1, width: 160 });
  expect(
    (await getImage(`/image/${signed}/animated.webp?token=${animationToken}`))
      .statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject(
        `/image/${signed}/animated.webp?token=${storyboardToken}`,
      )
    ).statusCode,
  ).toBe(401);
  await sdk.system.signingKeys.delete(signing.id!);
  expect(
    (await app.inject(`/image/${signed}/thumbnail.png?token=${token}`))
      .statusCode,
  ).toBe(401);
});
it("serves storyboard metadata and matching image; errors use the image contract", async () => {
  const response = await getImage(
    `/image/${playback}/storyboard.json?format=png`,
  );
  expect(response.statusCode).toBe(200);
  const metadata = response.json();
  expect(metadata.tiles).toHaveLength(50);
  const image = await getImage(new URL(metadata.url).pathname);
  expect(image.statusCode).toBe(200);
  expect(image.headers["content-type"]).toContain("image/png");
  const vtt = await getImage(`/image/${playback}/storyboard.vtt?format=png`);
  expect(vtt.body).toContain("#xywh=");
  expect(vtt.body).toContain("00:00:02.000");
  const animation = await getImage(
    `/image/${playback}/animated.gif?end=1&width=160`,
  );
  expect(animation.statusCode).toBe(200);
  expect(animation.rawPayload.subarray(0, 3).toString()).toBe("GIF");
  expect(
    (await app.inject(`/image/${playback}/thumbnail.jpg?width=0`)).json(),
  ).toEqual({ code: 3, message: "Invalid parameter" });
  expect((await app.inject("/image/missing/thumbnail.jpg")).json()).toEqual({
    code: 5,
    message: "Not Found",
  });
});

it("preserves a published image after a lost commit acknowledgement", async () => {
  faults.commitAck = true;
  const response = await getImage(`/image/${playback}/thumbnail.webp?width=97`);
  expect(response.statusCode).toBe(200);
  expect(faults.commitAck).toBe(false);
  const row = (
    await pool.query(
      "SELECT * FROM image_cache WHERE asset_id=$1 AND options->>'width'='97'",
      [asset],
    )
  ).rows[0];
  expect(row.status).toBe("ready");
  expect(row.processing_token).toBeNull();
  expect(
    (
      await s3.send(
        new HeadObjectCommand({
          Bucket: config.bucket,
          Key: row.output_prefix + "/image.webp",
        }),
      )
    ).ContentLength,
  ).toBeGreaterThan(0);
});
it("recovers a terminal failure with a stale lease without bypassing pending admission", async () => {
  const options = normalizeImage("thumbnail", "jpg", { width: "99" }, 2),
    id = randomUUID(),
    token = randomUUID();
  await pool.query(
    "INSERT INTO image_cache(id,asset_id,generation,cache_key,options,status,error_code,sent_at,processing_token,processing_started_at) VALUES($1,$2,1,$3,$4,'errored','IMAGE_PROCESSING_FAILED',now()-interval '6 minutes',$5,now()-interval '6 minutes')",
    [
      id,
      asset,
      createHash("sha256").update(JSON.stringify(options)).digest("hex"),
      JSON.stringify(options),
      token,
    ],
  );
  for (let i = 0; i < 8; i++)
    await pool.query(
      "INSERT INTO image_cache(asset_id,generation,cache_key,options) VALUES($1,1,$2,'{}')",
      [asset, `admission-${i}`],
    );
  expect(
    (await app.inject(`/image/${playback}/thumbnail.jpg?width=99`)).statusCode,
  ).toBe(429);
  expect(
    (await pool.query("SELECT status FROM image_cache WHERE id=$1", [id]))
      .rows[0].status,
  ).toBe("errored");
  await pool.query(
    "DELETE FROM image_cache WHERE asset_id=$1 AND cache_key LIKE 'admission-%'",
    [asset],
  );
  expect(
    (await getImage(`/image/${playback}/thumbnail.jpg?width=99`)).statusCode,
  ).toBe(200);
  expect(
    (
      await pool.query(
        "SELECT status,processing_token FROM image_cache WHERE id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({ status: "ready", processing_token: null });
});
it("serves private dynamic previews for legacy videos using a scoped native playback grant", async () => {
  const nativeId = (
    await pool.query("SELECT playback_id FROM assets WHERE id=$1", [asset])
  ).rows[0].playback_id;
  const signer = createPlaybackSigner(config.signingSecret);
  const token = await signer.sign(
    { assetId: asset, tenantId: tenant, playbackId: nativeId, generation: 1 },
    60,
  );
  const base = `/media/${nativeId}/1/images`;
  expect(
    (await getImage(`${base}/thumbnail.jpg?token=${token}&width=123&time=0`))
      .statusCode,
  ).toBe(200);
  const metadata = await getImage(
    `${base}/storyboard.json?token=${token}&format=png`,
  );
  expect(metadata.statusCode).toBe(200);
  const child = new URL(metadata.json().url);
  expect(child.pathname).toBe(`${base}/storyboard.png`);
  expect(child.searchParams.get("token")).toBe(token);
  expect((await getImage(child.pathname + child.search)).statusCode).toBe(200);
  expect((await app.inject(`${base}/thumbnail.jpg?width=123`)).statusCode).toBe(
    401,
  );
  expect(
    (
      await app.inject(
        `/media/${nativeId}/2/images/thumbnail.jpg?token=${token}`,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (await app.inject(`${base}/thumbnail.jpg?token=${token}&width=0`))
      .statusCode,
  ).toBe(400);
});
it("fences asset deletion and sweeps objects written by an abandoned image worker after cleanup", async () => {
  const token = randomUUID(),
    id = randomUUID(),
    prefix = `assets/${asset}/images/${id}/${token}`;
  await pool.query(
    "INSERT INTO image_cache(id,asset_id,generation,cache_key,options,processing_token,processing_started_at) VALUES($1,$2,1,'abandoned','{}',$3,now())",
    [id, asset, token],
  );
  await pool.query(
    "INSERT INTO image_attempts(token,image_id,output_prefix) VALUES($1,$2,$3)",
    [token, id, prefix],
  );
  await sdk.video.assets.delete(asset);
  const job = {
    data: { assetId: asset, generation: 2 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>;
  await expect(processCleanup(job)).rejects.toThrow("Image cancellation");
  await pool.query(
    "UPDATE image_cache SET processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [id],
  );
  await processCleanup(job);
  expect(
    (
      await pool.query(
        "SELECT processing_token,output_prefix FROM image_cache WHERE id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({ processing_token: null, output_prefix: null });
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: prefix + "/image.jpg",
      Body: "delayed upload",
    }),
  );
  await reconcileImages();
  await expect(
    s3.send(
      new HeadObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/image.jpg",
      }),
    ),
  ).rejects.toMatchObject({ name: "NotFound" });
  expect(
    (await app.inject(`/image/${playback}/thumbnail.jpg`)).statusCode,
  ).toBe(404);
  await pool.query("DELETE FROM job_outbox WHERE asset_id=$1", [asset]);
  await pool.query("DELETE FROM asset_events WHERE asset_id=$1", [asset]);
});
