import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
const app = await buildApp(),
  paths: string[] = [];
let tenant: string,
  asset: string,
  playback: string,
  publicId: string,
  baseURL: string,
  sdk: Orilla,
  mux: Mux,
  authorization: string;
const video = "curso/introducción 🎥";
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app.addHook("onRequest", async (req) => {
    paths.push(req.url);
  });
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  tenant = randomUUID();
  asset = randomUUID();
  playback = randomUUID();
  publicId = "pid-" + randomUUID();
  const token = randomUUID(),
    secret = randomUUID(),
    key = "engagement-sdk-" + randomUUID();
  paths.length = 0;
  authorization =
    "Basic " + Buffer.from(token + ":" + secret).toString("base64");
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data engagement SDK fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,ARRAY['data:read'])",
    [token, tenant, digest(secret)],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed) VALUES($1,$2,$3,'SDK engagement fixture','fixture.mp4','ready','engagement-sdk-fixture',1,10,true)",
    [asset, tenant, playback],
  );
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [publicId, asset],
  );
  const now = Date.now();
  for (let i = 0; i < 5; i++)
    await ingestData({
      metadata: { transmission_timestamp: now },
      events: [
        {
          ake: key,
          xid: randomUUID(),
          xsqno: 1,
          uti: now,
          e: "viewstart",
          vid: video,
          vasid: asset,
          vpbid: i === 0 ? playback : publicId,
          vsodu: 10000,
          vpbrg: '["0:2000","8000:10000","0:1000"]',
        },
      ],
    });
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  mux = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterEach(async () => {
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("actual Mux SDK uses all six real routes and preserves their canonical envelopes and escaped video IDs", async () => {
  for (const [resource, id, target] of [
    [mux.data.engagement.assets, asset, "assets"],
    [mux.data.engagement.videos, video, "videos"],
    [mux.data.engagement.playbackIds, publicId, "playback-ids"],
  ] as const) {
    const heatmap = await resource.heatmap(id, { timeframe: ["7:days"] });
    expect(heatmap.data.heatmap).toEqual([2, 1, 0, 0, 0, 0, 0, 0, 1, 1]);
    expect(heatmap.total_row_count).toBe(1);
    expect(heatmap.timeframe).toHaveLength(2);
    const hotspots = await resource.hotspots(id, {
      limit: 1,
      order_direction: "asc",
      timeframe: ["7:days"],
    });
    expect(Array.isArray(hotspots.data.hotspots)).toBe(true);
    expect(paths.at(-2)?.split("?")[0]).toBe(
      `/data/v1/engagement/${target}/${encodeURIComponent(id)}/heatmap`,
    );
    expect(
      new URL(paths.at(-1)!, "http://local").searchParams.getAll("timeframe[]"),
    ).toEqual(["7:days"]);
  }
  expect(paths).toHaveLength(6);
  // Native IDs are UUID resources: changing UUID letter case must not lose their cohort.
  expect(
    await mux.data.engagement.assets.heatmap(asset.toUpperCase()),
  ).toMatchObject({ orilla: { selected_views: 5, eligible_views: 5 } });
  expect(
    await mux.data.engagement.playbackIds.heatmap(playback.toUpperCase()),
  ).toMatchObject({ orilla: { selected_views: 1, eligible_views: 1 } });
});

it("own SDK exposes typed full envelopes and rejects unsupported identifiers/options before transport", async () => {
  const capabilities = await sdk.data.capabilities();
  expect(capabilities).toMatchObject({
    engagement: {
      algorithm: "orilla.playback-ranges.v1",
      max_views: 100000,
      max_ranges: 1000000,
    },
  });
  expect(capabilities.unsupported).not.toContain("heatmaps");
  for (const [resource, id] of [
    [sdk.data.engagement.assets, asset],
    [sdk.data.engagement.videos, video],
    [sdk.data.engagement.playbackIds, publicId],
  ] as const) {
    const heatmap = await resource.heatmap(id, { timeframe: ["7:days"] });
    expect(heatmap.data.heatmap).toEqual([2, 1, 0, 0, 0, 0, 0, 0, 1, 1]);
    expect(heatmap.orilla.retention).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 1, 1]);
    expect(heatmap.orilla.status).toBe("ready");
    expect(
      (await resource.hotspots(id, { limit: 1 })).data.hotspots.length,
    ).toBeLessThanOrEqual(1);
  }
  const end = Math.ceil(Date.now() / 1000) + 10,
    begin = end - 3600;
  expect(
    await sdk.data.engagement.videos.heatmap(video, {
      timeframe: [begin, end],
    }),
  ).toEqual(
    await mux.data.engagement.videos.heatmap(video, {
      timeframe: [String(begin), String(end)],
    }),
  );
  const count = paths.length;
  expect(() => sdk.data.engagement.assets.heatmap("not-an-asset")).toThrow(
    TypeError,
  );
  expect(() => sdk.data.engagement.videos.heatmap("")).toThrow(TypeError);
  expect(() =>
    sdk.data.engagement.videos.heatmap(video, {
      filters: ["video_id:x"],
    } as any),
  ).toThrow(TypeError);
  expect(() =>
    sdk.data.engagement.videos.hotspots(video, { limit: 0 }),
  ).toThrow(TypeError);
  expect(paths).toHaveLength(count);
});

