import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";

const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  otherToken = randomUUID(),
  videoToken = randomUUID(),
  secret = randomUUID(),
  key = "cdn-" + randomUUID();
const database = "cdn_trace_" + randomUUID().replaceAll("-", ""),
  previousURL = process.env.DATABASE_URL;
const basic = (id = token) => ({
  authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
});
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const base = Date.now() - 60000,
  window = [Math.floor(base / 1000) - 1, Math.ceil(base / 1000) + 30];
const query = new URLSearchParams(
  window.map((x) => ["timeframe[]", String(x)]),
);
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false;
const endpoint = "/data/v1/dimensions/video_cdn_trace/elements";
const get = (
  path = endpoint,
  extra: Record<string, string | readonly string[]> = {},
  headers = basic(),
) => {
  const q = new URLSearchParams(query);
  for (const [k, v] of Object.entries(extra))
    for (const value of typeof v === "string" ? [v] : v) q.append(k, value);
  return app.inject({ url: path + "?" + q, headers });
};
const packet = (id: string, events: Array<Record<string, unknown>>) => ({
  metadata: { transmission_timestamp: Date.now() },
  events: events.map((event, i) => ({
    env_key: key,
    view_id: id,
    view_sequence_number: i + 1,
    viewer_time: base + i * 100,
    event: "play",
    ...event,
  })),
});
const send = (input: unknown) =>
  app.inject({
    method: "POST",
    url: "/",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify(input),
  });

beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  const root = previousURL ?? runtime.DATABASE_URL;
  admin = new Pool({ connectionString: root, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(root);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const { buildApp } = await import("../apps/api/src/app.js");
  app = await buildApp();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'CDN fixture'),($2,'Other CDN fixture')",
    [tenant, foreign],
  );
  for (const [id, env, scopes] of [
    [token, tenant, ["data:read"]],
    [otherToken, foreign, ["data:read"]],
    [videoToken, tenant, ["video:read"]],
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
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'CDN')",
    [randomUUID(), tenant, key],
  );
  for (const events of [
    [
      { video_cdn: "fastly", video_id: "A", view_time_to_first_frame: 100 },
      { video_cdn: "akamai" },
      { video_cdn: "fastly" },
      { event: "viewend" },
    ],
    [
      { video_cdn: "fastly", video_id: "B", view_time_to_first_frame: 1500 },
      { event: "viewend" },
    ],
    [{ video_id: "unknown" }, { event: "viewend" }],
    [
      { video_cdn: "akamai", video_id: "partial" },
      { event: "viewend", view_sequence_number: 3 },
    ],
  ])
    expect((await send(packet(randomUUID(), events))).statusCode).toBe(204);
  await pool.query(
    "UPDATE data_views SET finalized_at=now()-interval '1 second' WHERE tenant_id=$1",
    [tenant],
  );
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  } finally {
    await admin?.end();
    if (previousURL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousURL;
  }
});

