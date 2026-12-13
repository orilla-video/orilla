import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, copyFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { processEncoding } from "../apps/worker/src/index.js";
import { processRendition } from "../apps/worker/src/jobs/renditions.js";
import { processMaster } from "../apps/worker/src/jobs/master.js";
import { pool } from "../packages/core/infrastructure/db.js";
import {
  downloadObject,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const app = await buildApp(),
  tenant = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  key = randomBytes(24).toString("hex"),
  headers = { authorization: "Bearer " + key };
const exec = promisify(execFile),
  job = <T>(data: T) =>
    ({ data, retryCount: 0, retryLimit: 2 }) as JobWithMetadata<T>;
let sdk: Mux, dir: string, source: string;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Normalization integration",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), tenant, ["video:read", "video:write"]],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(key).digest("hex"),
    tenant,
  ]);
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "audio-normalization-api-"));
  source = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=24",
    "-f",
    "lavfi",
    "-i",
    "aevalsrc=0.005*sin(2*PI*440*t)|0.005*sin(2*PI*660*t)|0.005*sin(2*PI*880*t)|0.005*sin(2*PI*80*t)|0.005*sin(2*PI*550*t)|0.005*sin(2*PI*770*t):s=48000:c=5.1",
    "-t",
    "8",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "1",
    "-c:a",
    "aac",
    "-b:a",
    "384k",
    source,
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
async function measured(path: string) {
  const { stdout } = await exec(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-nostdin",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-vn",
      "-af",
      "loudnorm=I=-24:TP=-2:LRA=11:print_format=json:stats_file=-",
      "-f",
      "null",
      "-",
    ],
    { timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  return Number(JSON.parse(stdout).input_i);
}
async function normalizedObject(objectKey: string, name: string) {
  const path = join(dir, name);
  await downloadObject(objectKey, path);
  const level = await measured(path);
  expect(level).toBeGreaterThanOrEqual(-25);
  expect(level).toBeLessThanOrEqual(-23);
}
it("carries SDK upload normalization through real HLS, static and master workers and preserves the retained input", async () => {
  const upload = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      normalize_audio: true,
      playback_policies: ["public"],
      static_renditions: [
        { resolution: "highest" },
        { resolution: "audio-only" },
      ],
      master_access: "temporary",
    },
  });
  const url = new URL(upload.url!);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: url.pathname + url.search,
        headers: { "content-type": "video/mp4" },
        payload: await readFile(source),
      })
    ).statusCode,
  ).toBe(200);
  const id = (await sdk.video.uploads.retrieve(upload.id)).asset_id!;
  expect((await sdk.video.assets.retrieve(id)).normalize_audio).toBe(true);
  await processEncoding(job({ assetId: id, generation: 1 }));
  const asset = (await pool.query("SELECT * FROM assets WHERE id=$1", [id]))
    .rows[0];
  expect(asset.status).toBe("ready");
  expect(
    (await sdk.video.assets.retrieve(id)).tracks!.find(
      (t) => t.type === "audio",
    )!.max_channels,
  ).toBe(6);
  const retained = join(dir, "retained.mp4");
  await downloadObject(asset.source_key, retained);
  expect(await readFile(retained)).toEqual(await readFile(source));
  // Fetch published HLS fragments from the real media route, then decode a local playlist.
  const pid = (await sdk.video.assets.retrieve(id)).playback_ids![0].id,
    master = await app.inject(`/stream/${pid}.m3u8`);
  expect(master.statusCode).toBe(200);
  const variantPath = master.body
      .split("\n")
      .find((l) => l && !l.startsWith("#"))!,
    variant = await app.inject(variantPath);
  expect(variant.statusCode).toBe(200);
  const references = [...variant.body.matchAll(/URI="([^"]+)"/g)].map(
    (m) => m[1],
  );
  references.push(
    ...variant.body.split("\n").filter((l) => l && !l.startsWith("#")),
  );
  let local = variant.body;
  for (const [i, path] of references.entries()) {
    const response = await app.inject(path);
    expect(response.statusCode).toBe(200);
    const name = `hls-${i}.mp4`;
    await writeFile(join(dir, name), response.rawPayload);
    local = local.replaceAll(path, name);
  }
  const manifest = join(dir, "hls.m3u8");
  await writeFile(manifest, local);
  expect(await measured(manifest)).toBeGreaterThanOrEqual(-25);
  expect(await measured(manifest)).toBeLessThanOrEqual(-23);
  for (const rendition of (
    await pool.query("SELECT * FROM static_renditions WHERE asset_id=$1", [id])
  ).rows) {
    await processRendition(job({ renditionId: rendition.id, generation: 1 }));
    const ready = (
      await pool.query("SELECT * FROM static_renditions WHERE id=$1", [
        rendition.id,
      ])
    ).rows[0];
    expect(ready.status).toBe("ready");
    await normalizedObject(ready.output_prefix + "/" + ready.name, ready.name);
  }
  const exportId = (
    await pool.query("SELECT id FROM master_exports WHERE asset_id=$1", [id])
  ).rows[0].id;
  await processMaster(job({ exportId, generation: 1 }));
  const exported = (
    await pool.query("SELECT * FROM master_exports WHERE id=$1", [exportId])
  ).rows[0];
  expect(exported.status).toBe("ready");
  await normalizedObject(exported.output_prefix + "/master.mp4", "master.mp4");
  expect(
    (
      await pool.query(
        "SELECT payload->'data'->'normalize_audio' AS enabled FROM webhook_events WHERE type='video.asset.ready' AND payload->'data'->>'id'=$1",
        [id],
      )
    ).rows[0].enabled,
  ).toBe(true);
  await expect(
    sdk.video.assets.update(id, { normalize_audio: false } as never),
  ).rejects.toMatchObject({ status: 400 });
  const clip = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/clips`,
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: { title: "Normalized clip", start_time: 1, end_time: 5 },
  });
  expect(clip.statusCode, clip.body).toBe(201);
  expect(clip.json().normalize_audio).toBe(true);
  await processEncoding(job({ assetId: clip.json().id, generation: 1 }));
  const child = (
    await pool.query("SELECT * FROM assets WHERE id=$1", [clip.json().id])
  ).rows[0];
  expect(child.status).toBe("ready");
  const clippedSource = join(dir, "clipped-source.mp4");
  await downloadObject(child.source_key, clippedSource);
  expect(await measured(clippedSource)).toBeLessThan(-35);
}, 120000);
it("persists URL/default/native multipart choices and keeps normalization immutable", async () => {
  for (const value of [undefined, false, true]) {
    const asset = await sdk.video.assets.create({
      inputs: [{ url: "https://example.com/source.mp4" }],
      ...(value === undefined ? {} : { normalize_audio: value }),
    });
    expect(asset.normalize_audio).toBe(value ?? false);
  }
  const native = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: { url: "https://example.com/source.mp4", normalize_audio: true },
  });
  expect(native.statusCode, native.body).toBe(201);
  expect(native.json().normalize_audio).toBe(true);
  await processEncoding(
    job({ assetId: native.json().id, generation: 1 }),
    async (_url, dest) => {
      await copyFile(source, dest);
      return (await readFile(source)).length;
    },
  );
  expect(
    (
      await app.inject({
        method: "GET",
        url: `/v1/assets/${native.json().id}`,
        headers,
      })
    ).json().normalize_audio,
  ).toBe(true);
  const upload = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...headers, "idempotency-key": randomUUID() },
    payload: {
      filename: "source.mp4",
      sizeBytes: 100,
      contentType: "video/mp4",
      title: "Native",
      normalize_audio: true,
    },
  });
  expect(upload.statusCode, upload.body).toBe(201);
  const id = upload.json().assetId;
  expect(
    (
      await app.inject({ method: "GET", url: `/v1/assets/${id}`, headers })
    ).json().normalize_audio,
  ).toBe(true);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `/v1/assets/${native.json().id}`,
        headers,
        payload: { normalize_audio: false },
      })
    ).statusCode,
  ).toBe(400);
}, 120000);
