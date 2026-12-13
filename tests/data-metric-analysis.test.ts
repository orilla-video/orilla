import { beforeAll, afterAll, it, expect, vi } from "vitest";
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
  secret = randomUUID();
const database = "metric_analysis_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
const base = Math.floor(Date.now() / 1000) * 1000 - 600000;
const basic = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false;
const insight = "/data/v1/metrics/video_startup_time/insights",
  comparison = "/data/v1/metrics/comparison";
const params = (extra: Record<string, string | readonly string[]> = {}) => {
  const q = new URLSearchParams([
    ["timeframe[]", String(base / 1000)],
    ["timeframe[]", String(base / 1000 + 30)],
    ["filters[]", "video_series:cohort"],
  ]);
  for (const [k, v] of Object.entries(extra)) {
    q.delete(k);
    for (const value of typeof v === "string" ? [v] : v) q.append(k, value);
  }
  return q;
};
const get = (
  path = comparison,
  extra: Record<string, string | readonly string[]> = {},
  headers: Record<string, string> = basic(),
) => app.inject({ url: path + "?" + params(extra), headers });
async function seed(
  browser: string | null,
  ttff: number | null,
  series = "cohort",
  start = base + 1000,
  end = base + 20000,
  playing: number | null = 10000,
  viewer: string | null | undefined = undefined,
) {
  const projection = {
    errors: [],
    hasFatalError: false,
    viewId: randomUUID(),
    videoId: "fixture-video",
    attributes: {
      viewer_browser_name: browser,
      video_title: "Fixture",
      video_series: series,
    },
    attempted: true,
    startedAt: start,
    endedAt: end,
    lastOccurredAt: end,
    startupTimeMs: ttff,
    playingTimeMs: playing,
    watchTimeMs: playing === null ? null : playing + 1000,
    rebufferCount: 0,
    rebufferTimeMs: 0,
    rebufferRatio: 0,
    seekTimeMs: 0,
    seekCount: 0,
    quality: {
      weightedBitrateBps:
        ttff === null ? null : browser === "Bad" ? 1000000 : 3000000,
    },
    viewerId:
      viewer === undefined ? (ttff === null ? null : randomUUID()) : viewer,
    startupFailure: false,
    playbackFailure: false,
  };
  await pool.query(
    "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at) VALUES($1,$2,$3,$4,to_timestamp($5),to_timestamp($6),now(),now())",
    [
      randomUUID(),
      tenant,
      randomUUID(),
      JSON.stringify(projection),
      start / 1000,
      end / 1000,
    ],
  );
}
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  const root = previous ?? runtime.DATABASE_URL;
  admin = new Pool({ connectionString: root, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(root);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Metric analysis fixture'),($2,'Foreign metric fixture')",
    [tenant, foreign],
  );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read"]],
    [other, foreign, ["data:read"]],
    [video, tenant, ["video:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, hash(secret), env, [...scopes]],
    );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    hash(secret),
    tenant,
  ]);
  await seed("Bad", 5000);
  await seed("Bad", 9000);
  await seed("Good", 1000);
  await seed("Good", 1000);
  await seed("Unknown", null);
  await seed("Before", 2000, "edges", base - 10000, base + 5000, 11000);
  await seed("Before", 4000, "edges", base - 10000, base + 5000, 13000);
  await seed("After", 8000, "edges", base + 5000, base + 60000, 33000);
  await seed("L".repeat(700), 4444, "long");
  for (const [b, time, viewer, offset, end] of [
    ["Bad", 10000, "A", 1000, 60000],
    ["Bad", 20000, "A", 2000, 20000],
    ["Good", 30000, "A", 3000, 20000],
    ["Good", 0, "B", 4000, 20000],
    ["Unknown", null, null, 5000, 20000],
    [null, 5000, "B", 6000, 20000],
    ["Before", 77777, "C", -10000, 5000],
  ] as const)
    await seed(b, 1000, "volume", base + offset, base + end, time, viewer);
  await seed(
    "No identity",
    1000,
    "volume-unknown",
    base + 1000,
    base + 20000,
    null,
    null,
  );
  await seed("Zero", 1000, "volume-zero", base + 1000, base + 20000, 0, "Z");
  await seed(null, 3333, "missing");
  await seed("__empty__", 1000, "missing");
  await seed("x'); DROP TABLE data_views;--", 2222, "literal");
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("returns all supported metrics/measurements with exact values and honest coverage", async () => {
  const response = await get();
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.data).toHaveLength(13);
  const find = (metric: string) =>
    body.data.find((m: { metric: string }) => m.metric === metric);
  expect(find("views")).toMatchObject({
    value: 5,
    started_views: 5,
    ended_views: 5,
  });
  expect(find("playing_time").value).toBe(50000);
  expect(find("unique_viewers").value).toBe(4);
  expect(find("video_startup_time")).toMatchObject({
    value: 3000,
    orilla: {
      selected_views: 5,
      valid_metric_views: 4,
      unknown_metric_views: 1,
      aggregation: "view_end",
      measurement: "median",
    },
  });
  expect(
    find("video_startup_time").items.find(
      (m: { measurement: string }) => m.measurement === "count",
    ).type,
  ).toBe("number");
  expect(
    find("video_startup_time").items.find(
      (m: { measurement: string }) => m.measurement === "avg",
    ).value,
  ).toBe(4000);
  expect(
    find("video_startup_time").items.find(
      (m: { measurement: string }) => m.measurement === "95th",
    ).value,
  ).toBeCloseTo(8400);
  const native = await get(
    "/v1/data/metrics/comparison",
    {},
    { authorization: "Bearer " + secret },
  );
  expect(native.json()).toEqual(body);
});
it("preserves start/end populations across boundaries and literal or missing dimension selection", async () => {
  const body = (
    await get(comparison, { "filters[]": "video_series:edges" })
  ).json();
  expect(
    body.data.find((m: { metric: string }) => m.metric === "views"),
  ).toMatchObject({ value: 1, started_views: 1, ended_views: 2 });
  expect(
    body.data.find((m: { metric: string }) => m.metric === "playing_time")
      .value,
  ).toBe(33000);
  expect(
    body.data.find((m: { metric: string }) => m.metric === "video_startup_time")
      .value,
  ).toBe(3000);
  for (const [options, value] of [
    [{ dimension: "browser", missing: "true" }, 3333],
    [{ dimension: "browser", value: "__empty__" }, 1000],
  ] as const) {
    const response = await get(comparison, {
      "filters[]": "video_series:missing",
      ...options,
    });
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .data.find((m: { metric: string }) => m.metric === "video_startup_time")
        .value,
    ).toBe(value);
  }
  const literal = await get(comparison, {
    "filters[]": "video_series:literal",
    dimension: "browser",
    value: "x'); DROP TABLE data_views;--",
  });
  expect(literal.statusCode).toBe(200);
  expect(
    literal.json().data.find((m: { metric: string }) => m.metric === "views")
      .value,
  ).toBe(1);
});
it("ranks quality deviations with correct directions, known populations, filters and stable metadata", async () => {
  const response = await get(insight, { measurement: "avg" });
  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.orilla).toMatchObject({
    algorithm: "orilla.cohort-impact.v1",
    baseline: 4000,
    coverage: {
      selected_views: 5,
      valid_metric_views: 4,
      unknown_metric_views: 1,
    },
  });
  expect(body.data[0]).toMatchObject({
    filter_column: "browser",
    filter_value: "Bad",
    metric: 7000,
    negative_impact_score: -1500,
    total_views: 2,
  });
  expect(
    body.data.find(
      (r: { filter_column: string; filter_value: string }) =>
        r.filter_column === "browser" && r.filter_value === "Good",
    ),
  ).toMatchObject({ negative_impact_score: 1500 });
  expect(
    body.data.some((r: { filter_column: string }) => r.filter_column === "cdn"),
  ).toBe(false);
  expect(
    body.data.some(
      (r: { filter_value: string }) => r.filter_value === "Unknown",
    ),
  ).toBe(false);
  const bitrate = await get(
    "/data/v1/metrics/weighted_average_bitrate/insights",
    { measurement: "avg" },
  );
  expect(bitrate.statusCode).toBe(200);
  expect(bitrate.json().data[0]).toMatchObject({
    filter_value: "Bad",
    negative_impact_score: -500000,
  });
  const filtered = await get(insight, {
    measurement: "avg",
    "metric_filters[]": "video_startup_time>=5000",
  });
  expect(filtered.json().orilla.coverage.valid_metric_views).toBe(2);
  const reverse = await get(insight, {
    measurement: "avg",
    order_direction: "desc",
  });
  expect(reverse.json().data[0].negative_impact_score).toBe(1500);
});
it("keeps empty distributions unknown and validates scope, tenant isolation and unsupported combinations", async () => {
  const empty = await get(comparison, {}, basic(other));
  expect(empty.statusCode).toBe(200);
  expect(
    empty.json().data.find((m: { metric: string }) => m.metric === "views")
      .value,
  ).toBe(0);
  const startup = empty
    .json()
    .data.find((m: { metric: string }) => m.metric === "video_startup_time");
  expect(startup).not.toHaveProperty("value");
  expect(
    startup.items.every((m: { measurement: string; value: number | null }) =>
      m.measurement === "count" ? m.value === 0 : m.value === null,
    ),
  ).toBe(true);
  const unknown = await get(insight, {
    "filters[]": ["video_series:cohort", "browser:Unknown"],
  });
  expect(unknown.json().data).toEqual([]);
  expect(unknown.json().orilla.baseline).toBe(null);
  for (const path of [comparison, insight]) {
    expect((await get(path, {}, {})).statusCode).toBe(401);
    expect((await get(path, {}, basic(video))).statusCode).toBe(403);
  }
  for (const options of [
    { dimension: "browser" },
    { value: "Bad" },
    { dimension: "browser", value: "Bad", missing: "true" },
    { dimension: "private", value: "Bad" },
    { dimension: "browser", missing: "false" },
  ])
    expect(
      (await get(comparison, options as Record<string, string>)).statusCode,
    ).toBe(400);
  for (const path of ["/data/v1/metrics/private/insights"])
    expect((await get(path)).statusCode).toBe(400);
  expect((await get(insight, { measurement: "sum" })).statusCode).toBe(400);
  expect((await get(insight, { limit: "1" })).statusCode).toBe(400);
});
it("executes actual official and owned SDK comparison/insight requests without losing envelopes", async () => {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 }),
    official = new Mux({
      baseURL: origin,
      tokenId: token,
      tokenSecret: secret,
      maxRetries: 0,
    });
  const q = {
    timeframe: [String(base / 1000), String(base / 1000 + 30)],
    filters: ["video_series:cohort"],
  };
  const snapshot = await official.data.metrics.list(q);
  expect(snapshot.data).toHaveLength(13);
  const insights = await official.data.metrics.getInsights(
    "video_startup_time",
    { ...q, measurement: "avg" },
  );
  expect(insights.data[0].negative_impact_score).toBe(-1500);
  const own = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const compared = await own.data.metrics.comparison(q);
  expect(compared.data).toEqual(snapshot.data);
  expect(compared.orilla.max_views).toBe(100000);
  const missing = await own.data.metrics.comparison({
    ...q,
    filters: ["video_series:missing"],
    dimension: "browser",
    missing: true,
  });
  expect(
    missing.data.find((m) => m.metric === "video_startup_time")?.value,
  ).toBe(3333);
  const missingViews = await own.data.views.list({
    ...q,
    timeframe: [base / 1000, base / 1000 + 30],
    filters: ["video_series:missing"],
    dimension: "browser",
    missing: true,
  });
  expect(missingViews.data).toHaveLength(1);
  expect(
    (await own.data.views.retrieve(missingViews.data[0].id)).video_startup_time,
  ).toBe("3333");
  const literalViews = await own.data.views.list({
    ...q,
    timeframe: [base / 1000, base / 1000 + 30],
    filters: ["video_series:missing"],
    dimension: "browser",
    value: "__empty__",
  });
  expect(literalViews.data).toHaveLength(1);
  expect(
    (await own.data.views.retrieve(literalViews.data[0].id)).video_startup_time,
  ).toBe("1000");
  const longViews = await own.data.views.list({
    ...q,
    timeframe: [base / 1000, base / 1000 + 30],
    filters: ["video_series:long"],
    dimension: "browser",
    value: "L".repeat(700),
  });
  expect(longViews.data).toHaveLength(1);
  const typed = await own.data.metrics.insights("video_startup_time", {
    ...q,
    measurement: "avg",
  });
  expect(typed.data).toEqual(insights.data);
  expect(typed.orilla.baseline).toBe(4000);
});
it("reuses a fixed thirty-day comparison window across request delays without allowing older history", async () => {
  const { readMetricComparison } = await import(
    "../apps/api/src/modules/analytics/metric-analysis.js"
  );
  const now = Math.floor(Date.now() / 60000) * 60000 + 30000,
    end = now / 1000 - 2;
  const url =
    "/?" +
    new URLSearchParams([
      ["timeframe[]", String(end - 30 * 86400)],
      ["timeframe[]", String(end)],
    ]);
  const result = await readMetricComparison(url, tenant, now);
  expect(result.data).toHaveLength(13);
  const old =
    "/?" +
    new URLSearchParams([
      ["timeframe[]", String(end - 30 * 86400 - 90)],
      ["timeframe[]", String(end)],
    ]);
  await expect(readMetricComparison(old, tenant, now)).rejects.toMatchObject({
    statusCode: 400,
  });
});
it("keeps explicit group windows across clock advances, with bounded retention grace", async () => {
  const now = Math.ceil(Date.now() / 1000) * 1000,
    clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(now);
    const snapshot = await app.inject({
      url: "/data/v1/metrics/views/insights?timeframe[]=30:days",
      headers: basic(),
    });
    expect(snapshot.statusCode).toBe(200);
    const timeframe = snapshot.json().timeframe;
    const q = new URLSearchParams(
      timeframe.map((t: number) => ["timeframe[]", String(t)]),
    );
    q.set("aggregation", "view_start");
    q.set("dimension", "browser");
    q.set("value", "Bad");
    q.set("limit", "1");
    clock.mockReturnValue(now + 30000);
    const defaultQuery = new URLSearchParams(q);
    defaultQuery.delete("aggregation");
    expect(
      (
        await app.inject({
          url: "/data/v1/video-views?" + defaultQuery,
          headers: basic(),
        })
      ).statusCode,
    ).toBe(400);
    const first = await app.inject({
      url: "/data/v1/video-views?" + q,
      headers: basic(),
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().timeframe).toEqual(timeframe);
    expect(first.json().data).toHaveLength(1);
    clock.mockReturnValue(now + 45000);
    q.set("page", "2");
    const next = await app.inject({
      url: "/v1/data/video-views?" + q,
      headers: { authorization: "Bearer " + secret },
    });
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().timeframe).toEqual(timeframe);
    expect(next.json().data[0].id).not.toBe(first.json().data[0].id);
    clock.mockReturnValue(now + 61000);
    const expired = await app.inject({
      url: "/data/v1/video-views?" + q,
      headers: basic(),
    });
    expect(expired.statusCode).toBe(400);
    expect(expired.json().error.type).toBe("invalid_timeframe");
  } finally {
    clock.mockRestore();
  }
});
it("fails excessive view and dimension-group populations without truncating", async () => {
  const env = randomUUID(),
    id = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Metric budget fixture')",
    [env],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [id, hash(secret), env, ["data:read"]],
  );
  try {
    const populate = async (n: number, distinct: boolean) =>
      pool.query(
        `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at)
   SELECT gen_random_uuid(),$1,g::text,jsonb_build_object('attempted',true,'startedAt',$2::bigint,'endedAt',$2::bigint+10000,'lastOccurredAt',$2::bigint+10000,'startupTimeMs',1000,'attributes',jsonb_build_object('video_series','cohort','viewer_browser_name',CASE WHEN $3 THEN g::text ELSE 'Same' END)),now(),now(),now(),now() FROM generate_series(1,$4::int)g`,
        [env, base, distinct, n],
      );
    await populate(100001, false);
    expect((await get(comparison, {}, basic(id))).statusCode).toBe(413);
    expect((await get(insight, {}, basic(id))).statusCode).toBe(413);
    expect(
      (await get("/data/v1/metrics/views/insights", {}, basic(id))).statusCode,
    ).toBe(413);
    await pool.query("DELETE FROM data_views WHERE tenant_id=$1", [env]);
    await populate(10001, true);
    expect((await get(insight, {}, basic(id))).statusCode).toBe(413);
    expect(
      (await get("/data/v1/metrics/views/insights", {}, basic(id))).statusCode,
    ).toBe(413);
  } finally {
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
  }
});

