import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { buildApp } from "../apps/api/src/app.js";
import { createPlaybackSigner } from "../packages/core/assets/playback.js";
import { stopDeliveryReceipts } from "../packages/core/usage/usage.js";
import { processUsageScan } from "../apps/worker/src/jobs/usage.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";

const app = await buildApp(),
  tenant = randomUUID(),
  asset = randomUUID(),
  playback = randomUUID(),
  tokenId = randomUUID(),
  secret = randomUUID();
const prefix = `assets/${asset}/outputs/1/catalog-runtime`,
  objects: string[] = [];
let dir: string | undefined, origin: string;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  dir = await mkdtemp(join(tmpdir(), "usage-catalog-"));
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=24",
    "-t",
    "2.125",
    "-an",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-g",
    "24",
    "-sc_threshold",
    "0",
    "-f",
    "hls",
    "-hls_time",
    "1",
    "-hls_playlist_type",
    "vod",
    "-hls_segment_type",
    "fmp4",
    "-hls_fmp4_init_filename",
    "init.mp4",
    "-hls_segment_filename",
    join(dir, "segment-%02d.m4s"),
    join(dir, "index.m3u8"),
  ]);
  const files = await readdir(dir);
  for (const file of files) {
    const key = prefix + "/v180/" + file;
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: await readFile(join(dir, file)),
      }),
    );
    objects.push(key);
  }
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage catalog runtime fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,ARRAY['video:read'])",
    [tokenId, createHash("sha256").update(secret).digest("hex"), tenant],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,duration,variants) VALUES($1,$2,$3,'Catalog runtime','fixture.mp4','ready',$4,1,$5,$6,2.125,$7)",
    [
      asset,
      tenant,
      playback,
      `assets/${asset}/source`,
      prefix,
      JSON.stringify(files.map((file) => "v180/" + file)),
      JSON.stringify([
        { name: "v180", width: 320, height: 180, bandwidth: 200000 },
      ]),
    ],
  );
  await processUsageScan({ assetId: asset, generation: 1 });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const grant = await createPlaybackSigner(config.signingSecret).sign(
    { assetId: asset, tenantId: tenant, playbackId: playback, generation: 1 },
    60,
  );
  for (const file of files.filter((file) => file.endsWith(".m4s"))) {
    const response = await fetch(
      `${origin}/media/${playback}/1/v180/${file}?token=${grant}`,
    );
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  const partial = await fetch(
    `${origin}/media/${playback}/1/v180/segment-00.m4s?token=${grant}`,
    { headers: { range: "bytes=0-1" } },
  );
  expect(partial.status).toBe(206);
  await partial.arrayBuffer();
}, 30000);
afterAll(async () => {
  await app.close();
  await stopDeliveryReceipts();
  if (objects.length)
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: config.bucket,
        Delete: { Objects: objects.map((Key) => ({ Key })) },
      }),
    );
  if (dir) await rm(dir, { recursive: true, force: true });
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
});
it("attributes actual encoded HLS durations and leaves a byte range duration unknown", async () => {
  await expect
    .poll(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM video_delivery_receipts WHERE asset_id=$1 AND outcome='complete'",
            [asset],
          )
        ).rows[0].n,
    )
    .toBe(4);
  const rows = (
    await pool.query(
      "SELECT expected_bytes,media_duration_ms,resolution_tier FROM video_delivery_receipts WHERE asset_id=$1",
      [asset],
    )
  ).rows;
  expect(
    rows
      .filter((row) => row.expected_bytes !== "2")
      .map((row) => row.media_duration_ms)
      .sort((a, b) => a - b),
  ).toEqual([125, 1000, 1000]);
  expect(
    rows.find((row) => row.expected_bytes === "2").media_duration_ms,
  ).toBeNull();
  expect(rows.every((row) => row.resolution_tier === "720p")).toBe(true);
});
it("supports official Mux SDK delivery usage iteration with a bounded terminal page", async () => {
  await expect
    .poll(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM video_delivery_receipts WHERE asset_id=$1 AND outcome='complete'",
            [asset],
          )
        ).rows[0].n,
    )
    .toBe(4);
  let requests = 0;
  const client = new Mux({
    baseURL: origin,
    tokenId,
    tokenSecret: secret,
    fetch: async (input, init) => {
      if (++requests > 4) throw Error("SDK pagination did not terminate");
      return fetch(input, init);
    },
  });
  const data = [];
  for await (const row of client.video.deliveryUsage.list({
    asset_id: asset,
    limit: 1,
    timeframe: [String(Date.now() / 1000 - 60), String(Date.now() / 1000 + 1)],
  }))
    data.push(row);
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({
    asset_id: asset,
    asset_duration: 2.125,
    asset_resolution_tier: "720p",
    asset_state: "ready",
    delivered_seconds: 2.125,
    delivered_seconds_by_resolution: { tier_720p: 2.125 },
  });
  expect(requests).toBe(2);
  const query = new URLSearchParams({
    asset_id: asset,
    "timeframe[]": "24:hours",
  });
  const headers = {
    authorization:
      "Basic " + Buffer.from(tokenId + ":" + secret).toString("base64"),
  };
  const coverage = (
    await app.inject({ url: "/video/v1/delivery-usage?" + query, headers })
  ).json();
  expect(coverage.orilla.coverage).toMatchObject({
    classified_completed_requests: 3,
    excluded_completed_requests: 1,
  });
  const defaults = (
    await app.inject({
      url: "/video/v1/delivery-usage?asset_id=" + asset,
      headers,
    })
  ).json();
  expect(defaults.data).toEqual([]);
  expect(defaults.timeframe[1] - defaults.timeframe[0]).toBe(3600);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  const deleted = [];
  for await (const row of client.video.deliveryUsage.list({
    asset_id: asset,
    limit: 1,
    timeframe: [String(Date.now() / 1000 - 60), String(Date.now() / 1000 + 1)],
  }))
    deleted.push(row);
  expect(deleted).toHaveLength(1);
  expect(deleted[0]).toMatchObject({
    asset_id: asset,
    asset_state: "deleted",
    delivered_seconds: 2.125,
  });
  expect(requests).toBe(4);
});
