import { beforeAll, afterAll, beforeEach, afterEach, it, expect } from "vitest";
import { randomUUID, randomInt, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { get } from "node:http";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { createPlaybackSigner } from "../packages/core/assets/playback.js";
import { normalizeImage } from "../packages/media/processing/images.js";

const app = await buildApp(),
  prefix = "usage-media-fixture/" + randomUUID();
const small = Buffer.from("exact-media-body-fixture-1234567890");
let origin: string,
  tenant: string,
  asset: string,
  playback: string,
  token: string;
const url = (file = "segment-1.m4s", grant = token) =>
  `${origin}/media/${playback}/1/${file}?token=${encodeURIComponent(grant)}`;
const receipts = () =>
  pool.query(
    "SELECT * FROM video_delivery_receipts WHERE tenant_id=$1 ORDER BY started_at,id",
    [tenant],
  );
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  for (const [name, body] of [
    ["segment-1.m4s", small],
    ["large.m4s", Buffer.alloc(32 * 1024 * 1024, 7)],
    [
      "index.m3u8",
      Buffer.from(
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.25,\nsegment-1.m4s\n#EXT-X-ENDLIST\n",
      ),
    ],
  ] as const)
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: prefix + "/" + name,
        Body: body,
      }),
    );
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  tenant = randomUUID();
  asset = randomUUID();
  playback = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage media fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files,duration) VALUES($1,$2,$3,'Usage body','fixture.mp4','ready','fixture/source',1,$4,$5,1.25)",
    [
      asset,
      tenant,
      playback,
      prefix,
      JSON.stringify(["segment-1.m4s", "large.m4s", "index.m3u8"]),
    ],
  );
  token = await createPlaybackSigner(config.signingSecret).sign(
    { assetId: asset, tenantId: tenant, playbackId: playback, generation: 1 },
    60,
  );
});
afterEach(async () => {
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
});
afterAll(async () => {
  await app.close();
  const { stopDeliveryReceipts } = await import(
    "../packages/core/usage/usage.js"
  );
  await stopDeliveryReceipts();
  await s3.send(
    new DeleteObjectsCommand({
      Bucket: config.bucket,
      Delete: {
        Objects: ["segment-1.m4s", "large.m4s", "index.m3u8"].map((name) => ({
          Key: prefix + "/" + name,
        })),
      },
    }),
  );
  await pool.end();
});

it("records actual completed body/range bytes and excludes HEAD, bad grants and invalid ranges", async () => {
  const response = await fetch(url());
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(small)).toBe(true);
  await expect
    .poll(
      async () =>
        (await receipts()).rows.filter((row) => row.outcome === "complete")
          .length,
    )
    .toBe(1);
  expect((await receipts()).rows[0]).toMatchObject({
    asset_id: asset,
    generation: 1,
    kind: "segment",
    expected_bytes: String(small.length),
    observed_bytes: String(small.length),
    confirmed_bytes: String(small.length),
  });
  const range = await fetch(url(), { headers: { range: "bytes=2-7" } });
  expect(range.status).toBe(206);
  expect(
    Buffer.from(await range.arrayBuffer()).equals(small.subarray(2, 8)),
  ).toBe(true);
  await expect
    .poll(
      async () =>
        (await receipts()).rows.filter((row) => row.outcome === "complete")
          .length,
    )
    .toBe(2);
  expect(
    (await receipts()).rows.map((row) => row.confirmed_bytes).sort(),
  ).toEqual([String(small.length), "6"].sort());
  for (const [method, grant, headers, status] of [
    ["HEAD", token, {}, 200],
    ["GET", "bad-grant", {}, 401],
    ["GET", token, { range: "bytes=99999-" }, 416],
  ] as const) {
    const r = await fetch(url("segment-1.m4s", grant), { method, headers });
    expect(r.status).toBe(status);
    await r.arrayBuffer();
  }
  expect((await receipts()).rows).toHaveLength(2);
});

