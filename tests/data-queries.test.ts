import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";

const app = await buildApp(),
  tenant = randomUUID(),
  foreign = randomUUID();
const token = randomUUID(),
  secret = randomUUID(),
  otherToken = randomUUID(),
  key = "query-" + randomUUID();
const headers = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
const foreignHeaders = {
  authorization:
    "Basic " + Buffer.from(otherToken + ":" + secret).toString("base64"),
};
const base = Math.floor(Date.now() / 60_000) * 60 - 600;
const timeframe = `timeframe[]=${base}&timeframe[]=${base + 300}`;
const views = [randomUUID(), randomUUID(), randomUUID()];
const request = (path: string, query = "") =>
  app.inject({
    url: "/data/v1/" + path + "?" + timeframe + (query ? "&" + query : ""),
    headers,
  });
beforeAll(async () => {
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data query fixture')",
      [id],
    );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(secret),
    tenant,
  ]);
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
  for (let i = 0; i < 3; i++) {
    const start = (base + i * 60 + 5) * 1000,
      end = (base + 180 + i) * 1000;
    const common = {
      env_key: key,
      view_id: views[i],
      video_id: "video-" + i,
      video_title: i === 0 ? "One" : "Two",
      player_name: "Owned",
      viewer_browser_name: i === 0 ? "Chrome" : "Firefox",
      view_start: start,
    };
    const counters =
      i === 0
        ? {
            view_playing_time_ms_cumulative: 800,
            view_watch_time: 1000,
            view_rebuffer_duration: 200,
            view_rebuffer_count: 1,
            view_time_to_first_frame: 500,
          }
        : {
            view_playing_time_ms_cumulative: 8000,
            view_watch_time: 9000,
            view_rebuffer_duration: 1000,
            view_rebuffer_count: 1,
            view_time_to_first_frame: 100,
          };
    const events =
      i === 2
        ? [
            {
              ...common,
              view_sequence_number: 2,
              viewer_time: end,
              event: "viewend",
              view_playing_time_ms_cumulative: 100,
            },
          ]
        : [
            {
              ...common,
              viewer_user_id: "same-viewer",
              view_sequence_number: 1,
              viewer_time: start + 1000,
              event: "playing",
              view_playing_time_ms_cumulative: 0,
              view_time_to_first_frame: counters.view_time_to_first_frame,
              video_source_bitrate: i === 0 ? 1_000_000 : 3_000_000,
            },
            {
              ...common,
              viewer_user_id: "same-viewer",
              view_sequence_number: 2,
              viewer_time: end - 100,
              event: i === 0 ? "error" : "heartbeat",
              ...counters,
              ...(i === 0
                ? { player_error_code: 42, player_error_severity: "fatal" }
                : {}),
            },
            {
              ...common,
              viewer_user_id: "same-viewer",
              view_sequence_number: 3,
              viewer_time: end,
              event: "viewend",
              ...counters,
            },
          ];
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events,
    });
  }
  await pool.query(
    "UPDATE data_views SET finalized_at=now()-interval '1 minute',correction_deadline_at=now()+interval '59 minutes' WHERE tenant_id=$1",
    [tenant],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await app.close();
  await pool.end();
});

it("exposes capabilities with supported units and explicit unavailable private metrics", async () => {
  const result = await app.inject({ url: "/data/v1/capabilities", headers });
  expect(result.statusCode).toBe(200);
  expect(result.json().data).toMatchObject({
    retention_days: 30,
    monitoring_retention_hours: 24,
  });
  expect(result.json().data.metrics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "video_startup_time", unit: "ms" }),
    ]),
  );
  expect(result.json().data.unsupported).toContain("viewer_experience_score");
});

