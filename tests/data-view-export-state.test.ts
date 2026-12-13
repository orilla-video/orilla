import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { projectView } from "../packages/data/src/projection.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { maintainData } from "../apps/api/src/modules/analytics/maintenance.js";
import {
  exportDaysForChange,
  invalidateViewExportDays,
} from "../apps/api/src/modules/analytics/export-state.js";

const tenant = randomUUID(),
  foreign = randomUUID(),
  key = "export-state-" + randomUUID();
const midnight = Date.parse(
  new Date().toISOString().slice(0, 10) + "T00:00:00Z",
);
const dates = [
  new Date(midnight - 2 * 86400000).toISOString().slice(0, 10),
  new Date(midnight - 86400000).toISOString().slice(0, 10),
];
const dateTime = (date: string) => Date.parse(date + "T12:00:00Z");
const projection = (date: string) =>
  projectView([
    {
      event: {
        view_id: "fixture",
        view_sequence_number: 1,
        viewer_time: dateTime(date),
        event: "play",
      },
      occurredAt: dateTime(date),
      receivedAt: Date.now(),
    },
  ]);
const changes = dates.map((date) => ({ tenantId: tenant, date }));
const rows = async () =>
  (
    await pool.query(
      "SELECT e.*,e.export_date::text AS export_date FROM data_view_exports e WHERE e.tenant_id=$1 ORDER BY e.export_date",
      [tenant],
    )
  ).rows;
function packet(view: string, sequence: number, date: string, event = "play") {
  const now = Date.now();
  return {
    metadata: { transmission_timestamp: now },
    events: [
      {
        env_key: key,
        view_id: view,
        view_sequence_number: sequence,
        viewer_time: dateTime(date),
        event,
      },
    ],
  };
}
beforeAll(async () => {
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data view export state fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Export fixture')",
    [randomUUID(), tenant, key],
  );
});
beforeEach(async () => {
  await pool.query("DELETE FROM data_views WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM data_ingest_budgets WHERE tenant_id=$1", [
    tenant,
  ]);
  await pool.query(
    "DELETE FROM data_view_exports WHERE tenant_id=ANY($1::uuid[])",
    [[tenant, foreign]],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.end();
});

it("dirties both UTC end-date partitions on a real projection move and deduplicates an unchanged day", () => {
  expect(
    exportDaysForChange(projection(dates[0]), projection(dates[1])),
  ).toEqual(dates);
  expect(
    exportDaysForChange(projection(dates[0]), projection(dates[0])),
  ).toEqual([dates[0]]);
  const preload = { ...projection(dates[0]), attempted: false };
  expect(exportDaysForChange(preload, null)).toEqual([]);
});

it("creates one pending generation per unique environment/day and independently advances a later request", async () => {
  await transaction((db) =>
    invalidateViewExportDays(db, [...changes, ...changes]),
  );
  expect(
    (await rows()).map((row) => [
      row.export_date,
      row.requested_generation,
      row.completed_generation,
      row.status,
    ]),
  ).toEqual([
    [dates[0], "1", "0", "pending"],
    [dates[1], "1", "0", "pending"],
  ]);
  await transaction((db) =>
    invalidateViewExportDays(db, [
      changes[0],
      { tenantId: foreign, date: dates[0] },
    ]),
  );
  expect((await rows())[0].requested_generation).toBe("2");
  expect(
    (
      await pool.query(
        "SELECT requested_generation FROM data_view_exports WHERE tenant_id=$1",
        [foreign],
      )
    ).rows[0].requested_generation,
  ).toBe("1");
});

it("rolls back invalidation state with its caller transaction", async () => {
  await expect(
    transaction(async (db) => {
      await invalidateViewExportDays(db, changes);
      throw new Error("rollback fixture");
    }),
  ).rejects.toThrow("rollback fixture");
  expect(await rows()).toEqual([]);
});

it("rejects malformed calendar dates and excludes partitions older than the available export window", async () => {
  await expect(
    transaction((db) =>
      invalidateViewExportDays(db, [
        changes[0],
        { tenantId: tenant, date: "2026-02-30" },
      ]),
    ),
  ).rejects.toThrow();
  expect(await rows()).toEqual([]);
  await transaction((db) =>
    invalidateViewExportDays(db, [
      {
        tenantId: tenant,
        date: new Date(midnight - 8 * 86400000).toISOString().slice(0, 10),
      },
    ]),
  );
  expect(await rows()).toEqual([]);
});

it("preserves a current processing lease when accepted changes request the next generation", async () => {
  await transaction((db) => invalidateViewExportDays(db, [changes[0]]));
  const token = randomUUID();
  await pool.query(
    "UPDATE data_view_exports SET status='preparing',processing_token=$2,processing_started_at=now(),processing_generation=requested_generation WHERE tenant_id=$1",
    [tenant, token],
  );
  await transaction((db) => invalidateViewExportDays(db, [changes[0]]));
  expect((await rows())[0]).toMatchObject({
    requested_generation: "2",
    processing_generation: "1",
    processing_token: token,
    status: "preparing",
  });
});

it("locks opposite input day orders consistently when two live transactions wait on the same first day", async () => {
  await transaction((db) => invalidateViewExportDays(db, changes));
  const [hold, a, b] = await Promise.all([
    pool.connect(),
    pool.connect(),
    pool.connect(),
  ]);
  let incomingA: Promise<unknown> | undefined,
    incomingB: Promise<unknown> | undefined;
  try {
    await hold.query("BEGIN");
    await a.query("BEGIN");
    await b.query("BEGIN");
    await hold.query(
      "SELECT id FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2 FOR UPDATE",
      [tenant, dates[0]],
    );
    const ids = [
      (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      (await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
    ];
    incomingA = invalidateViewExportDays(a, changes).then(() =>
      a.query("COMMIT"),
    );
    await expect
      .poll(async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*) AS n FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'",
              [ids],
            )
          ).rows[0].n,
        ),
      )
      .toBe(1);
    incomingB = invalidateViewExportDays(b, [...changes].reverse()).then(() =>
      b.query("COMMIT"),
    );
    await expect
      .poll(async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*) AS n FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'",
              [ids],
            )
          ).rows[0].n,
        ),
      )
      .toBe(2);
    await hold.query("COMMIT");
    await Promise.all([incomingA, incomingB]);
    expect((await rows()).map((row) => row.requested_generation)).toEqual([
      "3",
      "3",
    ]);
  } finally {
    await hold.query("ROLLBACK");
    await Promise.allSettled([incomingA, incomingB]);
    await a.query("ROLLBACK");
    await b.query("ROLLBACK");
    hold.release();
    a.release();
    b.release();
  }
});

