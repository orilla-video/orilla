import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { processEncoding } from "../apps/worker/src/index.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { deletePrefix } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const tenant = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  ids: string[] = [];
const app = await buildApp();
let sdk: Mux, dir: string;
const auth = {
  authorization:
    "Basic " + Buffer.from(`${token}:${secret}`).toString("base64"),
};
const job = (assetId: string) =>
  ({
    data: { assetId, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Video profile test",
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), tenant, ["video:read", "video:write"]],
  );
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "video-profile-api-"));
});
afterAll(async () => {
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  await pool.query("DELETE FROM direct_uploads WHERE tenant_id=$1", [tenant]);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function fixture(name: string, size: string, rate: string) {
  const path = join(dir, name + ".mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=${rate}`,
    "-t",
    "0.3",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-threads",
    "2",
    path,
  ]);
  return path;
}
it("carries an SDK upload 4K cap through real worker outputs, ready response and webhook", async () => {
  const u = await sdk.video.uploads.create({
    cors_origin: "*",
    new_asset_settings: {
      max_resolution_tier: "2160p",
      playback_policies: ["public"],
    },
  });
  const url = new URL(u.url!),
    file = await fixture("4k", "3840x2160", "60");
  const sent = await app.inject({
    method: "PUT",
    url: url.pathname + url.search,
    headers: { "content-type": "video/mp4" },
    payload: await readFile(file),
  });
  expect(sent.statusCode).toBe(200);
  const uploaded = await sdk.video.uploads.retrieve(u.id!),
    id = uploaded.asset_id!;
  ids.push(id);
  const preparing = await sdk.video.assets.retrieve(id);
  expect(preparing.max_resolution_tier).toBe("2160p");
  expect(preparing.resolution_tier).toBeUndefined();
  expect(preparing.max_stored_frame_rate).toBeUndefined();
  await processEncoding(job(id));
  const ready = await sdk.video.assets.retrieve(id);
  expect(ready).toMatchObject({
    status: "ready",
    max_resolution_tier: "2160p",
    resolution_tier: "2160p",
    max_stored_frame_rate: 60,
  });
  expect(ready.tracks!.find((t) => t.type === "video")).toMatchObject({
    max_width: 3840,
    max_height: 2160,
    max_frame_rate: 60,
  });
  const stream = await app.inject(`/stream/${ready.playback_ids![0].id}.m3u8`);
  expect(stream.statusCode).toBe(200);
  expect(stream.body).toContain("RESOLUTION=3840x2160,FRAME-RATE=60.000");
  const events = await pool.query(
    "SELECT payload->'data' AS data FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.ready' AND payload->'data'->>'id'=$2",
    [tenant, id],
  );
  expect(events.rows).toHaveLength(1);
  expect(events.rows[0].data).toMatchObject({
    resolution_tier: "2160p",
    max_stored_frame_rate: 60,
  });
  await expect(
    sdk.video.assets.update(id, { max_resolution_tier: "1080p" } as never),
  ).rejects.toMatchObject({ status: 400 });
}, 120000);
it("separates requested cap from delivered area tier on imports and defaults to 1080p", async () => {
  for (const cap of [undefined, "1440p", "2160p"] as const) {
    const a = await sdk.video.assets.create({
      inputs: [{ url: "https://example.com/video.mp4" }],
      ...(cap ? { max_resolution_tier: cap } : {}),
    });
    ids.push(a.id);
    expect(a.max_resolution_tier).toBe(cap ?? "1080p");
    const file = await fixture(
      "import-" + (cap ?? "default"),
      cap === "1440p" ? "2560x1440" : "320x180",
      "60000/1001",
    );
    await processEncoding(job(a.id), async (_url, dest) => {
      await copyFile(file, dest);
      return (await readFile(file)).length;
    });
    const ready = await sdk.video.assets.retrieve(a.id);
    expect(ready.status).toBe("ready");
    expect(ready.resolution_tier).toBe(cap === "1440p" ? "1440p" : "720p");
    expect(ready.max_stored_frame_rate).toBeCloseTo(59.94006, 4);
  }
}, 120000);
it("rejects invalid caps and invented FPS request parameters before enqueuing work", async () => {
  for (const settings of [
    { max_resolution_tier: "720p" },
    { max_resolution_tier: "4320p" },
    { max_frame_rate: 60 },
  ]) {
    const r = await app.inject({
      method: "POST",
      url: "/video/v1/uploads",
      headers: auth,
      payload: { cors_origin: "*", new_asset_settings: settings },
    });
    expect(r.statusCode).toBe(400);
  }
});