it("legacy filter routes preserve counts, filtering, native auth and tenant isolation", async () => {
  const modern = (await request("dimensions")).json();
  for (const prefix of ["/data/v1", "/v1/data"]) {
    const auth =
      prefix === "/data/v1" ? headers : { authorization: "Bearer " + secret };
    const catalog = await app.inject({
      url: prefix + "/filters?" + timeframe,
      headers: auth,
    });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toEqual(modern);
    const values = await app.inject({
      url:
        prefix +
        "/filters/browser?" +
        timeframe +
        "&filters[]=video_title:Two&limit=1&page=1",
      headers: auth,
    });
    expect(values.statusCode).toBe(200);
    expect(values.json()).toMatchObject({
      data: [{ value: "Firefox", total_count: 2 }],
      total_row_count: 1,
    });
    expect(
      (
        await app.inject({
          url: prefix + "/filters/__proto__?" + timeframe,
          headers: auth,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          url: prefix + "/filters/browser?" + timeframe + "&limit=0",
          headers: auth,
        })
      ).statusCode,
    ).toBe(400);
  }
  const empty = await app.inject({
    url: "/data/v1/filters/browser?" + timeframe,
    headers: foreignHeaders,
  });
  expect(empty.statusCode).toBe(200);
  expect(empty.json()).toMatchObject({ data: [], total_row_count: 0 });
  expect((await app.inject({ url: "/data/v1/filters" })).statusCode).toBe(401);
  const wrong = randomUUID();
  try {
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [wrong, digest(secret), tenant, ["video:read"]],
    );
    expect(
      (
        await app.inject({
          url: "/data/v1/filters",
          headers: {
            authorization:
              "Basic " + Buffer.from(wrong + ":" + secret).toString("base64"),
          },
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await pool.query("DELETE FROM access_tokens WHERE id=$1", [wrong]);
  }
});

it("legacy filter queries work through owned SDK and actual Mux HTTP transport", async () => {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const owned = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const q = { timeframe: [base, base + 300] as const, limit: 1, page: 2 };
  const values = await owned.data.filters.values("browser", q);
  expect(values).toMatchObject({
    data: [{ value: "Chrome", total_count: 1 }],
    total_row_count: 2,
    timeframe: [base, base + 300],
  });
  expect(
    (await owned.data.filters.list({ timeframe: q.timeframe })).data.basic,
  ).toContain("browser");
  expect(
    (await owned.data.filters.values("browser", { ...q, page: 3 })).data,
  ).toEqual([]);
  const official = new Mux({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  const legacy = await official.get<{
    data: Array<{ value: string; total_count: number }>;
    total_row_count: number;
  }>("/data/v1/filters/browser", { query: q });
  expect(legacy.data).toEqual(values.data);
  expect(legacy.total_row_count).toBe(2);
  const modern = [];
  for await (const row of official.data.dimensions.listValues("browser", {
    timeframe: [String(base), String(base + 300)],
    limit: 1,
  }))
    modern.push(row);
  expect(modern).toEqual([
    { value: "Firefox", total_count: 2 },
    { value: "Chrome", total_count: 1 },
  ]);
});

it("aggregates the matched population with null-aware medians, sums and unique identities", async () => {
  const startup = await request("metrics/video_startup_time/overall");
  expect(startup.statusCode).toBe(200);
  expect(startup.json()).toMatchObject({
    data: {
      value: 300,
      total_views: 3,
      total_watch_time: 10000,
      total_playing_time: 8900,
      valid_metric_views: 2,
    },
    meta: { unit: "ms", aggregation: "view_end", measurement: "median" },
  });
  expect(
    (
      await request("metrics/video_startup_time/overall", "measurement=95th")
    ).json().data.value,
  ).toBeCloseTo(480);
  expect(
    (await request("metrics/playing_time/overall")).json().data.value,
  ).toBe(8900);
  expect(
    (await request("metrics/unique_viewers/overall")).json().data.value,
  ).toBe(1);
  expect(
    (await request("metrics/playback_failure_percentage/overall")).json().data,
  ).toMatchObject({ value: 0.5, valid_metric_views: 2 });
  expect(
    (await request("metrics/rebuffer_percentage/overall")).json().data.value,
  ).toBeCloseTo(7 / 45);
  expect(
    (await request("metrics/weighted_average_bitrate/overall")).json().data
      .value,
  ).toBe(2_000_000);
});

it("returns zero known view count but null unavailable measurements for an empty population", async () => {
  expect(
    (await request("metrics/views/overall", "filters[]=video_id:absent")).json()
      .data.value,
  ).toBe(0);
  expect(
    (
      await request(
        "metrics/video_startup_time/overall",
        "filters[]=video_id:absent",
      )
    ).json().data,
  ).toMatchObject({ value: null, total_views: 0, total_watch_time: null });
  expect(
    (
      await request(
        "metrics/unique_viewers/overall",
        "filters[]=video_id:video-2",
      )
    ).json().data.value,
  ).toBeNull();
  expect(
    (
      await request(
        "metrics/views/overall",
        "filters[]=browser:Chrome&filters[]=browser:Firefox",
      )
    ).json().data.value,
  ).toBe(0);
});

it("serves the same native read adapter with no-store so environment responses cannot be cached", async () => {
  const result = await app.inject({
    url: "/v1/data/video-views?" + timeframe,
    headers: { authorization: "Bearer " + secret },
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().total_row_count).toBe(3);
  expect(result.headers["cache-control"]).toBe("no-store");
});

it("buckets engagement by view start and QoE by view end without summing unique bucket counts", async () => {
  const times = (
    await request("metrics/views/timeseries", "group_by=minute")
  ).json();
  expect(
    times.data
      .filter((row: unknown[]) => row[1] !== 0)
      .map((row: unknown[]) => row[1]),
  ).toEqual([1, 1, 1]);
  const startup = (
    await request("metrics/video_startup_time/timeseries", "group_by=minute")
  ).json();
  expect(
    startup.data
      .filter((row: unknown[]) => row[1] !== null)
      .map((row: unknown[]) => row[1]),
  ).toEqual([300]);
  const unique = (
    await request("metrics/unique_viewers/timeseries", "group_by=minute")
  ).json();
  expect(
    unique.data
      .filter((row: unknown[]) => row[1] !== 0 && row[1] !== null)
      .map((row: unknown[]) => row[1]),
  ).toEqual([1, 1]);
  expect(
    (await request("metrics/unique_viewers/overall")).json().data.value,
  ).toBe(1);
});

it("filters dimensions and per-view metrics with bound values, paginates and preserves environment isolation", async () => {
  const list = await request(
    "video-views",
    "filters[]=browser:Chrome&metric_filters[]=video_startup_time%3E%3D400&limit=1&page=1",
  );
  expect(list.statusCode).toBe(200);
  expect(list.json().total_row_count).toBe(1);
  expect(list.json().data[0]).toMatchObject({
    video_title: "One",
    playback_failure: true,
    watch_time: 1000,
  });
  expect(
    (await request("video-views", "filters[]=!browser:Chrome")).json()
      .total_row_count,
  ).toBe(2);
  expect(
    (
      await request(
        "video-views",
        "filters[]=video_title:" + encodeURIComponent("' OR TRUE --"),
      )
    ).json().data,
  ).toEqual([]);
  const page = (await request("video-views", "limit=1&page=2")).json();
  expect(page.data).toHaveLength(1);
  expect(page.total_row_count).toBe(3);
  const other = await app.inject({
    url: "/data/v1/video-views?" + timeframe,
    headers: foreignHeaders,
  });
  expect(other.json().data).toEqual([]);
  expect(
    (
      await app.inject({
        url: "/data/v1/video-views/" + list.json().data[0].id,
        headers: foreignHeaders,
      })
    ).statusCode,
  ).toBe(404);
});

it("returns a chronological detail timeline with the cleared terminal error retained separately", async () => {
  const list = (
    await request("video-views", "filters[]=video_id:video-0")
  ).json();
  const result = await app.inject({
    url: "/data/v1/video-views/" + list.data[0].id,
    headers,
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().data).toMatchObject({
    view_id: views[0],
    video_id: "video-0",
    view_playing_time: "800",
    video_startup_time: "500",
    playback_failure: true,
  });
  expect(
    result.json().data.events.map((event: { name: string }) => event.name),
  ).toEqual(["playing", "error", "viewend"]);
  expect(result.json().data.events[1].details.player_error_code).toBe(42);
  expect(result.json().data.events[2].details).not.toHaveProperty(
    "player_error_code",
  );
});

it("discovers only supported dimensions and computes grouped values and medians over matched views", async () => {
  const dimensions = await request("dimensions");
  expect(dimensions.statusCode).toBe(200);
  expect(dimensions.json().data.basic).toContain("video_id");
  const values = await request("dimensions/browser");
  expect(values.json().data).toEqual([
    { value: "Firefox", total_count: 2 },
    { value: "Chrome", total_count: 1 },
  ]);
  const videos = await request("dimensions/video_id");
  expect(videos.json().data).toContainEqual({
    value: "video-0",
    display_value: "One",
    total_count: 1,
  });
  const breakdown = await request(
    "metrics/video_startup_time/breakdown",
    "group_by=browser&order_by=field&order_direction=asc",
  );
  expect(breakdown.statusCode).toBe(200);
  expect(breakdown.json().data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: "Chrome", value: 500, views: 1 }),
      expect.objectContaining({ field: "Firefox", value: 100, views: 2 }),
    ]),
  );
});

it("groups errors by affected views and permits drilling into the same error ID", async () => {
  const errors = await request("errors");
  expect(errors.statusCode).toBe(200);
  expect(errors.json().data).toHaveLength(1);
  expect(errors.json().data[0]).toMatchObject({
    count: 1,
    player_error_code: "42",
    code: 42,
  });
  expect(errors.json().data[0].percentage).toBeCloseTo(1 / 3);
  const filtered = await request(
    "video-views",
    "error_id=" + errors.json().data[0].id,
  );
  expect(filtered.json().data).toHaveLength(1);
  expect(filtered.json().data[0].video_title).toBe("One");
});

it("rejects unsupported metrics, dimensions, measurements, options and unsafe query grammar explicitly", async () => {
  for (const [path, query] of [
    ["metrics/viewer_experience_score/overall", ""],
    ["metrics/views/overall", "measurement=sum"],
    ["metrics/video_startup_time/overall", "filters[]=page_url:secret"],
    ["metrics/views/overall", "metric_filters[]=views>0"],
    ["metrics/views/overall", "filters[]=+video_id:video"],
    ["metrics/views/overall", "unknown=1"],
    ["metrics/views/timeseries", "group_by=second"],
    ["metrics/views/breakdown", "group_by=__proto__"],
    ["metrics/views/breakdown", "group_by=video_id&order_by=negative_impact"],
    ["video-views", "limit=0"],
    ["dimensions/page_url", ""],
  ])
    expect((await request(path, query)).statusCode, path + "?" + query).toBe(
      400,
    );
  for (const query of [
    "timeframe[]=31:days",
    "timeframe[]=bad",
    "timeframe[]=2&timeframe[]=1",
  ])
    expect(
      (await app.inject({ url: "/data/v1/video-views?" + query, headers }))
        .statusCode,
    ).toBe(400);
});

it("moves historical end buckets on an accepted late correction while retaining finalization", async () => {
  const view = randomUUID(),
    start = (base + 245) * 1000;
  const first = {
    env_key: key,
    view_id: view,
    video_id: "late-video",
    view_start: start,
    view_sequence_number: 1,
    viewer_time: start + 5000,
    event: "viewend",
    view_playing_time_ms_cumulative: 100,
    view_watch_time: 200,
    view_time_to_first_frame: 100,
  };
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [first],
  });
  await pool.query(
    "UPDATE data_views SET finalized_at=now()-interval '1 minute',correction_deadline_at=now()+interval '59 minutes' WHERE tenant_id=$1 AND sdk_view_id=$2",
    [tenant, view],
  );
  const original = (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
  expect(
    (await request("video-views", "filters[]=video_id:late-video")).json()
      .total_row_count,
  ).toBe(1);
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        ...first,
        view_sequence_number: 2,
        viewer_time: (base + 450) * 1000,
        view_playing_time_ms_cumulative: 200,
      },
    ],
  });
  expect(
    (await request("video-views", "filters[]=video_id:late-video")).json()
      .total_row_count,
  ).toBe(0);
  const later = await app.inject({
    url: `/data/v1/video-views?timeframe[]=${base + 400}&timeframe[]=${base + 500}&filters[]=video_id:late-video`,
    headers,
  });
  expect(later.json().total_row_count).toBe(1);
  const updated = (
    await pool.query("SELECT * FROM data_views WHERE id=$1", [original.id])
  ).rows[0];
  expect(updated.finalized_at.getTime()).toBe(original.finalized_at.getTime());
});

