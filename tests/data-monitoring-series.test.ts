import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";

const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  other = randomUUID(),
  video = randomUUID(),
  secret = randomUUID(),
  key = "series-" + randomUUID();
const database = "monitor_series_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
// The boundary case sends a heartbeat 129 seconds after this minute.
// Keep the entire packet in the past even at the start of a new minute.
const base = Math.floor(Date.now() / 60000) * 60000 - 180000;
const auth = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false;
const endpoint = "/data/v1/monitoring/metrics/";
function grouped(
  metric = "current-concurrent-viewers",
  options: Record<string, string | readonly string[]> = {},
  headers = auth(),
) {
  const params = new URLSearchParams([
    ["dimension", "video_title"],
    ["timeframe[]", String(base / 1000)],
    ["timeframe[]", String(base / 1000 + 15)],
  ]);
  for (const [k, v] of Object.entries(options)) {
    params.delete(k);
    for (const value of typeof v === "string" ? [v] : v)
      params.append(k, value);
  }
  return app.inject({
    url: endpoint + metric + "/breakdown-timeseries?" + params,
    headers,
  });
}
async function seed(
  title: string | null,
  ttff: number | undefined,
  frame = base + 1000,
) {
  const id = randomUUID();
  const events = [
    {
      event: "play",
      viewer_time: frame - 1000,
      view_watch_time: 0,
      view_playing_time_ms_cumulative: 0,
      video_source_bitrate: 1000000,
    },
    {
      event: "playing",
      viewer_time: frame,
      ...(ttff === undefined ? {} : { view_time_to_first_frame: ttff }),
      view_watch_time: 1000,
      view_playing_time_ms_cumulative: 0,
    },
    {
      event: "heartbeat",
      viewer_time: frame + 9000,
      view_watch_time: 10000,
      view_playing_time_ms_cumulative: 9000,
      view_rebuffer_duration: 0,
    },
  ];
  const response = await app.inject({
    method: "POST",
    url: "/",
    payload: {
      metadata: { transmission_timestamp: Date.now() },
      events: events.map((e, i) => ({
        env_key: key,
        view_id: id,
        view_sequence_number: i + 1,
        video_title: title,
        ...e,
      })),
    },
  });
  expect(response.statusCode).toBe(204);
  return id;
}
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? runtime.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? runtime.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Monitoring series fixture'),($2,'Foreign monitoring fixture')",
    [tenant, foreign],
  );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read"]],
    [other, foreign, ["data:read"]],
    [video, tenant, ["video:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), env, [...scopes]],
    );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(secret),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  await seed("Alpha", 50);
  await seed("Alpha", 500);
  await seed("Beta", 20000);
  await seed(null, undefined);
  await seed("Boundary", 100, base + 60000);
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database}`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("returns aligned grouped snapshots, stable per-bucket topN, null labels and native alias", async () => {
  const response = await grouped();
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body).toMatchObject({
    total_row_count: 3,
    timeframe: [base / 1000, base / 1000 + 15],
  });
  expect(body.data.map((p: { date: string }) => Date.parse(p.date))).toEqual([
    base,
    base + 5000,
    base + 10000,
  ]);
  expect(
    body.data[1].values.map(
      (v: { value: string | null; concurrent_viewers: number }) => [
        v.value,
        v.concurrent_viewers,
      ],
    ),
  ).toEqual([
    ["Alpha", 2],
    ["Beta", 1],
    [null, 1],
  ]);
  expect(
    (await grouped("current-concurrent-viewers", { limit: "1" }))
      .json()
      .data[1].values.map((v: { value: string }) => v.value),
  ).toEqual(["Alpha"]);
  expect(
    (
      await grouped("current-concurrent-viewers", {
        order_by: "field",
        order_direction: "asc",
      })
    )
      .json()
      .data[1].values.map((v: { value: string | null }) => v.value),
  ).toEqual(["Alpha", "Beta", null]);
  const native = await app.inject({
    url: (response.raw.req.url ?? "").replace("/data/v1/", "/v1/data/"),
    headers: { authorization: "Bearer " + secret },
  });
  expect(native.json()).toEqual(body);
});
it("preserves all existing metric formulas against single snapshots and applies filters", async () => {
  for (const metric of [
    "current-concurrent-viewers",
    "current-rebuffering-percentage",
    "current-average-bitrate",
    "video-startup-failure-percentage",
    "playback-failure-percentage",
    "exits-before-video-start",
  ]) {
    const series = await grouped(metric);
    expect(series.statusCode).toBe(200);
    const single = await app.inject({
      url:
        endpoint +
        metric +
        "/breakdown?dimension=video_title&timestamp=" +
        (base / 1000 + 5),
      headers: auth(),
    });
    expect(single.statusCode).toBe(200);
    const values = series.json().data[1].values;
    for (const item of single.json().data)
      expect(
        values.find((r: { value: string | null }) => r.value === item.value),
      ).toMatchObject(item);
  }
  const filtered = await grouped("current-concurrent-viewers", {
    "filters[]": ["video_title:Beta"],
  });
  expect(
    filtered.json().data[1].values.map((v: { value: string }) => v.value),
  ).toEqual(["Beta"]);
  const empty = await grouped("current-concurrent-viewers", {
    "filters[]": ["video_title:absent"],
  });
  expect(
    empty
      .json()
      .data.every((p: { values: unknown[] }) => p.values.length === 0),
  ).toBe(true);
});
it("computes per-minute recorded startup distributions without counting repeat samples or losing overflow", async () => {
  const response = await app.inject({
    url: endpoint + "video-startup-time/histogram-timeseries",
    headers: auth(),
  });
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.total_row_count).toBe(30);
  expect(body.meta.bucket_unit).toBe("milliseconds");
  expect(body.meta.buckets.at(-1)).toEqual({ start: 15000, end: null });
  const row = body.data.find(
    (r: { timestamp: string }) => Date.parse(r.timestamp) === base,
  );
  expect(row).toMatchObject({
    sum: 3,
    average: 6850,
    median: 500,
    p95: 18050,
    max_percentage: 1 / 3,
  });
  expect(row.bucket_values.map((b: { count: number }) => b.count)).toEqual([
    1, 0, 1, 0, 0, 0, 0, 1,
  ]);
  expect(
    row.bucket_values.reduce(
      (n: number, b: { percentage: number }) => n + b.percentage,
      0,
    ),
  ).toBeCloseTo(1);
  const next = body.data.find(
    (r: { timestamp: string }) => Date.parse(r.timestamp) === base + 60000,
  );
  expect(next.sum).toBe(1);
  expect(next.bucket_values[1].count).toBe(1);
  expect(body.orilla.coverage).toMatchObject({
    eligible_views: 4,
    unknown_startup_time_views: 1,
  });
  const empty = body.data.find((r: { sum: number }) => r.sum === 0);
  expect(empty).toMatchObject({
    average: null,
    median: null,
    p95: null,
    max_percentage: 0,
  });
  const filtered = await app.inject({
    url:
      endpoint +
      "video-startup-time/histogram-timeseries?" +
      new URLSearchParams([["filters[]", "video_title:Alpha"]]),
    headers: auth(),
  });
  expect(
    filtered
      .json()
      .data.reduce((n: number, r: { sum: number }) => n + r.sum, 0),
  ).toBe(2);
});
it("rejects invalid windows/options and enforces scopes and tenant isolation", async () => {
  expect(
    (
      await app.inject(
        endpoint + "current-concurrent-viewers/breakdown-timeseries",
      )
    ).statusCode,
  ).toBe(401);
  expect(
    (await grouped("current-concurrent-viewers", {}, auth(video))).statusCode,
  ).toBe(403);
  expect(
    (await grouped("current-concurrent-viewers", {}, auth(other)))
      .json()
      .data.every((p: { values: unknown[] }) => !p.values.length),
  ).toBe(true);
  const invalid: Array<Record<string, string | string[]>> = [
    { limit: "101" },
    { order_by: "negative_impact" },
    { dimension: "private" },
    { "timeframe[]": ["11:minutes"] },
    { "timeframe[]": [String(base / 1000 + 5), String(base / 1000)] },
    { timestamp: String(base / 1000) },
    { "filters[]": "video_title:');DROP TABLE data_views;--" },
  ];
  for (const opts of invalid) {
    const r = await grouped("current-concurrent-viewers", opts);
    expect(r.statusCode).toBe(opts["filters[]"] ? 200 : 400);
  }
  expect((await grouped("unknown")).statusCode).toBe(400);
  expect(
    (
      await app.inject({
        url: endpoint + "video-startup-time/histogram-timeseries?timestamp=1",
        headers: auth(),
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        url: endpoint + "private/histogram-timeseries",
        headers: auth(),
      })
    ).statusCode,
  ).toBe(400);
});
it("keeps unknown temporal placement separate and uses half-open minute boundaries", async () => {
  const id = randomUUID(),
    edgeId = await seed("At end", 25, base + 120000);
  try {
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at) VALUES($1,$2,$3,$4,to_timestamp($5),to_timestamp($5+10),now())",
      [
        id,
        tenant,
        randomUUID(),
        JSON.stringify({
          attempted: true,
          firstFrame: true,
          startupTimeMs: 25,
        }),
        base / 1000,
      ],
    );
    const { readMonitoringHistogram } = await import(
      "../apps/api/src/modules/analytics/monitoring-series.js"
    );
    const body = await readMonitoringHistogram(
      "/",
      tenant,
      "video-startup-time",
      base + 120000,
    );
    expect(body.orilla.coverage).toMatchObject({
      eligible_views: 4,
      unknown_startup_time_views: 1,
      unplaced_first_frame_views: 1,
    });
    expect(body.data.reduce((n, row) => n + row.sum, 0)).toBe(4);
  } finally {
    await pool.query(
      "DELETE FROM data_views WHERE tenant_id=$1 AND (id=$2 OR sdk_view_id=$3)",
      [tenant, id, edgeId],
    );
  }
  const defaults = await app.inject({
    url:
      endpoint +
      "current-concurrent-viewers/breakdown-timeseries?dimension=video_title",
    headers: auth(),
  });
  expect(defaults.statusCode).toBe(200);
  expect(defaults.json().data).toHaveLength(12);
  expect(defaults.json().timeframe[1] * 1000).toBeLessThanOrEqual(
    Date.now() - 15000,
  );
  const aligned = await grouped("current-concurrent-viewers", {
    "timeframe[]": [String(base / 1000 + 1), String(base / 1000 + 16)],
  });
  expect(aligned.json().timeframe).toEqual([base / 1000 + 5, base / 1000 + 15]);
});
it("accepts duration windows with fractional-second clocks while rejecting explicit future numeric bounds", async () => {
  const { readMonitoringBreakdownSeries } = await import(
    "../apps/api/src/modules/analytics/monitoring-series.js"
  );
  const now = base + 90123;
  const response = await readMonitoringBreakdownSeries(
    "/?dimension=video_title&timeframe[]=1:minutes",
    tenant,
    "current-concurrent-viewers",
    now,
  );
  expect(response.timeframe).toEqual([base / 1000 + 30, base / 1000 + 90]);
  expect(response.data).toHaveLength(12);
  await expect(
    readMonitoringBreakdownSeries(
      "/?dimension=video_title&timeframe[]=" +
        (base / 1000 + 30) +
        "&timeframe[]=" +
        (base / 1000 + 91),
      tenant,
      "current-concurrent-viewers",
      now,
    ),
  ).rejects.toMatchObject({ statusCode: 400 });
});
it("serves actual official and typed own SDK transports with complete envelopes", async () => {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const official = new Mux({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  const series = await official.data.monitoring.metrics.getBreakdownTimeseries(
    "current-concurrent-viewers",
    {
      dimension: "video_title",
      timeframe: [String(base / 1000), String(base / 1000 + 15)],
    },
  );
  expect(series.data).toHaveLength(3);
  const histogram =
    await official.data.monitoring.metrics.getHistogramTimeseries(
      "video-startup-time",
    );
  expect(histogram.data).toHaveLength(30);
  const own = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const typed = await own.data.monitoring.breakdownTimeseries(
    "current-concurrent-viewers",
    { dimension: "video_title", timeframe: [base / 1000, base / 1000 + 15] },
  );
  expect(typed.data).toEqual(series.data);
  const hist =
    await own.data.monitoring.histogramTimeseries("video-startup-time");
  expect(hist.meta.buckets).toEqual(histogram.meta.buckets);
  expect(hist.orilla.algorithm).toBe("orilla.monitoring-startup.v1");
});
it("rejects excessive candidate populations before aggregation", async () => {
  const env = randomUUID(),
    id = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Monitoring budget fixture')",
    [env],
  );
  try {
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), env, ["data:read"]],
    );
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,first_event_at,last_event_at,last_received_at) SELECT gen_random_uuid(),$1,g::text,to_timestamp($2),to_timestamp($2+10),now() FROM generate_series(1,5001) g",
      [env, base / 1000],
    );
    expect(
      (await grouped("current-concurrent-viewers", {}, auth(id))).statusCode,
    ).toBe(429);
    expect(
      (
        await app.inject({
          url: endpoint + "video-startup-time/histogram-timeseries",
          headers: auth(id),
        })
      ).statusCode,
    ).toBe(429);
  } finally {
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
  }
});
