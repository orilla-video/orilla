import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { maintainData } from "../apps/api/src/modules/analytics/maintenance.js";

const tenant = randomUUID(),
  keyId = randomUUID(),
  key = "lifecycle-" + randomBytes(24).toString("hex");
const body = (
  view: string,
  sequence = 1,
  more: Record<string, unknown> = {},
) => {
  const now = Date.now();
  return {
    metadata: { transmission_timestamp: now },
    events: [
      {
        env_key: key,
        view_id: view,
        view_sequence_number: sequence,
        viewer_time: now,
        event: "play",
        ...more,
      },
    ],
  };
};
const get = async (id: string) =>
  (
    await pool.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2",
      [tenant, id],
    )
  ).rows[0];
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data lifecycle fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Fixture')",
    [keyId, tenant, key],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
});

it("quiet-finalizes a real view after sixty seconds and keeps it historically visible during correction", async () => {
  const id = randomUUID();
  await ingestData(body(id));
  const before = await get(id);
  await maintainData({ now: before.last_received_at.getTime() + 59_999 });
  expect((await get(id)).finalized_at).toBeNull();
  await maintainData({ now: before.last_received_at.getTime() + 60_000 });
  const finalized = await get(id);
  expect(finalized.finalized_at.getTime()).toBe(
    before.last_received_at.getTime() + 60_000,
  );
  expect(finalized.correction_deadline_at.getTime()).toBe(
    finalized.finalized_at.getTime() + 3_600_000,
  );
  await ingestData(
    body(id, 2, { event: "playing", view_playing_time_ms_cumulative: 500 }),
  );
  const corrected = await get(id);
  expect(corrected.finalized_at.getTime()).toBe(
    finalized.finalized_at.getTime(),
  );
  expect(corrected.projection.playingTimeMs).toBe(500);
});

it("closes late correction without extending deadlines and permits an identical replay", async () => {
  const id = randomUUID(),
    first = body(id);
  await ingestData(first);
  await pool.query(
    "UPDATE data_views SET finalized_at=now()-interval '2 hours',correction_deadline_at=now()-interval '1 hour' WHERE tenant_id=$1 AND sdk_view_id=$2",
    [tenant, id],
  );
  await expect(ingestData(body(id, 2))).rejects.toMatchObject({
    statusCode: 409,
    code: "view_closed",
  });
  await expect(ingestData(first)).resolves.toBeUndefined();
  expect((await get(id)).event_count).toBe(1);
});

it("enforces the correction deadline even when periodic maintenance has not finalized a quiet view", async () => {
  const id = randomUUID();
  await ingestData(body(id));
  await pool.query(
    "UPDATE data_views SET last_received_at=now()-interval '2 hours' WHERE tenant_id=$1 AND sdk_view_id=$2",
    [tenant, id],
  );
  await expect(ingestData(body(id, 2))).rejects.toMatchObject({
    statusCode: 409,
  });
  expect((await get(id)).event_count).toBe(1);
});

it("rolls the whole batch back when one member conflicts, including another new view and budget", async () => {
  const id = randomUUID(),
    fresh = randomUUID(),
    first = body(id);
  await ingestData(first);
  const priorBudget = (
    await pool.query(
      "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
      [tenant],
    )
  ).rows[0].events;
  const mixed = body(fresh);
  mixed.events.push({ ...first.events[0], event: "pause" });
  await expect(ingestData(mixed)).rejects.toMatchObject({ statusCode: 409 });
  expect(await get(fresh)).toBeUndefined();
  expect((await get(id)).event_count).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].events,
  ).toBe(priorBudget);
});

it("charges only new accepted events against an atomic daily budget under concurrency", async () => {
  const current = (
    await pool.query(
      "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
      [tenant],
    )
  ).rows[0].events;
  const priorLimit = config.dataDailyEventBudget;
  try {
    config.dataDailyEventBudget = current + 2;
    const ids = Array.from({ length: 5 }, () => randomUUID());
    const results = await Promise.allSettled(
      ids.map((id) => ingestData(body(id))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(
      results
        .filter((r) => r.status === "rejected")
        .map((r) => r.status === "rejected" && r.reason.code),
    ).toEqual(["daily_event_limit", "daily_event_limit", "daily_event_limit"]);
    expect(
      (
        await pool.query(
          "SELECT events FROM data_ingest_budgets WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0].events,
    ).toBe(current + 2);
    const stored = await Promise.all(ids.map(get));
    expect(stored.filter(Boolean)).toHaveLength(2);
  } finally {
    config.dataDailyEventBudget = priorLimit;
  }
});

it("a revocation holding the key lock fences a collector already waiting to append", async () => {
  const db = await pool.connect(),
    id = randomUUID();
  try {
    await db.query("BEGIN");
    await db.query(
      "SELECT id FROM data_collection_keys WHERE id=$1 FOR UPDATE",
      [keyId],
    );
    const backend = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    let settled = false;
    const pending = ingestData(body(id))
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error }),
      )
      .finally(() => {
        settled = true;
      });
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
              [backend],
            )
          ).rows[0].n,
      )
      .toBeGreaterThan(0);
    expect(settled).toBe(false);
    await db.query(
      "UPDATE data_collection_keys SET revoked_at=now() WHERE id=$1",
      [keyId],
    );
    await db.query("COMMIT");
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: { statusCode: 401 } });
    expect(await get(id)).toBeUndefined();
  } finally {
    await db.query("ROLLBACK");
    db.release();
    await pool.query(
      "UPDATE data_collection_keys SET revoked_at=NULL WHERE id=$1",
      [keyId],
    );
  }
});

