import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";

const app = await buildApp(),
  tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  otherToken = randomUUID(),
  secret = randomUUID(),
  key = "monitor-" + randomUUID();
const headers = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
const base = Math.floor(Date.now() / 5000) * 5000 - 60000,
  point = base + 50000;
const get = (metric: string, query = "") =>
  app.inject({
    url: `/data/v1/monitoring/metrics/${metric}/breakdown?timestamp=${point / 1000}&dimension=video_title${query ? "&" + query : ""}`,
    headers,
  });
async function view(
  title: string,
  events: Array<[number, string, Record<string, unknown>?]>,
) {
  const id = randomUUID();
  const packet = {
    metadata: { transmission_timestamp: Date.now() },
    events: events.map(([offset, event, fields], i) => ({
      env_key: key,
      view_id: id,
      view_sequence_number: i + 1,
      video_id: id,
      video_title: title,
      event,
      viewer_time: base + offset,
      view_start: base + events[0][0] - (events[0][1] === "playing" ? 1000 : 0),
      ...(event === "playing" ? { view_time_to_first_frame: 1000 } : {}),
      ...fields,
    })),
  };
  // Ingestion corrects event time by receipt minus transmission. Even 1 ms
  // changes the overlap with the exact five-second measurement bucket.
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(packet.metadata.transmission_timestamp);
  try {
    await ingestData(packet);
  } finally {
    clock.mockRestore();
  }
}
beforeAll(async () => {
  for (const env of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data monitoring fixture')",
      [env],
    );
  for (const [id, env] of [
    [token, tenant],
    [otherToken, foreign],
  ])
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, digest(secret), env, ["data:read"]],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  await view("Measurements", [
    [
      0,
      "playing",
      {
        view_playing_time_ms_cumulative: 0,
        view_watch_time: 1000,
        video_source_bitrate: 1_000_000,
      },
    ],
    [
      20000,
      "heartbeat",
      { view_playing_time_ms_cumulative: 2000, view_watch_time: 3000 },
    ],
    [
      45000,
      "heartbeat",
      { view_playing_time_ms_cumulative: 5000, view_watch_time: 6000 },
    ],
    [
      50000,
      "heartbeat",
      { view_playing_time_ms_cumulative: 10000, view_watch_time: 11000 },
    ],
  ]);
  await view("Measurements", [
    [
      40000,
      "playing",
      {
        view_playing_time_ms_cumulative: 0,
        view_watch_time: 0,
        video_source_bitrate: 3_000_000,
      },
    ],
    [
      45000,
      "rebufferstart",
      {
        view_playing_time_ms_cumulative: 0,
        view_watch_time: 1000,
        view_rebuffer_duration: 0,
      },
    ],
    [
      50000,
      "heartbeat",
      {
        view_playing_time_ms_cumulative: 0,
        view_watch_time: 6000,
        view_rebuffer_duration: 5000,
      },
    ],
  ]);
  await view("Paused", [
    [40000, "playing"],
    [45000, "pause", { player_is_paused: true }],
  ]);
  await view("Stale", [[0, "playing"]]);
  await view("Long buffer", [
    [-360000, "playing"],
    [-350000, "rebufferstart"],
    [50000, "heartbeat"],
  ]);
  await view("Starting", [[45000, "play"]]);
  await view("Startup fatal", [
    [44000, "play"],
    [46000, "error", { player_error_code: 42, player_error_severity: "fatal" }],
    [47000, "viewend"],
  ]);
  await view("Abandoned", [
    [44000, "play"],
    [47000, "viewend"],
  ]);
  await view("Playback fatal", [
    [44000, "playing", { view_playing_time_ms_cumulative: 0 }],
    [
      46000,
      "error",
      {
        player_error_code: 43,
        player_error_severity: "fatal",
        view_playing_time_ms_cumulative: 2000,
        view_watch_time: 2100,
      },
    ],
    [47000, "viewend"],
  ]);
});
afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await app.close();
  await pool.end();
});

it("discovers actual monitoring metrics and collected dimensions", async () => {
  const metrics = await app.inject({
    url: "/data/v1/monitoring/metrics",
    headers,
  });
  expect(metrics.statusCode).toBe(200);
  expect(metrics.json().data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "current-concurrent-viewers" }),
    ]),
  );
  const dimensions = await app.inject({
    url: "/data/v1/monitoring/dimensions",
    headers,
  });
  expect(dimensions.json().data).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "video_title" })]),
  );
});

