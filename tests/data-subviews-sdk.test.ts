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
let tenant: string, baseURL: string, sdk: Orilla, mux: Mux;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app.addHook("onRequest", async (req) => {
    paths.push(req.url);
  });
  baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  tenant = randomUUID();
  const token = randomUUID(),
    secret = randomUUID(),
    key = "subviews-sdk-" + randomUUID(),
    view = randomUUID(),
    stamp = Date.now() - 1000;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data subviews SDK fixture')",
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
  const event = (
    n: number,
    counter: number,
    extra: Record<string, unknown> = {},
  ) => ({
    ake: key,
    xid: view,
    xsqno: n,
    uti: stamp + (n - 1) * 100,
    e: "heartbeat",
    xpntimscv: counter,
    ...extra,
  });
  await ingestData({
    metadata: { transmission_timestamp: stamp + 300 },
    events: [
      event(1, 0, {
        e: "viewstart",
        vid: "curso/á:%_",
        vsoht: 360,
        ppbmp: "standard",
      }),
      event(2, 100, { e: "renditionchange", vsoht: 720 }),
      event(3, 200, { e: "playbackmodechange", ppbmp: "fullscreen" }),
      event(4, 300, { e: "pause" }),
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
  paths.length = 0;
});
afterEach(async () => {
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("actual Mux client executes all six operations for each type against owned HTTP/PostgreSQL", async () => {
  for (const type of ["rendition", "playback_mode"] as const) {
    const group =
      type === "rendition"
        ? { group_by: ["video_source_height" as const] }
        : {};
    const resource = mux.data.subviewMetrics;
    expect(
      await resource.getOverallValues("playing_time", type, {
        filters: ["video_id:curso/á:%_"],
      }),
    ).toMatchObject({
      data: { metric_value: 300 },
      meta: { unit: "ms", subview_type: type },
    });
    const breakdown = await resource.listBreakdownValues("playing_time", type, {
      ...group,
      limit: 1,
    });
    expect(breakdown.data[0].metric_value).toBe(200);
    expect((breakdown as any).body.meta.subview_type).toBe(type);
    expect((breakdown as any).meta).toBeUndefined();
    expect(
      await resource.listComparisonValues("playing_time", type, {
        ...group,
        dimension: "video_id",
        values: ["curso/á:%_", "missing"],
      }),
    ).toMatchObject({
      total_row_count: 2,
      data: [
        { dimension_value: "curso/á:%_" },
        { dimension_value: "missing", values: [] },
      ],
    });
    const series = await resource.getBreakdownTimeseries("playing_time", type, {
      ...group,
      timeframe: ["1:hours"],
    });
    expect(series.meta.unit).toBe("ms");
    expect(series.meta.complete_through).toBeTruthy();
    expect((await resource.listDimensions(type)).data.subview).toContain(
      type === "rendition" ? "video_source_height" : "player_playback_mode",
    );
    const values = await resource.listDimensionValues(type, "video_id", {
      query: "á:%_",
      limit: 1,
    });
    expect(values.data).toEqual([
      expect.objectContaining({ value: "curso/á:%_", playing_time: 300 }),
    ]);
    expect((values as any).body.orilla.overall_ms).toBe(300);
  }
  expect(paths).toHaveLength(12);
});

it("actual Mux BasePages fetch through the empty terminal page for breakdown and values", async () => {
  const heights: number[] = [];
  for await (const r of mux.data.subviewMetrics.listBreakdownValues(
    "playing_time",
    "rendition",
    { group_by: ["video_source_height"], limit: 1 },
  ))
    heights.push(r.metric_value);
  expect(heights).toEqual([200, 100]);
  expect(
    paths.map((p) => new URL(p, "http://local").searchParams.get("page")),
  ).toEqual([null, "2", "3"]);
  paths.length = 0;
  const modes: string[] = [];
  for await (const r of mux.data.subviewMetrics.listDimensionValues(
    "playback_mode",
    "player_playback_mode",
    { limit: 1 },
  ))
    modes.push(r.value);
  expect(modes).toEqual(["standard", "fullscreen"]);
  expect(
    paths.map((p) => new URL(p, "http://local").searchParams.get("page")),
  ).toEqual([null, "2", "3"]);
});

it("own client exposes all six typed envelopes and preserves coverage and pagination metadata", async () => {
  const resource = sdk.data.subviewMetrics;
  expect(
    await resource.getOverallValues("playing_time", "rendition", {
      timeframe: ["1:hours"],
    }),
  ).toMatchObject({
    data: { metric_value: 300 },
    orilla: { algorithm: "orilla.subview-counters.v1", status: "ready" },
  });
  const page = await resource.listBreakdownValues("playing_time", "rendition", {
    group_by: ["video_source_height"],
    limit: 1,
  });
  expect(page.meta.group_by).toEqual(["video_source_height"]);
  expect(page.orilla.overall_ms).toBe(300);
  expect(page.total_row_count).toBe(2);
  expect(page.data[0].group_by_values).toEqual([720]);
  expect(
    await resource.listComparisonValues("playing_time", "playback_mode", {
      dimension: "video_id",
      values: ["curso/á:%_"],
    }),
  ).toMatchObject({
    data: [
      {
        dimension_value: "curso/á:%_",
        values: [{ metric_value: 200 }, { metric_value: 100 }],
      },
    ],
  });
  expect(
    await resource.getBreakdownTimeseries("playing_time", "playback_mode", {
      timeframe: ["1:hours"],
    }),
  ).toMatchObject({
    meta: { time_granularity: "hour" },
    orilla: {
      overall_ms: 300,
      breakdown: [
        { group_by_values: ["standard"], metric_value: 200 },
        { group_by_values: ["fullscreen"], metric_value: 100 },
      ],
    },
  });
  expect(await resource.listDimensions("playback_mode")).toMatchObject({
    data: { subview: ["player_playback_mode"] },
    total_row_count: null,
  });
  expect(
    await resource.listDimensionValues("rendition", "video_source_height", {
      limit: 1,
      order_by: "value",
      order_direction: "asc",
    }),
  ).toMatchObject({
    data: [{ value: "360", playing_time: 100 }],
    meta: { dimension_name: "video_source_height" },
    orilla: { overall_ms: 300 },
  });
});

it("own pages support direct and awaited async iteration, next-page envelopes, and empty termination", async () => {
  const resource = sdk.data.subviewMetrics,
    rows: number[] = [];
  for await (const r of resource.listBreakdownValues(
    "playing_time",
    "rendition",
    { group_by: ["video_source_height"], limit: 1 },
  ))
    rows.push(r.metric_value);
  expect(rows).toEqual([200, 100]);
  expect(
    paths.map((p) => new URL(p, "http://local").searchParams.get("page")),
  ).toEqual([null, "2", "3"]);
  paths.length = 0;
  const page = await resource.listDimensionValues(
    "playback_mode",
    "player_playback_mode",
    { limit: 1 },
  );
  expect(page.hasNextPage()).toBe(true);
  const second = await page.getNextPage();
  expect(second.data[0].value).toBe("fullscreen");
  expect(second.orilla.overall_ms).toBe(300);
  const terminal = await second.getNextPage();
  expect(terminal.data).toEqual([]);
  expect(terminal.meta.dimension_name).toBe("player_playback_mode");
  expect(terminal.total_row_count).toBe(2);
  expect(terminal.hasNextPage()).toBe(false);
  await expect(terminal.getNextPage()).rejects.toThrow(RangeError);
  const all: string[] = [];
  for await (const row of page) all.push(row.value);
  expect(all).toEqual(["standard", "fullscreen"]);
});

it("rejects unsupported identifiers, malformed filters and options before any transport", async () => {
  const resource = sdk.data.subviewMetrics;
  expect(resource).toBeDefined();
  const invalids = [
    () => resource.getOverallValues("views" as any, "rendition"),
    () => resource.getOverallValues("playing_time", "bad" as any),
    () =>
      resource.getOverallValues("playing_time", "rendition", {
        limit: 1,
      } as any),
    () =>
      resource.getOverallValues("playing_time", "rendition", {
        timeframe: ["31:days"],
      }),
    () =>
      resource.getOverallValues("playing_time", "rendition", {
        filters: ["country:US"],
      }),
    () =>
      resource.getOverallValues("playing_time", "rendition", {
        filters: ["video_id:" + "a".repeat(513)],
      }),
    () =>
      resource.listBreakdownValues("playing_time", "playback_mode", {
        group_by: ["video_source_height"],
      } as any),
    () =>
      resource.listBreakdownValues("playing_time", "rendition", {
        group_by: [],
      }),
    () =>
      resource.listBreakdownValues("playing_time", "rendition", { limit: 101 }),
    () =>
      resource.listComparisonValues("playing_time", "rendition", {
        dimension: "video_id",
        values: [],
      }),
    () =>
      resource.listComparisonValues("playing_time", "rendition", {
        dimension: "video_id",
        values: ["a", "a"],
      }),
    () =>
      resource.listDimensionValues("rendition", "player_playback_mode" as any),
    () => resource.listDimensionValues("rendition", "video_id", { limit: 251 }),
    () =>
      resource.getBreakdownTimeseries("playing_time", "rendition", {
        time_granularity: "minute",
      } as any),
  ];
  for (const invoke of invalids) expect(invoke).toThrow(TypeError);
  expect(paths).toHaveLength(0);
});

it("forwards per-request cancellation without sending a request", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    sdk.data.subviewMetrics.getOverallValues(
      "playing_time",
      "rendition",
      undefined,
      { signal: controller.signal },
    ),
  ).rejects.toThrow();
  expect(paths).toHaveLength(0);
});
