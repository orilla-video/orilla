import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  it,
  expect,
  vi,
} from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp(),
  base = "/data/v1/subview-metrics";
let tenant: string,
  foreign: string,
  token: string,
  foreignToken: string,
  secret: string,
  key: string,
  start: number,
  end: number;
const auth = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const call = (path: string, id = token) =>
  app.inject({ method: "GET", url: base + path, headers: auth(id) });
const url = (op: string, type = "rendition", extra = "") =>
  `/playing_time/${type}/${op}?timeframe[]=${start / 1000}&timeframe[]=${end / 1000}${extra}`;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  token = randomUUID();
  foreignToken = randomUUID();
  secret = randomUUID();
  key = "subview-api-" + randomUUID();
  end = Math.floor((Date.now() - 120000) / 3600000) * 3600000;
  start = end - 7200000;
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data subviews API fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  for (const [id, env] of [
    [token, tenant],
    [foreignToken, foreign],
  ])
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,ARRAY['data:read'])",
      [id, env, digest(secret)],
    );
});
afterEach(async () => {
  vi.restoreAllMocks();
  const ids = [tenant, foreign];
  // Large query fixtures are removed in bounded batches. A single 100k-parent
  // cascade can keep a pre-bulk generic FK plan for the entire statement, long
  // after child table cardinality changed; timed-out hooks then block schema QA.
  await pool.query(
    "DELETE FROM data_subviews WHERE tenant_id=ANY($1::uuid[])",
    [ids],
  );
  await pool.query("DELETE FROM data_events WHERE tenant_id=ANY($1::uuid[])", [
    ids,
  ]);
  // Child tables just lost a million fixture rows. Refresh planner statistics
  // before parent FK checks, including cached plans from earlier test cases.
  await pool.query("ANALYZE data_subviews, data_events");
  while (
    (
      await pool.query(
        "DELETE FROM data_views WHERE id IN(SELECT id FROM data_views WHERE tenant_id=ANY($1::uuid[]) LIMIT 1000)",
        [ids],
      )
    ).rowCount
  ) {}
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [ids]);
}, 60000);
afterAll(async () => {
  await app.close();
  await pool.end();
});

