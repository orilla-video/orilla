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
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { maintainData } from "../apps/api/src/modules/analytics/maintenance.js";
import { buildApp } from "../apps/api/src/app.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp(),
  base = "/data/v1/engagement";
let tenant: string, key: string, view: string, stamp: number;
let token: string,
  reader: string,
  foreign: string,
  foreignToken: string,
  secret: string;
const auth = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const call = (path: string, id = token) =>
  app.inject({ method: "GET", url: base + path, headers: auth(id) });
const event = (sequence: number, fields: Record<string, unknown> = {}) => ({
  ake: key,
  xid: view,
  xsqno: sequence,
  uti: stamp,
  e: "heartbeat",
  ...fields,
});
const send = (events: Array<Record<string, unknown>>) =>
  ingestData({ metadata: { transmission_timestamp: stamp }, events });
const row = async () =>
  (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
const start = () =>
  event(1, {
    e: "viewstart",
    vid: "video-fixture",
    vasid: "asset-fixture",
    vpbid: "playback-fixture",
    vsodu: 20000,
    vpbrg: "[]",
  });
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  token = randomUUID();
  reader = randomUUID();
  foreignToken = randomUUID();
  secret = randomUUID();
  key = "engagement-fixture-" + randomUUID();
  view = randomUUID();
  stamp = Date.now();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data engagement API fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read", "data:write"]],
    [reader, tenant, ["data:read"]],
    [foreignToken, foreign, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [id, env, digest(secret), scopes],
    );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function asset(env = tenant) {
  const id = randomUUID(),
    playback = randomUUID(),
    extra = "public-" + randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed) VALUES($1,$2,$3,'Engagement fixture','fixture.mp4','ready','engagement-fixture',1,10,true)",
    [id, env, playback],
  );
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [extra, id],
  );
  return { id, playback, extra };
}
async function tracked(
  videoId: string,
  assetId?: string,
  playbackId?: string,
  ranges: string | null = '["0:2000","8000:10000","0:1000"]',
  duration = 10000,
  finalized = true,
) {
  view = randomUUID();
  await send([
    event(1, {
      e: "viewstart",
      vid: videoId,
      ...(assetId ? { vasid: assetId } : {}),
      ...(playbackId ? { vpbid: playbackId } : {}),
      vsodu: duration,
      vpbrg: ranges,
    }),
  ]);
  const result = await row();
  if (finalized)
    await pool.query(
      "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE id=$1",
      [result.id],
    );
  return result.id;
}

it("persists the latest cumulative snapshot atomically and charges duplicate packets only once", async () => {
  const snapshot = event(2, { vpbrg: '["0:600","10000:10500","0:300"]' });
  await send([start(), snapshot]);
  const first = await row();
  expect(first.engagement).toMatchObject({
    version: 1,
    status: "ready",
    videoId: "video-fixture",
    assetId: "asset-fixture",
    playbackId: "playback-fixture",
    ranges: [
      [0, 600],
      [10000, 10500],
      [0, 300],
    ],
    snapshotSequence: 2,
  });
  const bytes =
    Buffer.byteLength("[]") +
    Buffer.byteLength('["0:600","10000:10500","0:300"]');
  expect(first.range_bytes).toBe(bytes);
  await send([start(), snapshot]);
  expect((await row()).range_bytes).toBe(bytes);
  expect((await row()).event_count).toBe(2);
});

it("repairs earlier metadata and late snapshots by sequence while preserving finalized visibility", async () => {
  await send([event(3, { vpbrg: '["0:600","10000:10500"]' })]);
  expect((await row()).engagement.status).toBe("missing");
  await send([start()]);
  const id = (await row()).id;
  await pool.query(
    "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE id=$1",
    [id],
  );
  await send([event(2, { vpbrg: '["0:600"]' })]);
  const result = await row();
  expect(result.engagement).toMatchObject({
    status: "ready",
    snapshotSequence: 3,
    ranges: [
      [0, 600],
      [10000, 10500],
    ],
  });
  expect(result.finalized_at).not.toBeNull();
});

