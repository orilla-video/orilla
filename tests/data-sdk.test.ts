import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { Orilla, OrillaAPIError } from "../packages/sdk/src/index.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";

const app = await buildApp(),
  tenant = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  readToken = randomUUID();
let sdk: Orilla, reader: Orilla, collection: string, viewId: string;
const now = Math.floor(Date.now() / 1000),
  timeframe = [now - 60, now + 1] as [number, number];
const seen: string[] = [];
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data own SDK fixture')",
    [tenant],
  );
  for (const [id, scopes] of [
    [token, ["data:read", "data:write"]],
    [readToken, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), tenant, scopes],
    );
  app.addHook("onRequest", async (req) => {
    seen.push(req.url);
  });
  const baseURL = await app.listen({ port: 0, host: "127.0.0.1" });
  sdk = new Orilla({ baseURL, tokenId: token, tokenSecret: secret });
  reader = new Orilla({ baseURL, tokenId: readToken, tokenSecret: secret });
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
});

it("creates an ingest-only collection key through the own data resource", async () => {
  const created = await sdk.data.collectionKeys.create({ name: "Website" });
  collection = created.collection_key;
  expect(created).toMatchObject({ name: "Website", publishable: true });
  expect(
    (await sdk.data.collectionKeys.list()).data.map((k) => k.id),
  ).toContain(created.id);
  await expect(
    reader.data.collectionKeys.create({ name: "Denied" }),
  ).rejects.toMatchObject({ status: 403 });
});
it("queries a real stored view with repeated-array filters and preserves time/metric envelopes", async () => {
  const clientTime = now * 1000 - 1000,
    id = randomUUID();
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: collection,
        view_id: id,
        view_sequence_number: 1,
        viewer_time: clientTime,
        event: "viewend",
        view_start: clientTime - 1000,
        video_id: "video-a",
        video_title: "Episode: one + two",
        viewer_user_id: "ephemeral",
        view_time_to_first_frame: 25,
        view_watch_time: 1000,
        view_playing_time_ms_cumulative: 975,
      },
    ],
  });
  await pool.query(
    "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE tenant_id=$1",
    [tenant],
  );
  const list = await sdk.data.views.list({
    timeframe,
    filters: ["video_id:video-a", "video_title:Episode: one + two"],
    limit: 1,
    page: 1,
  });
  expect(list.data).toHaveLength(1);
  expect(list.total_row_count).toBe(1);
  expect(list.timeframe).toEqual(timeframe);
  viewId = list.data[0].id;
  const url = new URL(
    seen.find((url) => url.startsWith("/data/v1/video-views?"))!,
    "http://local",
  );
  expect(url.searchParams.getAll("filters[]")).toEqual([
    "video_id:video-a",
    "video_title:Episode: one + two",
  ]);
  expect(url.searchParams.getAll("timeframe[]")).toEqual(timeframe.map(String));
  const detail = await sdk.data.views.retrieve(viewId);
  expect(detail.view_playing_time).toBe("975");
  expect(detail.events[0].name).toBe("viewend");
  const metric = await sdk.data.metrics.overall("video_startup_time", {
    timeframe,
    metric_filters: ["video_startup_time>=20"],
  });
  expect(metric.data.value).toBe(25);
  expect(metric.meta?.unit).toBe("ms");
  expect(
    (
      await sdk.data.metrics.timeseries("views", {
        timeframe,
        group_by: "minute",
      })
    ).data.length,
  ).toBeGreaterThan(0);
  expect(
    (
      await sdk.data.metrics.breakdown("views", {
        timeframe,
        group_by: "video_title",
      })
    ).data[0].field,
  ).toBe("Episode: one + two");
});
it("exposes dimensions/errors/monitoring/capabilities on the same authenticated own host", async () => {
  expect((await sdk.data.dimensions.list({ timeframe })).data.basic).toContain(
    "video_id",
  );
  expect(
    (await sdk.data.dimensions.values("video_id", { timeframe })).data[0].value,
  ).toBe("video-a");
  expect((await sdk.data.errors.list({ timeframe })).data).toEqual([]);
  expect(
    (await sdk.data.monitoring.metrics()).data.some(
      (m) => m.name === "current-concurrent-viewers",
    ),
  ).toBe(true);
  expect(
    (await sdk.data.monitoring.dimensions()).data.some(
      (d) => d.name === "video_id",
    ),
  ).toBe(true);
  expect(
    (
      await sdk.data.monitoring.timeseries("current-concurrent-viewers", {
        timestamp: now - 30,
      })
    ).data.length,
  ).toBeGreaterThan(0);
  expect(
    (
      await sdk.data.monitoring.breakdown("current-concurrent-viewers", {
        dimension: "video_id",
      })
    ).data,
  ).toEqual([]);
  expect((await sdk.data.capabilities()).retention_days).toBe(30);
  await expect(sdk.assets.list()).rejects.toMatchObject({ status: 403 });
});
it("retains typed errors and cancellation and deletes keys without a response body", async () => {
  await expect(
    sdk.data.metrics.overall("video_startup_time", {
      timeframe,
      filters: ["page_url:private"],
    }),
  ).rejects.toBeInstanceOf(OrillaAPIError);
  const abort = new AbortController();
  abort.abort();
  await expect(
    sdk.data.views.list(undefined, { signal: abort.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  const key = (await sdk.data.collectionKeys.list()).data[0];
  await expect(sdk.data.collectionKeys.delete(key.id)).resolves.toBeUndefined();
});