// Literal normalized rows are intentional query fixtures, independent of the
// projector. The storage suite separately proves ingest produces these rows.
async function view(
  options: {
    video?: string;
    status?: string;
    counter?: number;
    finalized?: boolean;
    from?: number;
    to?: number;
    unplaced?: number;
  } = {},
) {
  const id = randomUUID(),
    from = options.from ?? start,
    to = options.to ?? end;
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,subviews,event_count,first_event_at,last_event_at,last_received_at,finalized_at)
 VALUES($1,$2,$3,$4,$5,2,to_timestamp($6/1000.0),to_timestamp($7/1000.0),now(),CASE WHEN $8 THEN now() ELSE NULL END)`,
    [
      id,
      tenant,
      randomUUID(),
      JSON.stringify({
        attempted: true,
        videoId: options.video ?? "course",
        attributes: {
          video_id: options.video ?? "course",
          video_title: "Course",
        },
      }),
      JSON.stringify({
        version: 1,
        status: options.status ?? "ready",
        playingTimeMs: options.counter ?? 0,
        placedPlayingTimeMs: options.counter ?? 0,
        unplacedPlayingTimeMs: options.unplaced ?? 0,
        firstOccurredAt: from,
        lastOccurredAt: to,
      }),
      from,
      to,
      options.finalized !== false,
    ],
  );
  return id;
}
async function interval(
  id: string,
  sequence: number,
  from: number,
  to: number,
  ms: number,
  height: number | null = 360,
  mode = "standard",
) {
  for (const [type, attrs] of [
    ["rendition", { video_source_height: height }],
    ["playback_mode", { player_playback_mode: mode }],
  ] as const)
    await pool.query(
      "INSERT INTO data_subviews(view_id,tenant_id,subview_type,from_sequence,to_sequence,start_ms,end_ms,playing_ms,attrs,attribution) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'observed')",
      [
        id,
        tenant,
        type,
        sequence - 1,
        sequence,
        from,
        to,
        ms,
        JSON.stringify(attrs),
      ],
    );
}

it("serves all six operations with canonical envelopes and one coherent native timeseries snapshot", async () => {
  const a = await view({ counter: 600 });
  await interval(a, 2, start, start + 3600000, 100);
  await interval(a, 3, start + 3600000, end, 500, 720, "fullscreen");
  const overall = await call(url("overall"));
  expect(overall.statusCode, overall.body).toBe(200);
  expect(overall.headers["cache-control"]).toBe("no-store");
  expect(overall.json()).toMatchObject({
    data: { metric_value: 600 },
    meta: { subview_type: "rendition", metric: "playing_time", unit: "ms" },
    total_row_count: null,
    orilla: {
      algorithm: "orilla.subview-counters.v1",
      status: "ready",
      overall_ms: 600,
      coverage: {
        selected_views: 1,
        usable_views: 1,
        excluded_views: 0,
        unplaced_views: 0,
        unknown_group_ms: 600,
      },
    },
  });
  const breakdown = await call(
    url("breakdown", "rendition", "&group_by[]=video_source_height&limit=1"),
  );
  expect(breakdown.statusCode, breakdown.body).toBe(200);
  expect(breakdown.json()).toMatchObject({
    data: [
      { breakdown_value: "[720]", group_by_values: [720], metric_value: 500 },
    ],
    total_row_count: 2,
    orilla: { coverage: { unknown_group_ms: 0 } },
  });
  expect(
    (
      await call(
        url(
          "breakdown",
          "rendition",
          "&group_by[]=video_source_height&limit=1&page=3",
        ),
      )
    ).json(),
  ).toMatchObject({ data: [], total_row_count: 2 });
  const compare = await call(
    url(
      "comparison",
      "rendition",
      "&group_by[]=video_source_height&dimension=video_id&values[]=course&values[]=none&breakdown_value_limit=1",
    ),
  );
  expect(compare.statusCode, compare.body).toBe(200);
  expect(compare.json().data).toMatchObject([
    {
      dimension_value: "course",
      values: [
        { breakdown_value: "[720]", metric_value: 500 },
        { breakdown_value: "other", metric_value: 100 },
      ],
    },
    { dimension_value: "none", values: [] },
  ]);
  const series = await call(
    url(
      "breakdown-timeseries",
      "rendition",
      "&group_by[]=video_source_height&breakdown_value_limit=1",
    ),
  );
  expect(series.statusCode, series.body).toBe(200);
  expect(series.json()).toMatchObject({
    meta: { complete_through: new Date(end).toISOString() },
    total_row_count: 2,
    orilla: {
      overall_ms: 600,
      breakdown: [
        { breakdown_value: "[720]", metric_value: 500 },
        { breakdown_value: "other", metric_value: 100 },
      ],
    },
  });
  expect(
    series
      .json()
      .data.map((b: any) => [
        b.status,
        b.values.map((r: any) => r.metric_value),
      ]),
  ).toEqual([
    ["complete", [0, 100]],
    ["complete", [500, 0]],
  ]);
  const dimensions = await call("/rendition/dimensions");
  expect(dimensions.statusCode, dimensions.body).toBe(200);
  expect(dimensions.json().data.view).toContain("video_id");
  expect(dimensions.json().data.view).not.toContain("country");
  expect(dimensions.json().data.subview).toContain("video_source_fps");
  expect(dimensions.json().total_row_count).toBeNull();
  const values = await call(
    `/rendition/dimensions/video_source_height?timeframe[]=${start / 1000}&timeframe[]=${end / 1000}`,
  );
  expect(values.statusCode, values.body).toBe(200);
  expect(values.json()).toMatchObject({
    data: [
      { value: "720", playing_time: 500 },
      { value: "360", playing_time: 100 },
    ],
    total_row_count: 2,
    meta: { dimension_name: "video_source_height" },
  });
  expect(
    (
      await call(
        url(
          "overall",
          "playback_mode",
          "&filters[]=player_playback_mode:fullscreen",
        ),
      )
    ).json().data.metric_value,
  ).toBe(500);
});

it("selects overlapping lifetimes, clips segments, and fences exclusive end and unfinalized views", async () => {
  const a = await view({ from: start - 1000, to: start + 1000, counter: 1000 });
  await interval(a, 2, start - 1000, start + 1000, 1000);
  const b = await view({ from: end, to: end + 1000, counter: 1000 });
  await interval(b, 2, end, end + 1000, 1000);
  const c = await view({ finalized: false, counter: 1000 });
  await interval(c, 2, start, end, 1000);
  const response = await call(url("overall"));
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    data: { metric_value: 500 },
    orilla: { coverage: { selected_views: 1, usable_views: 1 } },
  });
});

it("distinguishes no views, missing coverage, unplaced-only time and explicit measured zero", async () => {
  expect((await call(url("overall"))).json()).toMatchObject({
    data: { metric_value: 0 },
    orilla: { status: "no_views" },
  });
  await view({ status: "missing" });
  expect((await call(url("overall"))).json()).toMatchObject({
    data: { metric_value: 0 },
    orilla: {
      status: "coverage_unavailable",
      coverage: { selected_views: 1, usable_views: 0, excluded_views: 1 },
    },
  });
  await view({ counter: 1000, unplaced: 1000 });
  expect((await call(url("overall"))).json()).toMatchObject({
    data: { metric_value: 0 },
    orilla: {
      status: "coverage_unavailable",
      coverage: { unplaced_views: 1, excluded_views: 2 },
    },
  });
  await view({ counter: 0 });
  expect((await call(url("overall"))).json()).toMatchObject({
    data: { metric_value: 0 },
    orilla: {
      status: "ready",
      coverage: {
        selected_views: 3,
        usable_views: 1,
        excluded_views: 2,
        unplaced_views: 1,
      },
    },
  });
});

it("keeps missing and literal selectors separate through catalog, filters and comparison", async () => {
  for (const value of [null, "__empty__", "\\name", "x%_"]) {
    const id = await view({ counter: 10 });
    await interval(id, 2, start, start + 1000, 10);
    await pool.query(
      "UPDATE data_subviews SET attrs=jsonb_build_object('video_source_codec',$2::text) WHERE view_id=$1 AND subview_type='rendition'",
      [id, value],
    );
  }
  const catalog = await call(
    `/rendition/dimensions/video_source_codec?timeframe[]=${start / 1000}&timeframe[]=${end / 1000}&order_by=value&order_direction=asc`,
  );
  expect(catalog.statusCode, catalog.body).toBe(200);
  expect(
    catalog.json().data.map((r: any) => [r.value, r.orilla.display_value]),
  ).toEqual([
    ["\\\\name", "\\name"],
    ["\\__empty__", "__empty__"],
    ["x%_", "x%_"],
    ["__empty__", null],
  ]);
  for (const selector of ["__empty__", "\\__empty__", "\\\\name"]) {
    const res = await call(
      url(
        "overall",
        "rendition",
        "&filters[]=" + encodeURIComponent("video_source_codec:" + selector),
      ),
    );
    expect(res.json().data.metric_value).toBe(10);
  }
  const res = await call(
    url(
      "comparison",
      "rendition",
      "&group_by[]=video_source_codec&dimension=video_source_codec&values[]=__empty__&values[]=" +
        encodeURIComponent("\\__empty__"),
    ),
  );
  expect(res.statusCode, res.body).toBe(200);
  expect(
    res
      .json()
      .data.map((g: any) => [g.dimension_value, g.values[0].group_by_values]),
  ).toEqual([
    ["__empty__", [null]],
    ["\\__empty__", ["__empty__"]],
  ]);
});

it("watermarks against pending parent views despite subview filters and omits subsequent buckets", async () => {
  const pending = start + 1800000;
  await view({ from: pending, to: end, finalized: false });
  const a = await view({ counter: 100 });
  await interval(a, 2, start, start + 3600000, 100, 720);
  const response = await call(
    url(
      "breakdown-timeseries",
      "rendition",
      "&group_by[]=video_source_height&filters[]=video_source_height:720",
    ),
  );
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    meta: { complete_through: new Date(pending).toISOString() },
    total_row_count: 1,
    data: [{ status: "partial", values: [{ metric_value: 100 }] }],
  });
  const filtered = await call(
    url(
      "breakdown-timeseries",
      "rendition",
      "&group_by[]=video_source_height&filters[]=video_id:missing",
    ),
  );
  expect(filtered.json().total_row_count).toBe(2);
});

it("applies repeated parent includes with OR and retains null for negative literal filters in actual SQL", async () => {
  for (const video of ["a", "b", "null-fixture"]) {
    const id = await view({ video, counter: 100 });
    await interval(id, 2, start, end, 100);
    if (video === "null-fixture")
      await pool.query(
        "UPDATE data_views SET projection=jsonb_set(projection,'{attributes,video_id}','null') WHERE id=$1",
        [id],
      );
  }
  for (const [filters, total] of [
    ["&filters[]=video_id:a&filters[]=video_id:b", 200],
    ["&filters[]=!video_id:a", 200],
    ["&filters[]=!video_id:__empty__", 200],
    ["&filters[]=video_id:a&filters[]=video_id:b&filters[]=!video_id:b", 100],
  ] as const) {
    const response = await call(url("overall", "rendition", filters));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.metric_value).toBe(total);
  }
});

it("requires data-read credentials and keeps native viewers within their environment", async () => {
  const a = await view({ counter: 100 });
  await interval(a, 2, start, end, 100);
  expect(
    (await app.inject({ method: "GET", url: base + url("overall") }))
      .statusCode,
  ).toBe(401);
  expect((await call(url("overall"), foreignToken)).json()).toMatchObject({
    data: { metric_value: 0 },
    orilla: { status: "no_views" },
  });
  const writer = randomUUID();
  await pool.query(
    "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,ARRAY['data:write'])",
    [writer, tenant, digest(secret)],
  );
  expect((await call(url("overall"), writer)).statusCode).toBe(403);
  const org = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url");
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Subview native fixture')",
      [org],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Fixture')",
      [tenant, org],
    );
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','synthetic')",
      [user, user + "@subviews.example.test"],
    );
    await pool.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
      [org, user],
    );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,'unused',now()+interval '1 hour')",
      [digest(session), user],
    );
    const headers = {
      "x-environment-id": tenant,
      cookie: "orilla_session=" + session,
      origin: config.webOrigin,
    };
    const native = await app.inject({
      method: "GET",
      url: "/v1/data/subview-metrics" + url("overall"),
      headers,
    });
    expect(native.statusCode, native.body).toBe(200);
    expect(native.json().data.metric_value).toBe(100);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/data/subview-metrics" + url("overall"),
          headers: { ...headers, "x-environment-id": foreign },
        })
      ).statusCode,
    ).toBe(404);
  } finally {
    await pool.query("DELETE FROM environments WHERE id=$1", [tenant]);
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  }
});

it("rejects unsupported metrics, types, dimensions and options explicitly", async () => {
  for (const path of [
    "/watch_time/rendition/overall",
    "/playing_time/invented/overall",
    "/rendition/dimensions/country",
    url("overall", "rendition", "&limit=1"),
    url("breakdown", "playback_mode", "&group_by[]=video_source_height"),
    url("comparison", "rendition", "&dimension=video_id&values[]=a&values[]=a"),
  ])
    expect((await call(path)).statusCode, path).toBe(400);
  const caps = (
    await app.inject({
      method: "GET",
      url: "/data/v1/capabilities",
      headers: auth(),
    })
  ).json();
  expect(caps.data.subviews).toMatchObject({
    algorithm: "orilla.subview-counters.v1",
    metrics: ["playing_time"],
    types: ["rendition", "playback_mode"],
  });
  expect(caps.data.unsupported).not.toContain("subviews");
});

it("reads counts and both interval passes in one snapshot during actual late-event ingestion and deletion", async () => {
  expect((await call(url("overall"))).statusCode).toBe(200);
  const sdkView = randomUUID(),
    event = (
      n: number,
      time: number,
      counter: number,
      extra: Record<string, unknown> = {},
    ) => ({
      ake: key,
      xid: sdkView,
      xsqno: n,
      uti: time,
      e: "heartbeat",
      xpntimscv: counter,
      ...extra,
    });
  const ingest = async (events: unknown[]) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(end);
    try {
      await ingestData({ metadata: { transmission_timestamp: end }, events });
    } finally {
      clock.mockRestore();
    }
  };
  await ingest([
    event(1, start, 0, { e: "viewstart", vid: "snapshot", vsoht: 360 }),
    event(3, end, 100, { e: "pause" }),
  ]);
  const a = (
      await pool.query(
        "SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
        [tenant, sdkView],
      )
    ).rows[0].id,
    b = await view({ counter: 100 });
  await interval(b, 2, start, end, 100, 1080);
  await pool.query(
    "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE id=$1",
    [a],
  );
  const client = await pool.connect(),
    connect = pool.connect.bind(pool),
    query = client.query.bind(client);
  let claimed = false,
    ready!: () => void,
    release!: () => void;
  const counted = new Promise<void>((r) => (ready = r)),
    gate = new Promise<void>((r) => (release = r));
  const connectSpy = vi.spyOn(pool, "connect").mockImplementation(((
    ...args: any[]
  ) => {
    if (args.length || claimed) return (connect as any)(...args);
    claimed = true;
    return Promise.resolve(client);
  }) as any);
  const querySpy = vi.spyOn(client, "query").mockImplementation(((
    ...args: any[]
  ) => {
    const result = (query as any)(...args);
    if (
      typeof args[0] === "string" &&
      args[0].includes("count(*)") &&
      args[0].includes("data_views")
    )
      return Promise.resolve(result).then(async (v) => {
        ready();
        await gate;
        return v;
      });
    return result;
  }) as any);
  const response = call(
    url("breakdown-timeseries", "rendition", "&group_by[]=video_source_height"),
  );
  try {
    await counted;
    await pool.query("DELETE FROM data_views WHERE id=$1", [b]);
    await ingest([
      event(2, end - 50, 50, { e: "renditionchange", vsoht: 720 }),
    ]);
    release();
    const res = await response;
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      orilla: {
        overall_ms: 200,
        coverage: { selected_views: 2, unknown_group_ms: 100 },
      },
      data: [
        {
          values: [
            { group_by_values: [1080], metric_value: 50 },
            { group_by_values: [null], metric_value: 0 },
          ],
        },
        {
          values: [
            { group_by_values: [1080], metric_value: 50 },
            { group_by_values: [null], metric_value: 100 },
          ],
        },
      ],
    });
  } finally {
    release();
    await response;
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
  expect(
    (
      await call(
        url("breakdown", "rendition", "&group_by[]=video_source_height"),
      )
    ).json(),
  ).toMatchObject({
    data: [
      { group_by_values: [360], metric_value: 50 },
      { group_by_values: [720], metric_value: 50 },
    ],
    total_row_count: 2,
    orilla: {
      overall_ms: 100,
      coverage: { selected_views: 1, unknown_group_ms: 0 },
    },
  });
});

it("fails a real million-interval cohort before returning partial aggregates", async () => {
  await pool.query(
    `WITH views AS (
 INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,subviews,first_event_at,last_event_at,last_received_at,finalized_at)
 SELECT gen_random_uuid(),$1,gen_random_uuid()::text,'{"attempted":true}',jsonb_build_object('version',1,'status','ready','playingTimeMs',9999,'firstOccurredAt',$2::bigint,'lastOccurredAt',$3::bigint),now(),now(),now(),now() FROM generate_series(1,101) RETURNING id
 ) INSERT INTO data_subviews(view_id,tenant_id,subview_type,from_sequence,to_sequence,start_ms,end_ms,playing_ms,attrs,attribution)
 SELECT views.id,$1,'rendition',n-1,n,$2,$3,1,'{}','missing_metadata' FROM views CROSS JOIN generate_series(2,10000) n`,
    [tenant, start, end],
  );
  const response = await call(url("overall"));
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json().error.type).toBe("subview_limit");
}, 60000);

it("bounds an actual blocked PostgreSQL statement and returns no partial response", async () => {
  const client = await pool.connect();
  await client.query("BEGIN");
  await client.query("LOCK TABLE data_views IN ACCESS EXCLUSIVE MODE");
  try {
    const response = await call(url("overall"));
    expect(response.statusCode, response.body).toBe(413);
    expect(response.json().error.type).toBe("subview_limit");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

it("fails the actual oversized view cohort before streaming instead of truncating", async () => {
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,subviews,first_event_at,last_event_at,last_received_at,finalized_at)
 SELECT gen_random_uuid(),$1,gen_random_uuid()::text,'{"attempted":true}',jsonb_build_object('version',1,'status','ready','playingTimeMs',0,'firstOccurredAt',$2::bigint,'lastOccurredAt',$3::bigint),now(),now(),now(),now() FROM generate_series(1,100001)`,
    [tenant, start, end],
  );
  expect((await call(url("overall"))).statusCode).toBe(413);
});

it("uses actual newly ingested events for the read path without requiring seeded summaries", async () => {
  const stamp = Date.now(),
    sdkView = randomUUID();
  await ingestData({
    metadata: { transmission_timestamp: stamp + 1000 },
    events: [
      {
        ake: key,
        xid: sdkView,
        xsqno: 1,
        uti: stamp,
        e: "viewstart",
        vid: "actual",
        xpntimscv: 0,
        vsoht: 360,
      },
      {
        ake: key,
        xid: sdkView,
        xsqno: 2,
        uti: stamp + 1000,
        e: "pause",
        xpntimscv: 1000,
      },
    ],
  });
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1 AND sdk_view_id=$2",
    [tenant, sdkView],
  );
  const response = await call(
    "/playing_time/rendition/breakdown?timeframe[]=1:hours&group_by[]=video_source_height",
  );
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    data: [{ group_by_values: [360], metric_value: 1000 }],
    orilla: {
      status: "ready",
      coverage: { selected_views: 1, usable_views: 1 },
    },
  });
});