it("counts each provider once per view and exposes partial versus unknown coverage", async () => {
  const response = await get();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    data: [
      { value: "akamai", total_count: 2 },
      { value: "fastly", total_count: 2 },
    ],
    total_row_count: 2,
    orilla: {
      coverage: {
        selected_views: 4,
        observed_views: 3,
        unknown_views: 1,
        incomplete_trace_views: 1,
      },
    },
  });
  const values = await get("/data/v1/dimensions/video_cdn_trace");
  expect(values.statusCode).toBe(200);
  expect(values.json().data).toEqual([
    { value: "[fastly]", total_count: 1 },
    { value: "[fastly,akamai,fastly]", total_count: 1 },
  ]);
  const native = await get(
    "/v1/data/dimensions/video_cdn_trace/elements",
    {},
    { authorization: "Bearer " + secret },
  );
  expect(native.json()).toEqual(response.json());
});
it("applies membership, ordered equality, exclusions and scalar/metric restrictions without inventing unknowns", async () => {
  const filtered = async (filters: string[]) => {
    const r = await get(endpoint, { "filters[]": filters });
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  expect((await filtered(["+video_cdn_trace:fastly"])).data).toEqual([
    { value: "fastly", total_count: 2 },
    { value: "akamai", total_count: 1 },
  ]);
  expect(
    (await filtered(["video_cdn_trace:[fastly,akamai,fastly]"])).data,
  ).toEqual([
    { value: "akamai", total_count: 1 },
    { value: "fastly", total_count: 1 },
  ]);
  expect(
    (await filtered(["!video_cdn_trace:[fastly,akamai,fastly]"])).data,
  ).toEqual([{ value: "fastly", total_count: 1 }]);
  expect((await filtered(["-video_cdn_trace:fastly"])).data).toEqual([]);
  expect(
    (await filtered(["+video_cdn_trace:fastly", "+video_cdn_trace:akamai"]))
      .orilla.coverage.selected_views,
  ).toBe(3);
  expect(
    (await filtered(["+video_cdn_trace:fastly", "video_id:B"])).data,
  ).toEqual([{ value: "fastly", total_count: 1 }]);
  expect(
    (
      await get(endpoint, { "metric_filters[]": "video_startup_time>=1000" })
    ).json().data,
  ).toEqual([{ value: "fastly", total_count: 1 }]);
});
it("round-trips discovered trace selectors longer than scalar filters and rejects oversized trace discovery explicitly", async () => {
  const a = "a".repeat(128),
    b = "b".repeat(128),
    ids: string[] = [];
  try {
    for (const [size, video] of [
      [4, "long-selector"],
      [33, "oversized-selector"],
    ] as const) {
      const id = randomUUID();
      ids.push(id);
      expect(
        (
          await send(
            packet(
              id,
              Array.from({ length: size }, (_, i) => ({
                video_id: video,
                video_cdn: i % 2 ? a : b,
                ...(i === size - 1 ? { event: "viewend" } : {}),
              })),
            ),
          )
        ).statusCode,
      ).toBe(204);
    }
    await pool.query(
      "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1 AND sdk_view_id=ANY($2::text[])",
      [tenant, ids],
    );
    const values = await get("/data/v1/dimensions/video_cdn_trace", {
      "filters[]": "video_id:long-selector",
    });
    expect(values.statusCode).toBe(200);
    const selector = values.json().data[0].value;
    expect(selector.length).toBeGreaterThan(512);
    const included = await get(endpoint, {
      "filters[]": ["video_id:long-selector", "video_cdn_trace:" + selector],
    });
    expect(included.statusCode).toBe(200);
    expect(included.json().orilla.coverage.selected_views).toBe(1);
    const excluded = await get(endpoint, {
      "filters[]": ["video_id:long-selector", "!video_cdn_trace:" + selector],
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json().data).toEqual([]);
    const oversized = await get("/data/v1/dimensions/video_cdn_trace", {
      "filters[]": "video_id:oversized-selector",
    });
    expect(oversized.statusCode).toBe(413);
    expect(
      (await get(endpoint, { "filters[]": "video_id:oversized-selector" }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await get(endpoint, {
          "filters[]": "video_cdn_trace:[" + Array(33).fill(a).join(",") + "]",
        })
      ).statusCode,
    ).toBe(400);
  } finally {
    await pool.query(
      "DELETE FROM data_views WHERE tenant_id=$1 AND sdk_view_id=ANY($2::text[])",
      [tenant, ids],
    );
  }
});
it("bounds pagination and sorting, validates grammar and enforces scopes and tenant isolation", async () => {
  expect(
    (
      await get(endpoint, {
        limit: "1",
        page: "1",
        order_by: "field",
        order_direction: "desc",
      })
    ).json().data,
  ).toEqual([{ value: "fastly", total_count: 2 }]);
  expect((await get(endpoint, { limit: "1", page: "3" })).json()).toMatchObject(
    { data: [], total_row_count: 2 },
  );
  expect((await get(endpoint, {}, basic(otherToken))).json()).toMatchObject({
    data: [],
    total_row_count: 0,
  });
  expect((await app.inject(endpoint)).statusCode).toBe(401);
  expect((await get(endpoint, {}, basic(videoToken))).statusCode).toBe(403);
  const invalid: Array<Record<string, string>> = [
    { limit: "101" },
    { order_by: "negative_impact" },
    { "filters[]": "+video_cdn_trace:[fastly]" },
    { "filters[]": "video_cdn_trace:fastly" },
    { "filters[]": "+video_cdn_trace:fastly');DROP TABLE data_views;--" },
  ];
  for (const extra of invalid)
    expect((await get(endpoint, extra)).statusCode).toBe(400);
  expect((await get("/data/v1/dimensions/browser/elements")).statusCode).toBe(
    400,
  );
});
it("supports own SDK envelopes and bounded actual official SDK trace-element iteration", async () => {
  const origin = await app.listen({ host: "127.0.0.1", port: 0 }),
    owned = new Orilla({
      baseURL: origin,
      tokenId: token,
      tokenSecret: secret,
    });
  const page = await owned.data.dimensions.elements("video_cdn_trace", {
    timeframe: window as [number, number],
    limit: 1,
  });
  expect(page).toMatchObject({
    data: [{ value: "akamai", total_count: 2 }],
    total_row_count: 2,
  });
  let requests = 0;
  const official = new Mux({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
    fetch: async (...args) => {
      if (++requests > 4) throw new Error("Pagination request budget exceeded");
      return fetch(...args);
    },
  });
  const values = [];
  for await (const value of official.data.dimensions.listTraceElements(
    "video_cdn_trace",
    { timeframe: window.map(String), limit: 1 },
  ))
    values.push(value);
  expect(values).toEqual([
    { value: "akamai", total_count: 2 },
    { value: "fastly", total_count: 2 },
  ]);
  expect(requests).toBe(3);
});
it.each([1, 2])(
  "legacy v%i retries retain immutable selected data and mark incomplete trace history",
  async (version) => {
    const id = randomUUID(),
      old = packet(id, [
        { ...(version === 2 ? { video_source_fps: 24 } : {}) },
      ]);
    expect((await send(old)).statusCode).toBe(204);
    await pool.query(
      "UPDATE data_events SET selected_schema_version=$2 WHERE view_id=(SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$3)",
      [tenant, version, id],
    );
    const retry = structuredClone(old);
    Object.assign(retry.events[0], {
      video_cdn: "fastly",
      video_source_fps: 24,
    });
    expect((await send(retry)).statusCode).toBe(204);
    const previous = (
      await pool.query(
        "SELECT payload,selected_schema_version FROM data_events WHERE view_id=(SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2)",
        [tenant, id],
      )
    ).rows[0];
    expect(previous.selected_schema_version).toBe(version);
    expect(previous.payload).not.toHaveProperty("video_cdn");
    expect(
      (
        await send(
          packet(id, [
            {
              view_sequence_number: 2,
              viewer_time: base + 100,
              video_cdn: "akamai",
            },
          ]),
        )
      ).statusCode,
    ).toBe(204);
    const row = (
      await pool.query(
        "SELECT projection FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
        [tenant, id],
      )
    ).rows[0];
    expect(row.projection).toMatchObject({
      cdnTrace: ["akamai"],
      cdnTraceComplete: false,
    });
    expect(
      (
        await pool.query(
          "SELECT max(selected_schema_version) AS version FROM data_events WHERE view_id=(SELECT id FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2)",
          [tenant, id],
        )
      ).rows[0].version,
    ).toBe(3);
  },
);
it("rejects excessive view and trace-entry populations instead of truncating", async () => {
  const env = randomUUID(),
    id = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'CDN budget fixture')",
    [env],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [id, digest(secret), env, ["data:read"]],
  );
  try {
    const projection = {
      attempted: true,
      endedAt: base,
      cdnTrace: ["fastly"],
      cdnTraceComplete: true,
    };
    await pool.query(
      "INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at) SELECT gen_random_uuid(),$1,g::text,$2::jsonb,now(),now(),now(),now() FROM generate_series(1,100001) g",
      [env, JSON.stringify(projection)],
    );
    expect((await get(endpoint, {}, basic(id))).statusCode).toBe(413);
    await pool.query("DELETE FROM data_views WHERE tenant_id=$1", [env]);
    await pool.query(
      `WITH trace AS (SELECT jsonb_agg(CASE WHEN g%2=0 THEN 'fastly' ELSE 'akamai' END ORDER BY g) AS values FROM generate_series(1,10000) g)
   INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at)
   SELECT gen_random_uuid(),$1,g::text,jsonb_build_object('attempted',true,'endedAt',$2::bigint,'cdnTrace',trace.values,'cdnTraceComplete',true),now(),now(),now(),now() FROM trace,generate_series(1,101) g`,
      [env, base],
    );
    expect((await get(endpoint, {}, basic(id))).statusCode).toBe(413);
  } finally {
    await pool.query("DELETE FROM access_tokens WHERE id=$1", [id]);
    await pool.query("DELETE FROM tenants WHERE id=$1", [env]);
  }
});
it("returns a bounded timeout when its private fixture database is locked", async () => {
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("LOCK TABLE data_views IN ACCESS EXCLUSIVE MODE");
  try {
    expect((await get()).statusCode).toBe(503);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
}, 12000);