it("counts current startup, playing, buffering and recent failures while excluding pause/staleness/long buffer", async () => {
  const result = await get("current-concurrent-viewers");
  expect(result.statusCode).toBe(200);
  const rows = result.json().data;
  expect(
    rows.reduce(
      (n: number, row: { concurrent_viewers: number }) =>
        n + row.concurrent_viewers,
      0,
    ),
  ).toBe(5);
  expect(
    rows.find((row: { value: string }) => row.value === "Measurements"),
  ).toMatchObject({
    metric_value: 2,
    concurrent_viewers: 2,
    starting_up_viewers: 0,
  });
  for (const name of ["Paused", "Stale", "Long buffer", "Abandoned"])
    expect(
      rows.find((row: { value: string }) => row.value === name)
        ?.concurrent_viewers ?? 0,
    ).toBe(0);
  expect(
    rows.find((row: { value: string }) => row.value === "Starting")
      .starting_up_viewers,
  ).toBe(1);
});

it("computes current rebuffering from counter deltas over watch time rather than a buffering viewer fraction", async () => {
  const result = await get(
    "current-rebuffering-percentage",
    "filters[]=video_title:Measurements",
  );
  expect(result.statusCode).toBe(200);
  expect(result.json().data[0].metric_value).toBeCloseTo(0.5, 3);
  expect(result.json().meta).toMatchObject({
    bucket_seconds: 5,
    interval_estimation:
      "linear between adjacent counter samples; gaps over 30s excluded",
  });
});

it("weights known bitrate by actual playing intervals and excludes buffering-only desired renditions", async () => {
  const result = await get(
    "current-average-bitrate",
    "filters[]=video_title:Measurements",
  );
  expect(result.statusCode).toBe(200);
  expect(result.json().data[0].metric_value).toBe(1_000_000);
  expect(result.json().data[0].known_playing_time_ms).toBe(5000);
  const missing = await get(
    "current-average-bitrate",
    "filters[]=video_title:Starting",
  );
  expect(missing.json().data[0].metric_value).toBeNull();
});

it("uses recent startup transitions for failures and abandonment, separately from historical view ratios", async () => {
  const startup = await get("video-startup-failure-percentage");
  const overall = await app.inject({
    url: `/data/v1/monitoring/metrics/video-startup-failure-percentage/timeseries?timestamp=${base / 1000}`,
    headers,
  });
  expect(startup.statusCode).toBe(200);
  expect(overall.statusCode).toBe(200);
  const row = overall
    .json()
    .data.find((row: { date: string }) => Date.parse(row.date) === point);
  // The paused viewer also reached its first frame recently, so remains a startup attempt.
  expect(row.value).toBe(1 / 6);
  const playback = await app.inject({
    url: `/data/v1/monitoring/metrics/playback-failure-percentage/timeseries?timestamp=${base / 1000}`,
    headers,
  });
  expect(
    playback
      .json()
      .data.find((row: { date: string }) => Date.parse(row.date) === point)
      .value,
  ).toBe(1 / 5);
  const exits = await app.inject({
    url: `/data/v1/monitoring/metrics/exits-before-video-start/timeseries?timestamp=${base / 1000}`,
    headers,
  });
  expect(
    exits
      .json()
      .data.find((row: { date: string }) => Date.parse(row.date) === point)
      .value,
  ).toBe(1 / 6);
});

it("produces aligned five-second points and filters tenant data before aggregation", async () => {
  const result = await app.inject({
    url: `/data/v1/monitoring/metrics/current-concurrent-viewers/timeseries?timestamp=${base / 1000}&filters[]=video_title:Measurements`,
    headers,
  });
  expect(result.statusCode).toBe(200);
  expect(
    result
      .json()
      .data.every((row: { date: string }) => Date.parse(row.date) % 5000 === 0),
  ).toBe(true);
  expect(
    result
      .json()
      .data.find((row: { date: string }) => Date.parse(row.date) === point),
  ).toMatchObject({ value: 2, concurrent_viewers: 2 });
  const other = await app.inject({
    url: `/data/v1/monitoring/metrics/current-concurrent-viewers/timeseries?timestamp=${base / 1000}`,
    headers: {
      authorization:
        "Basic " + Buffer.from(otherToken + ":" + secret).toString("base64"),
    },
  });
  expect(
    other.json().data.every((row: { value: number }) => row.value === 0),
  ).toBe(true);
});