it("keeps error counts and their denominator in one snapshot during a real late correction", async () => {
  const ids = [randomUUID(), randomUUID()],
    time = (base + 150) * 1000;
  for (const id of ids)
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events: [
        {
          env_key: key,
          view_id: id,
          video_id: "snapshot-errors",
          view_start: time - 2000,
          viewer_time: time - 2000,
          view_sequence_number: 1,
          event: "play",
        },
        {
          env_key: key,
          view_id: id,
          video_id: "snapshot-errors",
          viewer_time: time,
          view_sequence_number: 2,
          event: "error",
          player_error_code: 99,
        },
      ],
    });
  await pool.query(
    "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '60 minutes' WHERE tenant_id=$1 AND sdk_view_id=ANY($2::text[])",
    [tenant, ids],
  );
  const original = pool.query.bind(pool);
  let corrected = false;
  const spy = vi.spyOn(pool, "query").mockImplementation((async (
    text: string,
    values: unknown[],
  ) => {
    const result = await original(text, values);
    if (
      !corrected &&
      typeof text === "string" &&
      text.includes("jsonb_array_elements")
    ) {
      corrected = true;
      await ingestData({
        metadata: { transmission_timestamp: Date.now() },
        events: [
          {
            env_key: key,
            view_id: ids[0],
            video_id: "outside-errors",
            viewer_time: time + 1000,
            view_sequence_number: 3,
            event: "viewend",
          },
        ],
      });
    }
    return result;
  }) as typeof pool.query);
  try {
    const result = await request(
      "errors",
      "filters[]=video_id:snapshot-errors",
    );
    expect(result.statusCode).toBe(200);
    expect(corrected).toBe(true);
    expect(result.json().data[0]).toMatchObject({ count: 2, percentage: 1 });
  } finally {
    spy.mockRestore();
  }
});