it("ingests view changes and both corrected day invalidations in the same durable transaction without charging duplicate retries", async () => {
  const view = randomUUID(),
    first = packet(view, 1, dates[0]);
  await ingestData(first);
  expect((await rows())[0]).toMatchObject({
    export_date: dates[0],
    requested_generation: "1",
  });
  await ingestData(first);
  expect((await rows())[0].requested_generation).toBe("1");
  await ingestData(packet(view, 2, dates[1], "viewend"));
  expect(
    (await rows()).map((row) => [row.export_date, row.requested_generation]),
  ).toEqual([
    [dates[0], "2"],
    [dates[1], "1"],
  ]);
});

it("removes pending export changes when ingestion exceeds the daily event budget and rolls back", async () => {
  const budget = config.dataDailyEventBudget;
  config.dataDailyEventBudget = 1;
  try {
    const input = packet(randomUUID(), 1, dates[0]);
    input.events.push({
      ...input.events[0],
      view_sequence_number: 2,
      event: "viewend",
    });
    await expect(ingestData(input)).rejects.toMatchObject({
      code: "daily_event_limit",
    });
    expect(await rows()).toEqual([]);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM data_views WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    config.dataDailyEventBudget = budget;
  }
});

it("invalidates a day when a previously active view becomes eligible through quiet finalization", async () => {
  await ingestData(packet(randomUUID(), 1, dates[0]));
  await pool.query(
    "UPDATE data_views SET created_at=now()-interval '1 day',last_received_at=now()-interval '61 seconds' WHERE tenant_id=$1",
    [tenant],
  );
  await maintainData({ limit: 100 });
  expect((await rows())[0].requested_generation).toBe("2");
  expect(
    (
      await pool.query(
        "SELECT finalized_at FROM data_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].finalized_at,
  ).not.toBeNull();
});