it("rejects private/unknown metrics, unsupported options and dates outside the monitoring retention", async () => {
  for (const path of [
    "/metrics/secret/timeseries",
    "/metrics/current-concurrent-viewers/timeseries?timeframe[]=24:hours",
    "/metrics/current-concurrent-viewers/breakdown?dimension=page_url",
    "/metrics/current-concurrent-viewers/breakdown?dimension=video_id&order_by=negative_impact",
    "/metrics/current-concurrent-viewers/timeseries?timestamp=1",
    "/metrics/current-concurrent-viewers/timeseries?timestamp=" +
      Math.ceil(Date.now() / 1000 + 60),
  ])
    expect(
      (await app.inject({ url: "/data/v1/monitoring" + path, headers }))
        .statusCode,
      path,
    ).toBe(400);
});

it("keeps startup and playback failure rates unknown when a missing event could contain an error", async () => {
  const id = randomUUID();
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: key,
        view_id: id,
        video_title: "Missing error",
        view_sequence_number: 1,
        event: "play",
        viewer_time: point - 10000,
        view_start: point - 10000,
      },
      {
        env_key: key,
        view_id: id,
        video_title: "Missing error",
        view_sequence_number: 3,
        event: "playing",
        viewer_time: point - 5000,
        view_time_to_first_frame: 1000,
        view_playing_time_ms_cumulative: 1000,
      },
    ],
  });
  for (const metric of [
    "video-startup-failure-percentage",
    "playback-failure-percentage",
  ]) {
    const result = await get(metric, "filters[]=video_title:Missing%20error");
    expect(result.statusCode).toBe(200);
    expect(result.json().data[0].metric_value).toBeNull();
  }
});

it("retains temporally eligible monitoring samples when corrected timestamps go backwards in sequence order", async () => {
  const id = randomUUID(),
    common = {
      env_key: key,
      view_id: id,
      video_title: "Skewed delivery",
      view_start: point - 10000,
    };
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        ...common,
        view_sequence_number: 2,
        event: "playing",
        viewer_time: point - 1000,
        view_time_to_first_frame: 1000,
      },
    ],
  });
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        ...common,
        view_sequence_number: 1,
        event: "play",
        viewer_time: point + 5000,
      },
    ],
  });
  const result = await get(
    "current-concurrent-viewers",
    "filters[]=video_title:Skewed%20delivery",
  );
  expect(result.statusCode).toBe(200);
  expect(result.json().data[0]?.metric_value).toBe(1);
  const bounds = (
    await pool.query(
      "SELECT v.first_event_at,v.last_event_at,MIN(e.occurred_at) AS minimum,MAX(e.occurred_at) AS maximum FROM data_views v JOIN data_events e ON e.view_id=v.id WHERE v.tenant_id=$1 AND v.sdk_view_id=$2 GROUP BY v.id",
      [tenant, id],
    )
  ).rows[0];
  expect(bounds.first_event_at).toEqual(bounds.minimum);
  expect(bounds.last_event_at).toEqual(bounds.maximum);
});

it("excludes legacy unknown failure states from both sides of failure ratios during bounded backfill", async () => {
  for (let i = 0; i < 2; i++)
    await view("Migration certainty", [
      [44000, "play"],
      [46000, "error", { player_error_code: 42 }],
    ]);
  await pool.query(
    "UPDATE data_events e SET monitor=monitor-'startupFailure'-'playbackFailure'-'version' FROM data_views v WHERE e.view_id=v.id AND v.tenant_id=$1 AND v.projection#>>'{attributes,video_title}'='Migration certainty'",
    [tenant],
  );
  await view("Migration certainty", [[45000, "playing"]]);
  const result = await get(
    "video-startup-failure-percentage",
    "filters[]=video_title:Migration%20certainty",
  );
  expect(result.statusCode).toBe(200);
  expect(result.json().data[0].metric_value).toBe(0);
  expect(result.json().data[0].known_startup_attempts).toBe(1);
});