it("ranks started volume contributions with distinct identities, overlaps, exact totals and unknown coverage", async () => {
  const capabilities = await app.inject({
    url: "/data/v1/capabilities",
    headers: basic(),
  });
  expect(capabilities.json().data.unsupported).not.toContain("volume_insights");
  expect(capabilities.json().data.metric_analysis.insight_metrics).toContain(
    "views",
  );
  const options = { "filters[]": "video_series:volume" };
  const getVolume = (id: string, extra: Record<string, string> = {}) =>
    get(`/data/v1/metrics/${id}/insights`, { ...options, ...extra });
  const views = await getVolume("views");
  expect(views.statusCode, views.body).toBe(200);
  expect(views.json().orilla).toMatchObject({
    family: "volume",
    algorithm: "orilla.volume-distribution.v1",
    baseline: 6,
    ranking: "contribution",
    negative_means: "larger_contribution",
    coverage: {
      selected_views: 6,
      valid_metric_views: 6,
      unknown_metric_views: 0,
    },
  });
  expect(views.json().meta).toMatchObject({
    aggregation: "view_start",
    measurement: "count",
    unit: "views",
  });
  const group = (body: any, label: string | null) =>
    body.data.find(
      (g: any) => g.filter_column === "browser" && g.filter_value === label,
    );
  expect(group(views.json(), "Bad")).toMatchObject({
    metric: 2,
    negative_impact_score: -2,
    orilla: { metric_share: 2 / 6 },
  });
  expect(group(views.json(), null)).toMatchObject({ metric: 1 });
  expect(group(views.json(), "Before")).toBeUndefined();
  const unique = await getVolume("unique_viewers");
  expect(unique.statusCode, unique.body).toBe(200);
  expect(unique.json().orilla.baseline).toBe(2);
  expect(unique.json().orilla.coverage).toEqual({
    selected_views: 6,
    valid_metric_views: 5,
    unknown_metric_views: 1,
  });
  expect(group(unique.json(), "Bad")).toMatchObject({
    metric: 1,
    orilla: { metric_share: 0.5 },
  });
  expect(group(unique.json(), "Good")).toMatchObject({
    metric: 2,
    orilla: { metric_share: 1 },
  });
  expect(group(unique.json(), "Unknown")).toBeUndefined();
  const playing = await getVolume("playing_time");
  expect(playing.statusCode, playing.body).toBe(200);
  expect(playing.json().orilla.baseline).toBe(65000);
  expect(playing.json().meta.measurement).toBe("sum");
  expect(group(playing.json(), "Bad")).toMatchObject({
    metric: 30000,
    negative_impact_score: -30000,
  });
  expect(playing.json().orilla.coverage.unknown_metric_views).toBe(1);
  const avg = await getVolume("playing_time", { measurement: "avg" });
  expect(avg.json().orilla).toMatchObject({
    baseline: 13000,
    ranking: "cohort_deviation",
    negative_means: "above_baseline",
  });
  expect(group(avg.json(), "Bad").negative_impact_score).toBe(-800);
  const median = await getVolume("playing_time", { measurement: "median" });
  expect(median.json().orilla.baseline).toBe(10000);
  const p95 = await getVolume("playing_time", { measurement: "95th" });
  expect(p95.json().orilla.baseline).toBe(28000);
  const count = await getVolume("playing_time", { measurement: "count" });
  expect(count.json().meta.unit).toBe("views");
  expect(count.json().orilla.baseline).toBe(5);
  expect(group(count.json(), "Good").metric).toBe(2);
  const reverse = await getVolume("views", { order_direction: "desc" });
  expect(reverse.json().data.map((r: any) => r.negative_impact_score)).toEqual(
    [...reverse.json().data.map((r: any) => r.negative_impact_score)].sort(
      (a: number, b: number) => b - a,
    ),
  );
});
it("preserves unknown and zero volume and matches started drilldown without changing default ended lists", async () => {
  const unique = await get("/data/v1/metrics/unique_viewers/insights", {
    "filters[]": "video_series:volume-unknown",
  });
  expect(unique.statusCode).toBe(200);
  expect(unique.json().data).toEqual([]);
  expect(unique.json().orilla.baseline).toBe(null);
  const zero = await get("/data/v1/metrics/playing_time/insights", {
    "filters[]": "video_series:volume-zero",
  });
  expect(zero.statusCode).toBe(200);
  expect(zero.json().orilla.baseline).toBe(0);
  expect(zero.json().data[0]).toMatchObject({
    metric: 0,
    orilla: { metric_share: null },
  });
  const scope = {
    "filters[]": "video_series:volume",
    dimension: "browser",
    value: "Bad",
  };
  const started = await get("/data/v1/video-views", {
    ...scope,
    aggregation: "view_start",
  });
  expect(started.statusCode, started.body).toBe(200);
  expect(started.json().data).toHaveLength(2);
  expect(started.json().meta.aggregation).toBe("view_start");
  const native = await get(
    "/v1/data/video-views",
    { ...scope, aggregation: "view_start" },
    { authorization: "Bearer " + secret },
  );
  expect(native.json()).toEqual(started.json());
  const ended = await get("/data/v1/video-views", scope);
  expect(ended.json().data).toHaveLength(1);
  expect(ended.json().meta.aggregation).toBe("view_end");
  for (const invalid of ["none", "view_start&aggregation=view_end"])
    expect(
      (
        await app.inject({
          url:
            "/data/v1/video-views?" + params(scope) + "&aggregation=" + invalid,
          headers: basic(),
        })
      ).statusCode,
    ).toBe(400);
  for (const id of ["views", "unique_viewers"])
    expect(
      (await get(`/data/v1/metrics/${id}/insights`, { measurement: "avg" }))
        .statusCode,
    ).toBe(400);
  expect(
    (
      await get("/data/v1/metrics/playing_time/insights", {}, basic(other))
    ).json().data,
  ).toEqual([]);
  expect(
    (await get("/data/v1/metrics/views/insights", {}, basic(video))).statusCode,
  ).toBe(403);
});
it("volume insights and started view lists execute through official and owned SDK HTTP clients", async () => {
  const address = app.server.address() as { port: number };
  const origin = "http://127.0.0.1:" + address.port,
    official = new Mux({
      baseURL: origin,
      tokenId: token,
      tokenSecret: secret,
      maxRetries: 0,
    }),
    own = new Orilla({ baseURL: origin, tokenId: token, tokenSecret: secret }),
    q = {
      timeframe: [String(base / 1000), String(base / 1000 + 30)],
      filters: ["video_series:volume"],
    };
  const officialViews = await official.data.metrics.getInsights("views", {
    ...q,
    measurement: "count",
  });
  expect(officialViews.meta.aggregation).toBe("view_start");
  const ownViews = await own.data.metrics.insights("views", {
    ...q,
    measurement: "count",
  });
  expect(ownViews.data).toEqual(officialViews.data);
  const time = await own.data.metrics.insights("playing_time", {
    ...q,
    measurement: "sum",
  });
  expect(time.orilla.baseline).toBe(65000);
  const group = await own.data.views.list({
    ...q,
    timeframe: [base / 1000, base / 1000 + 30],
    aggregation: "view_start",
    dimension: "browser",
    value: "Bad",
  });
  expect(group.data).toHaveLength(2);
});
