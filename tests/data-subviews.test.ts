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
import { randomUUID, createHash } from "node:crypto";
import { pool } from "../packages/core/infrastructure/db.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { maintainData } from "../apps/api/src/modules/analytics/maintenance.js";
import { eventIdentity } from "../packages/data/src/projection.js";
let tenant: string, key: string, view: string, stamp: number;
const data = (
  n: number,
  counter: number,
  fields: Record<string, unknown> = {},
) => ({
  ake: key,
  xid: view,
  xsqno: n,
  uti: stamp + (n - 1) * 100,
  e: "heartbeat",
  xpntimscv: counter,
  ...fields,
});
const send = (events: unknown[]) =>
  ingestData({ metadata: { transmission_timestamp: stamp + 500 }, events });
const first = () =>
  data(1, 0, {
    e: "viewstart",
    vid: "subview-fixture",
    vsowd: 640,
    vsoht: 360,
    vsobi: 500000,
    vsofp: 24,
    vsocc: "avc1.low",
    vsorfnm: "360p",
    ppbmp: "standard",
  });
const row = async () =>
  (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, view],
    )
  ).rows[0];
const intervals = async () =>
  (
    await pool.query(
      "SELECT * FROM data_subviews WHERE tenant_id=$1 ORDER BY to_sequence,subview_type",
      [tenant],
    )
  ).rows;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  view = randomUUID();
  key = "subviews-fixture-" + randomUUID();
  stamp = Date.now() - 500;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data subviews API fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [randomUUID(), tenant, key],
  );
});
afterEach(async () => {
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
});
afterAll(async () => {
  await pool.end();
});

it("persists versioned summaries and typed intervals atomically without copying intervals into the summary", async () => {
  await send([
    first(),
    data(2, 100, {
      e: "renditionchange",
      vsowd: 1280,
      vsoht: 720,
      vsobi: 1500000,
      vsofp: 29.97,
      vsocc: "avc1.high",
      vsorfnm: "720p",
    }),
    data(3, 200, { e: "pause" }),
  ]);
  const summary = (await row()).subviews;
  expect(summary).toMatchObject({
    version: 1,
    status: "ready",
    playingTimeMs: 200,
    placedPlayingTimeMs: 200,
    unplacedPlayingTimeMs: 0,
    segmentCount: 4,
  });
  expect(summary).not.toHaveProperty("segments");
  const rows = await intervals();
  expect(rows).toHaveLength(4);
  expect(
    rows
      .filter((r) => r.subview_type === "rendition")
      .map((r) => [r.playing_ms, r.attrs.video_source_height]),
  ).toEqual([
    [100, 360],
    [100, 720],
  ]);
  expect(rows.every((r) => r.end_ms > r.start_ms)).toBe(true);
  expect(
    (
      await pool.query(
        "SELECT DISTINCT selected_schema_version FROM data_events WHERE tenant_id=$1",
        [tenant],
      )
    ).rows,
  ).toEqual([{ selected_schema_version: 3 }]);
});

it("does not rewrite unchanged intervals on an exact duplicate and replaces keys after a late correction", async () => {
  await send([first(), data(3, 200, { e: "pause" })]);
  const initial = await intervals(),
    id = (await row()).id;
  expect(initial).toHaveLength(2);
  expect(initial.every((r) => r.attribution === "sequence_gap")).toBe(true);
  const versions = await pool.query(
    "SELECT xmin::text AS version FROM data_subviews WHERE view_id=$1 ORDER BY to_sequence,subview_type",
    [id],
  );
  await send([first(), data(3, 200, { e: "pause" })]);
  expect(
    await pool.query(
      "SELECT xmin::text AS version FROM data_subviews WHERE view_id=$1 ORDER BY to_sequence,subview_type",
      [id],
    ),
  ).toMatchObject({ rows: versions.rows });
  await send([data(2, 100, { e: "renditionchange", vsoht: 720, vsowd: 1280 })]);
  const corrected = await intervals();
  expect(corrected).toHaveLength(4);
  expect(
    corrected
      .filter((r) => r.subview_type === "rendition")
      .map((r) => r.attrs.video_source_height),
  ).toEqual([360, 720]);
  expect((await row()).subviews).toMatchObject({
    segmentCount: 4,
    sequenceGaps: 0,
  });
  await send([data(4, 250, { vid: "another-content" })]);
  expect((await row()).subviews).toMatchObject({
    status: "ambiguous",
    segmentCount: 0,
    playingTimeMs: null,
  });
  expect(await intervals()).toHaveLength(0);
});