it("purges expired view/event detail and old budgets in bounded batches while preserving recent views", async () => {
  const ids = Array.from({ length: 3 }, () => randomUUID());
  for (const id of ids) await ingestData(body(id));
  const recent = randomUUID();
  await ingestData(body(recent));
  await pool.query(
    "UPDATE data_views SET created_at=now()-interval '31 days' WHERE tenant_id=$1 AND sdk_view_id=ANY($2::text[])",
    [tenant, ids],
  );
  await pool.query(
    "INSERT INTO data_ingest_budgets(tenant_id,day,events) VALUES($1,current_date-31,10)",
    [tenant],
  );
  const result = await maintainData({ limit: 2 });
  expect(result.purgedViews).toBe(2);
  expect((await Promise.all(ids.map(get))).filter(Boolean)).toHaveLength(1);
  expect(await get(recent)).toBeDefined();
  await maintainData({ limit: 2 });
  expect((await Promise.all(ids.map(get))).filter(Boolean)).toHaveLength(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_events e LEFT JOIN data_views v ON v.id=e.view_id WHERE v.id IS NULL",
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_ingest_budgets WHERE tenant_id=$1 AND day<current_date-30",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("rejects invalid event age without persisting a new view", async () => {
  const id = randomUUID(),
    old = body(id);
  old.events[0].viewer_time -= 31 * 86_400_000;
  await expect(ingestData(old)).rejects.toMatchObject({ statusCode: 400 });
  expect(await get(id)).toBeUndefined();
  const impossibleStart = body(id, 1, { view_start: Number.MAX_SAFE_INTEGER });
  await expect(ingestData(impossibleStart)).rejects.toMatchObject({
    statusCode: 400,
  });
  expect(await get(id)).toBeUndefined();
});

it("persists derived monitoring alongside immutable events and repairs missing states after upgrade", async () => {
  const id = randomUUID();
  await ingestData(
    body(id, 1, { event: "playing", view_playing_time_ms_cumulative: 100 }),
  );
  const row = await get(id);
  const original = (
    await pool.query(
      "SELECT payload,payload_hash,monitor FROM data_events WHERE view_id=$1",
      [row.id],
    )
  ).rows[0];
  expect(original.monitor).toMatchObject({
    state: "playing",
    attempted: true,
    firstFrame: true,
  });
  await pool.query("UPDATE data_events SET monitor=NULL WHERE view_id=$1", [
    row.id,
  ]);
  await maintainData();
  const repaired = (
    await pool.query(
      "SELECT payload,payload_hash,monitor FROM data_events WHERE view_id=$1",
      [row.id],
    )
  ).rows[0];
  expect(repaired.monitor).toEqual(original.monitor);
  expect(repaired.payload).toEqual(original.payload);
  expect(repaired.payload_hash).toBe(original.payload_hash);
  await pool.query(
    "UPDATE data_events SET monitor=monitor-'version'-'startupFailure'-'playbackFailure' WHERE view_id=$1",
    [row.id],
  );
  await pool.query(
    "UPDATE data_views SET created_at=now()-interval '1 day',first_event_at=now()-interval '1 hour',last_event_at=now()+interval '1 hour' WHERE id=$1",
    [row.id],
  );
  await maintainData();
  const upgraded = (
    await pool.query(
      "SELECT payload,payload_hash,monitor FROM data_events WHERE view_id=$1",
      [row.id],
    )
  ).rows[0];
  expect(upgraded).toEqual(original);
  const bounds = (
    await pool.query(
      "SELECT v.first_event_at,v.last_event_at,MIN(e.occurred_at) AS minimum,MAX(e.occurred_at) AS maximum FROM data_views v JOIN data_events e ON e.view_id=v.id WHERE v.id=$1 GROUP BY v.id",
      [row.id],
    )
  ).rows[0];
  expect(bounds.first_event_at).toEqual(bounds.minimum);
  expect(bounds.last_event_at).toEqual(bounds.maximum);
});

it("revocation waits for a collector already holding the shared key lock, then rejects later writes", async () => {
  const id = randomUUID();
  await ingestData(body(id));
  const row = await get(id),
    db = await pool.connect();
  let incoming: Promise<unknown> | undefined,
    revoking: Promise<unknown> | undefined;
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM data_views WHERE id=$1 FOR UPDATE", [
      row.id,
    ]);
    const backend = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    incoming = ingestData(body(id, 2));
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
              [backend],
            )
          ).rows[0].n,
      )
      .toBeGreaterThan(0);
    let revoked = false;
    revoking = pool
      .query("UPDATE data_collection_keys SET revoked_at=now() WHERE id=$1", [
        keyId,
      ])
      .then(() => {
        revoked = true;
      });
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE query=$1 AND wait_event_type='Lock'",
              ["UPDATE data_collection_keys SET revoked_at=now() WHERE id=$1"],
            )
          ).rows[0].n,
      )
      .toBeGreaterThan(0);
    expect(revoked).toBe(false);
    await db.query("COMMIT");
    await incoming;
    await revoking;
    expect((await get(id)).event_count).toBe(2);
    await expect(ingestData(body(id, 3))).rejects.toMatchObject({
      statusCode: 401,
    });
  } finally {
    await db.query("ROLLBACK");
    db.release();
    await Promise.allSettled([incoming, revoking]);
    await pool.query(
      "UPDATE data_collection_keys SET revoked_at=NULL WHERE id=$1",
      [keyId],
    );
  }
});