it("routes full-length ASCII and Unicode video IDs and playback IDs through actual own and Mux clients", async () => {
  const key = (
    await pool.query(
      "SELECT collection_key FROM data_collection_keys WHERE tenant_id=$1",
      [tenant],
    )
  ).rows[0].collection_key;
  const longPlayback = "p".repeat(128);
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [longPlayback, asset],
  );
  const ids = ["v".repeat(101), "z".repeat(128), "課".repeat(128)],
    now = Date.now();
  for (const id of ids)
    await ingestData({
      metadata: { transmission_timestamp: now },
      events: [
        {
          ake: key,
          xid: randomUUID(),
          xsqno: 1,
          uti: now,
          e: "viewstart",
          vid: id,
          vasid: asset,
          vpbid: longPlayback,
          vsodu: 10000,
          vpbrg: '["0:1000"]',
        },
      ],
    });
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  for (const id of ids)
    for (const resource of [
      sdk.data.engagement.videos,
      mux.data.engagement.videos,
    ]) {
      expect(await resource.heatmap(id)).toMatchObject({
        data: { video_id: id, heatmap: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        orilla: { eligible_views: 1 },
      });
      expect(await resource.hotspots(id)).toMatchObject({
        data: { video_id: id, hotspots: [] },
        total_row_count: 0,
      });
    }
  for (const resource of [
    sdk.data.engagement.playbackIds,
    mux.data.engagement.playbackIds,
  ])
    expect(await resource.heatmap(longPlayback)).toMatchObject({
      data: { playback_id: longPlayback },
      orilla: { eligible_views: 3 },
    });
  await expect(
    mux.data.engagement.videos.heatmap("x".repeat(129)),
  ).rejects.toMatchObject({ status: 400 });
});

it("round-trips retained dot-segment IDs without colliding with literal percent sequences or the lookup placeholder", async () => {
  const key = (
      await pool.query(
        "SELECT collection_key FROM data_collection_keys WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].collection_key,
    now = Date.now();
  for (const [index, id] of [
    ".",
    "..",
    "%2E",
    "%2e",
    "%2E%2E",
    "_",
  ].entries()) {
    await ingestData({
      metadata: { transmission_timestamp: now },
      events: [
        {
          ake: key,
          xid: randomUUID(),
          xsqno: 1,
          uti: now,
          e: "viewstart",
          vid: id,
          vsodu: 10000,
          vpbrg: JSON.stringify([`0:${(index + 1) * 1000}`]),
        },
      ],
    });
  }
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  for (const [index, id] of [
    ".",
    "..",
    "%2E",
    "%2e",
    "%2E%2E",
    "_",
  ].entries()) {
    const map = await sdk.data.engagement.videos.heatmap(id);
    expect(map.data.video_id).toBe(id);
    expect(map.orilla.eligible_views).toBe(1);
    expect(map.data.heatmap.reduce((a, b) => a + b, 0)).toBe(index + 1);
    expect((await sdk.data.engagement.videos.hotspots(id)).data.video_id).toBe(
      id,
    );
    // Mux's URL client also needs the explicit owned query lookup for dot segments.
    const response =
      id === "." || id === ".."
        ? await mux.data.engagement.videos.heatmap(
            "_",
            {},
            { query: { orilla_video_id: id } },
          )
        : await mux.data.engagement.videos.heatmap(id);
    expect(response.data.video_id).toBe(id);
    expect(response.data.heatmap).toEqual(map.data.heatmap);
  }
  for (const path of [
    "/videos/_/heatmap?orilla_video_id=x",
    "/videos/x/heatmap?orilla_video_id=.",
    "/assets/" + asset + "/heatmap?orilla_video_id=.",
    "/videos/_/heatmap?orilla_video_id=.&orilla_video_id=..",
  ]) {
    const response = await fetch(baseURL + "/data/v1/engagement" + path, {
      headers: { authorization },
    });
    expect(response.status, path).toBe(400);
  }
});