it("rejects a range-budget overflow without committing other events from the batch", async () => {
  await send([start()]);
  const first = await row();
  await pool.query("UPDATE data_views SET range_bytes=8388608 WHERE id=$1", [
    first.id,
  ]);
  await expect(
    send([event(2, { vpbrg: '["0:1000"]' }), event(3)]),
  ).rejects.toMatchObject({ statusCode: 413, code: "view_range_limit" });
  const result = await row();
  expect(result.range_bytes).toBe(8388608);
  expect(result.event_count).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_events WHERE view_id=$1",
        [first.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("maintenance backfills a finalized existing view without inventing discarded range data", async () => {
  await send([start(), event(2, { vpbrg: '["0:600"]' })]);
  const first = await row();
  await pool.query(
    "UPDATE data_views SET engagement='{}',created_at=now()-interval '1 day',finalized_at=now() WHERE id=$1",
    [first.id],
  );
  await maintainData({ limit: 1 });
  expect((await row()).engagement).toMatchObject({
    version: 1,
    status: "ready",
    ranges: [[0, 600]],
  });
  // Legacy packets never persisted the optional range field; replay stays unknown.
  view = randomUUID();
  const legacy: Record<string, unknown> = start();
  delete legacy.vpbrg;
  await send([legacy]);
  const old = await row();
  await pool.query(
    "UPDATE data_views SET engagement='{}',created_at=now()-interval '1 day',finalized_at=now() WHERE id=$1",
    [old.id],
  );
  await maintainData({ limit: 1 });
  expect((await row()).engagement).toMatchObject({
    version: 1,
    status: "missing",
    ranges: null,
  });
});

it("does not inspect healthy event histories just to discover there are no projection repairs", async () => {
  await send([start(), event(2, { vpbrg: '["0:600"]' })]);
  const template = await row();
  await pool.query(
    `WITH copies AS (
 INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,event_count,first_event_at,last_event_at,last_received_at,finalized_at,engagement,range_bytes,subviews)
 SELECT gen_random_uuid(),tenant_id,gen_random_uuid()::text,projection,event_count,first_event_at,last_event_at,last_received_at,now(),engagement,range_bytes,subviews
 FROM data_views CROSS JOIN generate_series(1,2000) WHERE id=$1 RETURNING id
 ) INSERT INTO data_events(view_id,tenant_id,sequence,payload,payload_hash,client_time,transmitted_at,occurred_at,received_at,monitor)
 SELECT copies.id,e.tenant_id,e.sequence,e.payload,e.payload_hash,e.client_time,e.transmitted_at,e.occurred_at,e.received_at,e.monitor
 FROM copies CROSS JOIN data_events e WHERE e.view_id=$1`,
    [template.id],
  );
  // A larger legacy corpus with no retained events must not tempt PostgreSQL
  // into scanning healthy histories before applying the repair predicate.
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,event_count,first_event_at,last_event_at,last_received_at,finalized_at)
 SELECT gen_random_uuid(),tenant_id,gen_random_uuid()::text,projection,0,first_event_at,last_event_at,last_received_at,now()
 FROM data_views CROSS JOIN generate_series(1,20000) WHERE id=$1`,
    [template.id],
  );
  await pool.query("ANALYZE data_views,data_events");
  const client = await pool.connect(),
    connect = pool.connect.bind(pool),
    query = client.query.bind(client);
  let claimed = false;
  const plans: any[] = [];
  const connectSpy = vi.spyOn(pool, "connect").mockImplementation(((
    ...args: any[]
  ) => {
    if (args.length || claimed) return (connect as any)(...args);
    claimed = true;
    return Promise.resolve(client);
  }) as any);
  const querySpy = vi.spyOn(client, "query").mockImplementation((async (
    text: string,
    values?: unknown[],
  ) => {
    if (typeof text === "string" && /^SELECT\b/i.test(text.trim()))
      plans.push(
        (await query("EXPLAIN (ANALYZE,FORMAT JSON) " + text, values)).rows[0][
          "QUERY PLAN"
        ][0].Plan,
      );
    return query(text, values);
  }) as any);
  try {
    await maintainData({ limit: 1 });
  } finally {
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
  expect(plans.length).toBeGreaterThan(0);
  const visited = (node: any): number =>
    (node["Relation Name"] === "data_events"
      ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
        (node["Actual Loops"] ?? 0)
      : 0) +
    (node.Plans ?? []).reduce(
      (total: number, child: any) => total + visited(child),
      0,
    );
  // A healthy 4,002-event corpus must not be walked on each maintenance tick.
  // Count actual PostgreSQL rows visited; no mocked plans or required index names.
  const inspected = plans.reduce((total, plan) => total + visited(plan), 0);
  console.info("Healthy maintenance actual event rows inspected:", inspected);
  if (inspected >= 500)
    console.info("Unexpected healthy history plans:", JSON.stringify(plans));
  expect(inspected).toBeLessThan(500);
});

it("serves all six methods with distinct asset, customer-video and playback cohorts", async () => {
  const a = await asset(),
    b = await asset();
  await tracked("course", a.id, a.extra);
  await tracked("course", a.id, a.playback);
  for (let i = 0; i < 3; i++) await tracked("course", b.id, b.playback);
  for (const [kind, id, field, count] of [
    ["assets", a.id, "asset_id", 2],
    ["videos", "course", "video_id", 5],
    ["playback-ids", a.extra, "playback_id", 1],
  ] as const) {
    const response = await call(`/${kind}/${id}/heatmap`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      data: { [field]: id, heatmap: [2, 1, 0, 0, 0, 0, 0, 0, 1, 1] },
      total_row_count: 1,
      orilla: {
        algorithm: "orilla.playback-ranges.v1",
        selected_views: count,
        eligible_views: count,
        excluded_views: 0,
        duration_ms: 10000,
        retention: [1, 1, 0, 0, 0, 0, 0, 0, 1, 1],
        status: "ready",
      },
    });
    const hotspots = await call(`/${kind}/${id}/hotspots`);
    expect(hotspots.statusCode, hotspots.body).toBe(200);
    expect(hotspots.json().data[field]).toBe(id);
    expect(hotspots.json().data.hotspots).toEqual(
      count >= 5
        ? [
            { start_ms: 0, end_ms: 1000, score: 1 },
            { start_ms: 8000, end_ms: 10000, score: 0.5 },
          ]
        : [],
    );
  }
  expect((await call("/videos/course/hotspots?limit=1")).json()).toMatchObject({
    data: { hotspots: [{ start_ms: 0, end_ms: 1000, score: 1 }] },
    total_row_count: 2,
  });
  expect(
    (await call("/videos/course/hotspots?order_direction=asc")).json().data
      .hotspots,
  ).toEqual([{ start_ms: 2000, end_ms: 8000, score: 0 }]);
  await tracked(a.id, undefined, undefined);
  expect(
    (await call(`/assets/${a.id}/heatmap`)).json().orilla.selected_views,
  ).toBe(3);
  expect(
    (await call(`/playback-ids/${a.extra}/heatmap`)).json().orilla
      .selected_views,
  ).toBe(1);
});

it("fences resource ownership and read scopes even when metadata names foreign IDs", async () => {
  const a = await asset(),
    b = await asset(foreign);
  await tracked("course", b.id, b.extra);
  for (const path of [
    `/assets/${b.id}/heatmap`,
    `/playback-ids/${b.extra}/heatmap`,
    `/assets/not-a-uuid/heatmap`,
    `/playback-ids/missing/heatmap`,
  ])
    expect((await call(path)).statusCode, path).toBe(404);
  expect((await call(`/assets/${a.id}/heatmap`, foreignToken)).statusCode).toBe(
    404,
  );
  expect(
    (await call("/videos/course/heatmap", foreignToken)).json(),
  ).toMatchObject({
    data: { heatmap: [] },
    orilla: { status: "no_views", selected_views: 0 },
  });
  expect((await call("/videos/course/heatmap", reader)).statusCode).toBe(200);
  expect(
    (await app.inject({ method: "GET", url: base + "/videos/course/heatmap" }))
      .statusCode,
  ).toBe(401);
  const writeOnly = randomUUID();
  await pool.query(
    "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,ARRAY['data:write'])",
    [writeOnly, tenant, digest(secret)],
  );
  expect((await call("/videos/course/heatmap", writeOnly)).statusCode).toBe(
    403,
  );
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [a.id]);
  expect((await call(`/assets/${a.id}/heatmap`)).statusCode).toBe(404);
  expect((await call(`/playback-ids/${a.extra}/heatmap`)).statusCode).toBe(404);
});

it("lets native viewers read their selected environment without granting access to another", async () => {
  const org = randomUUID(),
    user = randomUUID(),
    session = randomBytes(32).toString("base64url");
  try {
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Engagement native fixture')",
      [org],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Fixture')",
      [tenant, org],
    );
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','synthetic')",
      [user, user + "@engagement.example.test"],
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
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/data/engagement/videos/course/heatmap",
          headers,
        })
      ).statusCode,
    ).toBe(200);
    for (const id of ["a".repeat(101), "課".repeat(128)])
      expect(
        (
          await app.inject({
            method: "GET",
            url:
              "/v1/data/engagement/videos/" +
              encodeURIComponent(id) +
              "/heatmap",
            headers,
          })
        ).statusCode,
      ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/data/engagement/videos/" + "x".repeat(129) + "/heatmap",
          headers,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/data/engagement/videos/course/heatmap",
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

it("distinguishes missing coverage and known empty ranges without inventing a curve", async () => {
  const a = await asset();
  expect((await call(`/assets/${a.id}/heatmap`)).json()).toMatchObject({
    data: { asset_id: a.id, heatmap: [] },
    total_row_count: 0,
    orilla: { status: "no_views" },
  });
  await tracked("unknown", undefined, undefined, null);
  expect((await call("/videos/unknown/heatmap")).json()).toMatchObject({
    data: { heatmap: [] },
    total_row_count: 0,
    orilla: {
      status: "coverage_unavailable",
      selected_views: 1,
      eligible_views: 0,
      excluded_views: 1,
      retention: [],
    },
  });
  await tracked("unknown", undefined, undefined, "[]");
  expect((await call("/videos/unknown/heatmap")).json()).toMatchObject({
    data: { heatmap: Array(10).fill(0) },
    total_row_count: 1,
    orilla: {
      status: "ready",
      selected_views: 2,
      eligible_views: 1,
      excluded_views: 1,
    },
  });
});

it("rejects undeclared filters/pagination and invalid hotspot options rather than ignoring them", async () => {
  for (const suffix of [
    "?filters[]=video_id:x",
    "?page=1",
    "?limit=1",
    "?order_direction=asc",
    "?timeframe[]=31:days",
    "?timeframe[]=0:days",
    "?timeframe[]=2&timeframe[]=1",
    "?timeframe[]=1:days&timeframe[]=2:days&timeframe[]=3:days",
  ])
    expect(
      (await call("/videos/course/heatmap" + suffix)).statusCode,
      suffix,
    ).toBe(400);
  for (const suffix of [
    "?limit=0",
    "?limit=1001",
    "?limit=1.5",
    "?limit=1&limit=2",
    "?order_direction=ASC",
    "?filters[]=x",
  ])
    expect(
      (await call("/videos/course/hotspots" + suffix)).statusCode,
      suffix,
    ).toBe(400);
  const response = await call("/videos/course/heatmap");
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().timeframe[1] - response.json().timeframe[0]).toBe(
    604800,
  );
});

it("selects finalized attempted views by exclusive end bounds and rejects mixed durations", async () => {
  const begin = Math.floor(Date.now() / 1000) - 60,
    end = begin + 30;
  for (const ms of [
    begin * 1000 - 1,
    begin * 1000,
    end * 1000 - 1,
    end * 1000,
  ]) {
    const id = await tracked("bounded");
    await pool.query(
      "UPDATE data_views SET projection=jsonb_set(projection,'{endedAt}',to_jsonb($2::bigint)) WHERE id=$1",
      [id, ms],
    );
  }
  await tracked("bounded", undefined, undefined, "[]", 10000, false);
  const response = await call(
    `/videos/bounded/heatmap?timeframe[]=${begin}&timeframe[]=${end}`,
  );
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    timeframe: [begin, end],
    orilla: { selected_views: 2, eligible_views: 2 },
  });
  await tracked("mixed", undefined, undefined, "[]", 10000);
  await tracked("mixed", undefined, undefined, "[]", 20000);
  const mixed = await call("/videos/mixed/heatmap");
  expect(mixed.statusCode, mixed.body).toBe(409);
  expect(mixed.json().error.type).toBe("duration_conflict");
});

it("reads counts and streamed ranges from one snapshot during concurrent deletion and correction", async () => {
  const available = await call("/videos/snapshot/heatmap");
  expect(available.statusCode, available.body).toBe(200);
  const a = await tracked("snapshot"),
    b = await tracked("snapshot"),
    client = await pool.connect(),
    connect = pool.connect.bind(pool),
    query = client.query.bind(client);
  const sdkView = (
    await pool.query("SELECT sdk_view_id FROM data_views WHERE id=$1", [a])
  ).rows[0].sdk_view_id;
  let claimed = false;
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    counted = new Promise<void>((resolve) => {
      ready = resolve;
    });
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
      return Promise.resolve(result).then(async (value) => {
        ready();
        await gate;
        return value;
      });
    return result;
  }) as any);
  const response = call("/videos/snapshot/heatmap");
  try {
    await counted;
    await pool.query("DELETE FROM data_views WHERE id=$1", [b]);
    await send([
      event(2, {
        xid: sdkView,
        vpbrg: '["0:2000","8000:10000","0:1000","0:1000"]',
      }),
    ]);
    release();
    expect((await response).json()).toMatchObject({
      data: { heatmap: [2, 1, 0, 0, 0, 0, 0, 0, 1, 1] },
      orilla: { selected_views: 2, eligible_views: 2 },
    });
  } finally {
    release();
    await response;
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
  expect((await call("/videos/snapshot/heatmap")).json()).toMatchObject({
    data: { heatmap: [3, 1, 0, 0, 0, 0, 0, 0, 1, 1] },
    orilla: { selected_views: 1, eligible_views: 1 },
  });
  expect(a).not.toBe(b);
});

it("fails explicitly before streaming cohorts that exceed the actual view or range budgets", async () => {
  const seed = async (count: number, ranges: number[][]) => {
    const projection = { videoId: "budget", attempted: true, endedAt: stamp },
      engagement = { version: 1, status: "ready", durationMs: 10000, ranges };
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,first_event_at,last_event_at,last_received_at,finalized_at,projection,engagement) SELECT gen_random_uuid(),$1,gen_random_uuid()::text,now(),now(),now(),now(),$2::jsonb,$3::jsonb FROM generate_series(1,$4)",
      [tenant, JSON.stringify(projection), JSON.stringify(engagement), count],
    );
  };
  await seed(100001, []);
  expect((await call("/videos/budget/heatmap")).statusCode).toBe(413);
  await pool.query("DELETE FROM data_views WHERE tenant_id=$1", [tenant]);
  await seed(
    501,
    Array.from({ length: 2048 }, () => [0, 1]),
  );
  expect((await call("/videos/budget/heatmap")).statusCode).toBe(413);
});

it("bounds a blocked PostgreSQL read with the real statement timeout", async () => {
  const lock = await pool.connect();
  await lock.query("BEGIN");
  await lock.query("LOCK TABLE data_views IN ACCESS EXCLUSIVE MODE");
  try {
    const response = await call("/videos/locked/heatmap");
    expect(response.statusCode, response.body).toBe(413);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
});
