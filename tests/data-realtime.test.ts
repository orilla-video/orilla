import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { Orilla } from "../packages/sdk/src/index.js";
import Mux from "@mux/ts";
const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  other = randomUUID(),
  video = randomUUID(),
  revoked = randomUUID(),
  secret = randomUUID(),
  key = "realtime-" + randomUUID();
const base = Math.floor(Date.now() / 60000) * 60000 - 60000,
  metric = "current-concurrent-viewers";
const basic = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const app = await buildApp();
function url(kind: string, prefix = "/data/v1/realtime") {
  return (
    prefix +
    (kind === "metrics" || kind === "dimensions"
      ? "/" + kind
      : "/metrics/" +
        (kind === "histogram-timeseries" ? "video-startup-time" : metric) +
        "/" +
        kind)
  );
}
function query(
  path: string,
  params: Record<string, string | number | readonly string[]> = {},
  headers: Record<string, string> = basic(),
) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    for (const value of Array.isArray(v) ? v : [v]) q.append(k, String(value));
  return app.inject({ url: path + "?" + q, headers });
}
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Realtime fixture'),($2,'Foreign realtime fixture')",
    [tenant, foreign],
  );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read"]],
    [other, foreign, ["data:read"]],
    [video, tenant, ["video:read"]],
    [revoked, tenant, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), env, [...scopes]],
    );
  await pool.query("UPDATE access_tokens SET revoked_at=now() WHERE id=$1", [
    revoked,
  ]);
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(secret),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  for (const [title, bitrate] of [
    ["A", 1000000],
    ["Z", 3000000],
    ["Z", 3000000],
    [null, undefined],
  ] as const) {
    const viewId = randomUUID();
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events: [
        {
          event: "play",
          viewer_time: base - 1000,
          view_watch_time: 0,
          view_playing_time_ms_cumulative: 0,
          ...(bitrate ? { video_source_bitrate: bitrate } : {}),
        },
        {
          event: "playing",
          viewer_time: base,
          view_time_to_first_frame: 600,
          view_watch_time: 1000,
          view_playing_time_ms_cumulative: 0,
        },
        {
          event: "heartbeat",
          viewer_time: base + 5000,
          view_watch_time: 6000,
          view_playing_time_ms_cumulative: 5000,
        },
      ].map((event, i) => ({
        env_key: key,
        view_id: viewId,
        view_sequence_number: i + 1,
        video_title: title,
        ...event,
      })),
    });
  }
});
afterAll(async () => {
  try {
    await app.close();
    await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
      [tenant, foreign],
    ]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [tenant, foreign],
    ]);
  } finally {
    await pool.end();
  }
});