it("returns view projection and event timeline from one snapshot during a real append", async () => {
  const id = randomUUID(),
    time = (base + 160) * 1000,
    common = {
      env_key: key,
      view_id: id,
      video_id: "snapshot-detail",
      view_start: time - 2000,
    };
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        ...common,
        event: "playing",
        view_sequence_number: 1,
        viewer_time: time - 1000,
        view_playing_time_ms_cumulative: 0,
      },
      {
        ...common,
        event: "pause",
        view_sequence_number: 2,
        viewer_time: time,
        view_playing_time_ms_cumulative: 1000,
      },
    ],
  });
  const view = (
    await pool.query(
      "SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, id],
    )
  ).rows[0].id;
  const original = pool.query.bind(pool);
  let corrected = false;
  const spy = vi.spyOn(pool, "query").mockImplementation((async (
    text: string,
    values: unknown[],
  ) => {
    const result = await original(text, values);
    if (
      !corrected &&
      typeof text === "string" &&
      text.includes("projection") &&
      text.includes("data_views") &&
      /\b(?:v\.)?id\s*=\s*\$1/.test(text)
    ) {
      corrected = true;
      await ingestData({
        metadata: { transmission_timestamp: Date.now() },
        events: [
          {
            ...common,
            event: "viewend",
            view_sequence_number: 3,
            viewer_time: time + 1000,
            view_playing_time_ms_cumulative: 2000,
          },
        ],
      });
    }
    return result;
  }) as typeof pool.query);
  try {
    const result = await app.inject({
      url: "/data/v1/video-views/" + view,
      headers,
    });
    expect(result.statusCode).toBe(200);
    expect(corrected).toBe(true);
    const data = result.json().data;
    expect(Number(data.view_playing_time)).toBe(
      data.events.at(-1).details.view_playing_time_ms_cumulative,
    );
  } finally {
    spy.mockRestore();
  }
});

it("exposes startup and overall failure independently from playback failure", async () => {
  const id = randomUUID(),
    time = (base + 170) * 1000,
    common = {
      env_key: key,
      view_id: id,
      video_id: "startup-list",
      view_start: time,
    };
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      { ...common, event: "play", view_sequence_number: 1, viewer_time: time },
      {
        ...common,
        event: "error",
        view_sequence_number: 2,
        viewer_time: time + 1000,
        player_error_code: 42,
      },
      {
        ...common,
        event: "viewend",
        view_sequence_number: 3,
        viewer_time: time + 2000,
      },
    ],
  });
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1 AND sdk_view_id=$2",
    [tenant, id],
  );
  const result = await request(
    "video-views",
    "filters[]=video_id:startup-list",
  );
  expect(result.json().data[0]).toMatchObject({
    video_startup_failure: true,
    has_fatal_error: true,
    playback_failure: false,
  });
});