it("acknowledges a retry that only adds newly selected legacy fields while keeping old immutable data and budget", async () => {
  await send([first()]);
  const id = (await row()).id;
  const original = (
    await pool.query("SELECT payload FROM data_events WHERE view_id=$1", [id])
  ).rows[0].payload;
  for (const field of [
    "video_source_fps",
    "video_source_codec",
    "video_source_rendition_name",
    "player_playback_mode",
  ])
    delete original[field];
  const hash = createHash("sha256")
    .update(eventIdentity(original))
    .digest("hex");
  await pool.query(
    "UPDATE data_events SET payload=$2,payload_hash=$3,selected_schema_version=1 WHERE view_id=$1",
    [id, JSON.stringify(original), hash],
  );
  await pool.query(
    "UPDATE data_views SET subviews='{}',projection=jsonb_set(projection,'{attributes}',(projection->'attributes')-ARRAY['video_source_codec','video_source_rendition_name','player_playback_mode']) WHERE id=$1",
    [id],
  );
  await pool.query("DELETE FROM data_subviews WHERE view_id=$1", [id]);
  const before = await pool.query(
    "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
    [tenant],
  );
  await send([first()]);
  expect((await row()).subviews).toEqual({});
  expect(
    (
      await pool.query(
        "SELECT payload,payload_hash,selected_schema_version FROM data_events WHERE view_id=$1",
        [id],
      )
    ).rows[0],
  ).toEqual({
    payload: original,
    payload_hash: hash,
    selected_schema_version: 1,
  });
  expect(
    (
      await pool.query(
        "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows,
  ).toEqual(before.rows);
  await expect(
    send([
      data(1, 1, {
        e: "viewstart",
        vid: "subview-fixture",
        vsowd: 640,
        vsoht: 360,
        vsobi: 500000,
      }),
    ]),
  ).rejects.toMatchObject({ statusCode: 409, code: "sequence_conflict" });
  await send([data(2, 100)]);
  expect(
    (
      await pool.query(
        "SELECT payload FROM data_events WHERE view_id=$1 AND sequence=1",
        [id],
      )
    ).rows[0].payload,
  ).toEqual(original);
  const stored = await intervals();
  expect(
    stored.find((r) => r.subview_type === "rendition").attrs,
  ).toMatchObject({
    video_source_fps: null,
    video_source_codec: null,
    video_source_rendition_name: null,
  });
  expect(stored.find((r) => r.subview_type === "playback_mode").attrs).toEqual({
    player_playback_mode: null,
  });
});

it("keeps new-schema boundaries immutable even if only a new metadata field changes", async () => {
  await send([first()]);
  await expect(
    send([{ ...first(), ppbmp: "fullscreen" }]),
  ).rejects.toMatchObject({ statusCode: 409, code: "sequence_conflict" });
  expect((await row()).event_count).toBe(1);
});

it("repairs finalized missing summaries from retained events and respects cascade", async () => {
  await send([first(), data(2, 100, { e: "pause" })]);
  const id = (await row()).id;
  await pool.query(
    "UPDATE data_views SET subviews='{}',created_at=now()-interval '1 day',finalized_at=now() WHERE id=$1",
    [id],
  );
  await pool.query("DELETE FROM data_subviews WHERE view_id=$1", [id]);
  await maintainData({ limit: 1 });
  expect((await row()).subviews).toMatchObject({
    version: 1,
    status: "ready",
    segmentCount: 2,
  });
  expect(await intervals()).toHaveLength(2);
  await pool.query("DELETE FROM data_views WHERE id=$1", [id]);
  expect(await intervals()).toHaveLength(0);
});

it("rolls back new events and both interval/summary mutations if interval publication fails", async () => {
  await send([first(), data(2, 100)]);
  const id = (await row()).id,
    before = await row(),
    beforeRows = await intervals();
  const client = await pool.connect(),
    connect = pool.connect.bind(pool),
    query = client.query.bind(client);
  let claimed = false;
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
    if (/INSERT INTO data_subviews/.test(text)) {
      await query("SELECT 1/0");
    }
    return query(text, values);
  }) as any);
  try {
    await expect(send([data(3, 200)])).rejects.toMatchObject({ code: "22012" });
  } finally {
    querySpy.mockRestore();
    connectSpy.mockRestore();
  }
  expect((await row()).event_count).toBe(2);
  expect((await row()).subviews).toEqual(before.subviews);
  expect(await intervals()).toEqual(beforeRows);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_events WHERE view_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(2);
});