it("counts rewritten playlist bytes and treats an interrupted real S3 response as unknown", async () => {
  const playlist = await fetch(url("index.m3u8"));
  expect(playlist.status).toBe(200);
  const text = await playlist.text();
  expect(text).toContain("/segment-1.m4s?token=");
  await expect
    .poll(
      async () =>
        (await receipts()).rows.filter(
          (row) => row.kind === "manifest" && row.outcome === "complete",
        ).length,
    )
    .toBe(1);
  expect((await receipts()).rows[0].confirmed_bytes).toBe(
    String(Buffer.byteLength(text)),
  );
  await new Promise<void>((resolve, reject) => {
    const request = get(url("large.m4s"), (response) => {
      response.once("data", () => {
        response.destroy();
        request.destroy();
        resolve();
      });
      response.on("error", () => {});
    });
    request.on("error", reject);
  });
  await expect
    .poll(
      async () =>
        (await receipts()).rows.filter(
          (row) => row.kind === "segment" && row.outcome === "incomplete",
        ).length,
    )
    .toBe(1);
  const interrupted = (await receipts()).rows.find(
    (row) => row.kind === "segment",
  );
  expect(interrupted).toMatchObject({
    outcome: "incomplete",
    confirmed_bytes: null,
    reason: "client_close",
  });
  expect(Number(interrupted.observed_bytes)).toBeLessThan(32 * 1024 * 1024);
});

it.each(["playlist", "subtitles", "storyboard-json", "storyboard-vtt"])(
  "rejects %s revoked while its durable receipt waits",
  async (kind) => {
    let file = "index.m3u8";
    if (kind === "subtitles") {
      const track = randomUUID();
      await pool.query(
        "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,status) VALUES($1,$2,'subtitles','es','Español','ready')",
        [track, asset],
      );
      file = `text/${track}.m3u8`;
    }
    if (kind.startsWith("storyboard")) {
      const options = normalizeImage("storyboard", "jpg", {}, 1.25, undefined);
      const cacheKey = createHash("sha256")
        .update(JSON.stringify(options))
        .digest("hex");
      await pool.query(
        "INSERT INTO image_cache(asset_id,generation,cache_key,options,status,metadata) VALUES($1,1,$2,$3,'ready',$4)",
        [
          asset,
          cacheKey,
          JSON.stringify(options),
          JSON.stringify({
            tile_width: 160,
            tile_height: 90,
            duration: 1.25,
            tiles: [{ start: 0, x: 0, y: 0 }],
          }),
        ],
      );
      file =
        "images/storyboard." + (kind === "storyboard-json" ? "json" : "vtt");
    }
    const lock = randomInt(1, 1_000_000_000),
      name = "usage_wait_" + randomUUID().replaceAll("-", "");
    const blocker = await pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      await blocker.query("SELECT pg_advisory_lock($1::bigint)", [lock]);
      await pool.query(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_advisory_xact_lock(${lock}::bigint); RETURN NEW; END$$`,
      );
      await pool.query(
        `CREATE TRIGGER ${name} BEFORE INSERT ON video_delivery_receipts FOR EACH ROW WHEN (NEW.asset_id='${asset}'::uuid) EXECUTE FUNCTION ${name}()`,
      );
      pending = fetch(url(file), { signal: AbortSignal.timeout(5000) });
      await expect
        .poll(
          async () =>
            Number(
              (
                await pool.query(
                  "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=$1 AND NOT granted",
                  [lock],
                )
              ).rows[0].n,
            ),
          { timeout: 3000, interval: 10 },
        )
        .toBeGreaterThan(0);
      await pool.query("UPDATE assets SET status='errored' WHERE id=$1", [
        asset,
      ]);
      await blocker.query("SELECT pg_advisory_unlock($1::bigint)", [lock]);
      const response = await pending;
      await response.arrayBuffer();
      expect(response.status).toBe(404);
      expect((await receipts()).rows).toHaveLength(0);
    } finally {
      await blocker.query("SELECT pg_advisory_unlock_all()");
      blocker.release();
      if (pending) await pending.then((r) => r.arrayBuffer()).catch(() => {});
      await pool.query(
        `DROP TRIGGER IF EXISTS ${name} ON video_delivery_receipts`,
      );
      await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  },
);