it("discovers legacy scalar and histogram metrics plus actual collected dimensions", async () => {
  const response = await query(url("metrics"));
  expect(response.statusCode).toBe(200);
  expect(response.json().data.map((x: { name: string }) => x.name)).toEqual([
    "current-concurrent-viewers",
    "current-rebuffering-percentage",
    "current-average-bitrate",
    "playback-failure-percentage",
    "exits-before-video-start",
    "video-startup-time",
  ]);
  const dims = await query(url("dimensions"));
  expect(dims.statusCode).toBe(200);
  expect(dims.json()).toEqual(
    (await query("/data/v1/monitoring/dimensions")).json(),
  );
});
it("reuses snapshots and translates canonical legacy sorting by value, views and field", async () => {
  const params = { timestamp: base / 1000 + 5, dimension: "video_title" };
  const result = await query(url("breakdown"), params);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual(
    (
      await query(
        "/data/v1/monitoring/metrics/" + metric + "/breakdown",
        params,
      )
    ).json(),
  );
  const labels = (r: Awaited<ReturnType<typeof query>>) =>
    r.json().data.map((x: { value: string | null }) => x.value);
  expect(
    labels(await query(url("breakdown"), { ...params, order_by: "views" })),
  ).toEqual(["Z", "A", null]);
  expect(
    labels(
      await query(url("breakdown"), {
        ...params,
        order_by: "field",
        order_direction: "asc",
      }),
    ),
  ).toEqual(["A", "Z", null]);
  const bitrate = "/data/v1/realtime/metrics/current-average-bitrate/breakdown";
  expect(
    labels(
      await query(bitrate, {
        ...params,
        order_by: "value",
        order_direction: "asc",
      }),
    ),
  ).toEqual(["A", "Z", null]);
  const filtered = await query(url("breakdown"), {
    ...params,
    "filters[]": ["video_title:A"],
  });
  expect(labels(filtered)).toEqual(["A"]);
});
it("serves scoped native aliases and blocks invalid or revoked credentials for every legacy route", async () => {
  for (const kind of [
    "metrics",
    "dimensions",
    "breakdown",
    "timeseries",
    "histogram-timeseries",
  ]) {
    const args: Record<string, string | number> =
      kind === "breakdown"
        ? { dimension: "video_title", timestamp: base / 1000 + 5 }
        : kind === "timeseries"
          ? { timestamp: base / 1000 }
          : {};
    expect((await query(url(kind), args, {})).statusCode).toBe(401);
    expect((await query(url(kind), args, basic(video))).statusCode).toBe(403);
    expect((await query(url(kind), args, basic(revoked))).statusCode).toBe(401);
    const native = await query(url(kind, "/v1/data/realtime"), args, {
      authorization: "Bearer " + secret,
    });
    expect(native.statusCode).toBe(200);
    expect(native.headers["cache-control"]).toBe("no-store");
  }
  expect(
    (
      await query(
        url("breakdown"),
        { dimension: "video_title", timestamp: base / 1000 + 5 },
        basic(other),
      )
    ).json().data,
  ).toEqual([]);
  const foreignHist = await query(
    url("histogram-timeseries"),
    {},
    basic(other),
  );
  expect(foreignHist.json().orilla.coverage.eligible_views).toBe(0);
});
it("preserves empty/unknown responses and rejects unsupported scalar or histogram options", async () => {
  const response = await query(url("timeseries"), { timestamp: base / 1000 });
  expect(response.statusCode).toBe(200);
  const canonical = await query(
    "/data/v1/monitoring/metrics/" + metric + "/timeseries",
    { timestamp: base / 1000 },
  );
  expect(response.json().data.slice(0, 4)).toEqual(
    canonical.json().data.slice(0, 4),
  );
  const empty = await query(url("timeseries"), {
    timestamp: base / 1000,
    "filters[]": ["video_title:absent"],
  });
  expect(empty.json().data.every((p: { value: number }) => p.value === 0)).toBe(
    true,
  );
  const invalid: Array<Record<string, string | readonly string[]>> = [
    { dimension: "private" },
    { dimension: "video_title", order_by: "negative_impact" },
    { dimension: "video_title", order_by: ["views", "field"] },
    { dimension: "video_title", timestamp: "1" },
  ];
  for (const params of invalid)
    expect((await query(url("breakdown"), params)).statusCode).toBe(400);
  expect(
    (
      await query(
        "/data/v1/realtime/metrics/video-startup-failure-percentage/timeseries",
      )
    ).statusCode,
  ).toBe(400);
  expect(
    (await query(url("histogram-timeseries"), { timestamp: base / 1000 }))
      .statusCode,
  ).toBe(400);
});
it("supports all five actual official SDK calls and own SDK full histogram envelopes", async () => {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const official = new Mux({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  expect(
    (await official.data.realTime.listMetrics()).data.map((x) => x.name),
  ).toContain("video-startup-time");
  expect(
    (await official.data.realTime.listDimensions()).data.map((x) => x.name),
  ).toContain("video_title");
  const breakdown = await official.data.realTime.retrieveBreakdown(metric, {
    dimension: "video_title",
    timestamp: base / 1000 + 5,
    order_by: "views",
  });
  expect(breakdown.data[0]).toMatchObject({
    value: "Z",
    concurrent_viewers: 2,
  });
  expect(
    (
      await official.data.realTime.retrieveTimeseries(metric, {
        timestamp: base / 1000,
      })
    ).data[1].value,
  ).toBe(4);
  const histogram =
    await official.data.realTime.retrieveHistogramTimeseries(
      "video-startup-time",
    );
  expect(histogram.data.reduce((n, x) => n + x.sum, 0)).toBe(4);
  const own = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  expect((await own.data.realtime.metrics()).data).toHaveLength(6);
  expect(
    (await own.data.realtime.dimensions()).data.map((x) => x.name),
  ).toContain("video_title");
  expect(
    (
      await own.data.realtime.breakdown(metric, {
        dimension: "video_title",
        timestamp: base / 1000 + 5,
        order_by: "views",
      })
    ).data,
  ).toEqual(breakdown.data);
  expect(
    (await own.data.realtime.timeseries(metric, { timestamp: base / 1000 }))
      .data[1].value,
  ).toBe(4);
  const hist =
    await own.data.realtime.histogramTimeseries("video-startup-time");
  expect(hist.meta).toEqual(histogram.meta);
  expect(hist.orilla.coverage.eligible_views).toBe(4);
});
it("marks the five route families deprecated and removes the resolved capability gap", async () => {
  const paths = app.swagger().paths ?? {};
  for (const kind of [
    "metrics",
    "dimensions",
    "breakdown",
    "timeseries",
    "histogram-timeseries",
  ]) {
    const path =
      kind === "metrics" || kind === "dimensions"
        ? "/data/v1/realtime/" + kind
        : "/data/v1/realtime/metrics/{metric}/" + kind;
    expect(paths[path]?.get?.deprecated).toBe(true);
  }
  const response = await query("/data/v1/capabilities");
  expect(response.statusCode).toBe(200);
  expect(response.json().data.unsupported).not.toContain("realtime_aliases");
});
