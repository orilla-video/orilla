import { beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import {
  thresholdConfig,
  initialThresholdState,
  type ThresholdState,
} from "../packages/data/src/alert-threshold.js";
import { evaluateDataAlertRules } from "../apps/api/src/modules/analytics/alert-evaluator.js";
import { recordAlertTransition } from "../apps/api/src/modules/analytics/alert-transitions.js";

let tenant: string, foreign: string, key: string;
const watermark = Math.floor((Date.now() - 20_000) / 5000) * 5000;
const base = watermark - 360_000;
const at = (offset: number) => base + offset;
const clock = (offset: number) => at(offset) + 20_000;
beforeEach(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  tenant = randomUUID();
  foreign = randomUUID();
  key = randomUUID();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data alerts evaluator fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Alert test')",
    [randomUUID(), tenant, key],
  );
});
afterEach(async () => {
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
});
afterAll(() => pool.end());
async function rule(
  options: {
    tenant?: string;
    threshold?: number;
    destinations?: string[];
    state?: ThresholdState;
  } = {},
) {
  const id = randomUUID(),
    configuration = {
      ...thresholdConfig({
        metric: "current-concurrent-viewers",
        threshold: options.threshold ?? 0,
      }),
      name: "Audience rule",
      filters: [],
      webhook_endpoint_ids: options.destinations ?? [],
    };
  await pool.query(
    `INSERT INTO data_alert_rules(id,tenant_id,configuration,state,created_at,updated_at,next_eval_at)
 VALUES($1,$2,$3,$4,to_timestamp($5/1000.0),to_timestamp($5/1000.0),to_timestamp($5/1000.0))`,
    [
      id,
      options.tenant ?? tenant,
      JSON.stringify(configuration),
      JSON.stringify(options.state ?? initialThresholdState()),
      base,
    ],
  );
  return { id, configuration };
}
async function playing(until = 170_000, from = 0) {
  const id = randomUUID();
  const events = [];
  // Stay inside each sample bucket: ingestion's real received/transmitted skew can be a few ms.
  for (let offset = from; offset <= until; offset += 5000)
    events.push({
      env_key: key,
      view_id: id,
      view_sequence_number: events.length + 1,
      video_id: "alert-video",
      video_title: "Alert test video",
      event: offset === from ? "playing" : "heartbeat",
      viewer_time: at(offset) - 1000,
      view_start: base + from - 2000,
      view_time_to_first_frame: 1000,
      view_watch_time: offset - from + 1000,
      view_playing_time_ms_cumulative: offset - from,
    });
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events,
  });
  return id;
}
async function row(id: string) {
  return (await pool.query("SELECT * FROM data_alert_rules WHERE id=$1", [id]))
    .rows[0];
}
async function incidents(env = tenant) {
  return (
    await pool.query(
      "SELECT * FROM data_incidents WHERE tenant_id=$1 ORDER BY started_at,id",
      [env],
    )
  ).rows;
}
async function evaluate(offset: number) {
  return evaluateDataAlertRules(clock(offset));
}

it("real ingested samples persist a pending interval then one open incident and opening snapshot", async () => {
  await playing();
  const r = await rule();
  expect(await evaluate(60_000)).toEqual({ evaluated: 1, failed: 0 });
  expect(await incidents()).toEqual([]);
  await evaluate(115_000);
  expect(await incidents()).toEqual([]);
  await evaluate(120_000);
  const [incident] = await incidents();
  expect(incident).toMatchObject({
    rule_id: r.id,
    status: "open",
    kind: "threshold",
    rule_version: 1,
    current_value: 1,
    peak_value: 1,
  });
  expect(incident.started_at.getTime()).toBe(at(60_000));
  expect(incident.detected_at.getTime()).toBe(clock(120_000));
  expect(incident.configuration).toEqual(r.configuration);
  expect((await row(r.id)).last_evaluation).toMatchObject({
    state: "violating",
    sample: { value: 1, averageConcurrentViewers: 1 },
  });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_incident_transitions WHERE incident_id=$1",
        [incident.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("counts unique observed views across the full pending interval and repeated active samples", async () => {
  await playing(300_000);
  await playing(300_000, 100_000);
  const r = await rule();
  await evaluate(60_000);
  await evaluate(115_000);
  await evaluate(120_000);
  expect((await incidents())[0].observed_views).toBe("2");
  await playing(300_000, 130_000);
  await evaluate(135_000);
  await evaluate(140_000);
  const [incident] = await incidents();
  expect(incident.observed_views).toBe("3");
  expect(incident.sample.populationSize).toBe(3);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_alert_pending_views WHERE rule_id=$1",
        [r.id],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_incident_views WHERE incident_id=$1",
        [incident.id],
      )
    ).rows[0].n,
  ).toBe(3);
});

it("a broken pending interval discards old cohort members before a later violation opens", async () => {
  await playing(60_000);
  const newer = await playing(300_000, 180_000);
  await rule();
  for (const point of [
    60_000, 115_000, 120_000, 175_000, 180_000, 235_000, 240_000,
  ])
    await evaluate(point);
  const [incident] = await incidents();
  expect(incident.observed_views).toBe("1");
  const members = await pool.query(
    "SELECT v.sdk_view_id FROM data_incident_views m JOIN data_views v ON v.id=m.view_id WHERE m.incident_id=$1",
    [incident.id],
  );
  expect(members.rows).toEqual([{ sdk_view_id: newer }]);
});

it("duplicate ticks and concurrent evaluators do not duplicate incident transitions or selected deliveries", async () => {
  await playing();
  const endpoint = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://alerts.example.invalid/selected','synthetic-only')",
    [endpoint, tenant],
  );
  const r = await rule({ destinations: [endpoint] });
  await evaluate(60_000);
  await evaluate(115_000);
  const results = await Promise.all([
    evaluate(120_000),
    evaluate(120_000),
    evaluate(120_000),
  ]);
  expect(results.reduce((n, r) => n + r.evaluated, 0)).toBe(1);
  expect(await incidents()).toHaveLength(1);
  await evaluate(125_000);
  await evaluate(125_000);
  const transitions = await pool.query(
    "SELECT t.event_id,e.payload FROM data_incident_transitions t JOIN webhook_events e ON e.id=t.event_id WHERE t.tenant_id=$1",
    [tenant],
  );
  expect(transitions.rows).toHaveLength(1);
  expect(transitions.rows[0].payload.id).toBe(transitions.rows[0].event_id);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM webhook_deliveries WHERE event_id=$1",
        [transitions.rows[0].event_id],
      )
    ).rows[0].n,
  ).toBe(1);
  expect((await row(r.id)).state.open).not.toBeNull();
});

it("recovers with a real healthy audience and persists a single closed transition with distinct crossing and confirmation times", async () => {
  await playing(300_000);
  await playing(120_000);
  await rule({ threshold: 1 });
  await evaluate(60_000);
  await evaluate(115_000);
  await evaluate(120_000);
  expect((await incidents())[0].status).toBe("open");
  await evaluate(175_000);
  expect((await incidents())[0].status).toBe("open");
  await evaluate(210_000);
  const [incident] = await incidents();
  expect(incident.status).toBe("closed");
  expect(incident.resolution_reason).toBe("recovered");
  expect(incident.resolved_at.getTime()).toBe(at(150_000));
  expect(incident.closed_at.getTime()).toBe(clock(210_000));
  expect(incident.value_on_close).toBe(1);
  expect(incident.value_on_open).toBe(2);
  expect(
    (
      await pool.query(
        "SELECT kind FROM data_incident_transitions WHERE incident_id=$1 ORDER BY occurred_at,id",
        [incident.id],
      )
    ).rows,
  ).toEqual([{ kind: "opened" }, { kind: "closed" }]);
});

it("environment isolation excludes foreign views and unselected, disabled or foreign webhook destinations", async () => {
  await playing();
  const destinations = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (let i = 0; i < destinations.length; i++)
    await pool.query(
      "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret,enabled) VALUES($1,$2,$3,$4,$5)",
      [
        destinations[i],
        i === 2 ? foreign : tenant,
        "https://alerts.example.invalid/" + i,
        "synthetic-only",
        i !== 1,
      ],
    );
  await rule({ destinations: destinations.slice(0, 3) });
  await rule({ tenant: foreign });
  await evaluate(60_000);
  await evaluate(115_000);
  await evaluate(120_000);
  expect(await incidents()).toHaveLength(1);
  expect(await incidents(foreign)).toEqual([]);
  const delivered = await pool.query(
    "SELECT d.endpoint_id FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE e.tenant_id=$1",
    [tenant],
  );
  expect(delivered.rows).toEqual([{ endpoint_id: destinations[0] }]);
});

it("an evaluator outage does not backfill false continuity and does not resolve a low-audience active incident", async () => {
  await playing(120_000);
  const r = await rule();
  await evaluate(60_000);
  await evaluate(115_000);
  await evaluate(120_000);
  expect(await incidents()).toHaveLength(1);
  await evaluate(180_000);
  expect(
    (await row(r.id)).last_evaluation.sample.averageConcurrentViewers,
  ).toBeGreaterThan(0);
  expect((await row(r.id)).state.recoverySince).not.toBeNull();
  await evaluate(240_000);
  expect((await incidents())[0].status).toBe("open");
  expect((await row(r.id)).state.recoverySince).toBeNull();
  const second = await rule();
  await evaluate(60_000);
  await evaluate(125_000);
  expect((await row(second.id)).state.violationSince).toBe(at(125_000));
  expect((await incidents()).filter((i) => i.rule_id === second.id)).toEqual(
    [],
  );
});

it("does not evaluate samples before the creation or edit of a rule version", async () => {
  await playing();
  const r = await rule();
  await pool.query("UPDATE data_alert_rules SET updated_at=$2 WHERE id=$1", [
    r.id,
    new Date(at(70_000)),
  ]);
  await evaluate(60_000);
  expect((await row(r.id)).state.lastSampleAt).toBeNull();
  expect((await row(r.id)).last_evaluation).toBeNull();
  await evaluate(70_000);
  expect((await row(r.id)).state.violationSince).toBe(at(70_000));
});

it("transaction rollback removes the incident and transition event together", async () => {
  const r = await rule();
  const transition = {
    type: "opened" as const,
    startedAt: at(60_000),
    detectedAt: at(120_000),
    resolvedAt: null,
    value: 1,
    peakValue: 1,
  };
  await expect(
    transaction(async (db) => {
      await db.query("SELECT id FROM data_alert_rules WHERE id=$1 FOR UPDATE", [
        r.id,
      ]);
      await recordAlertTransition(db, {
        tenantId: tenant,
        ruleId: r.id,
        ruleVersion: 1,
        configuration: r.configuration,
        transition,
        processedAt: clock(120_000),
        sample: {
          at: at(120_000),
          value: 1,
          concurrentViewers: 1,
          averageConcurrentViewers: 1,
        },
      });
      throw new Error("synthetic rollback");
    }),
  ).rejects.toThrow("synthetic rollback");
  expect(await incidents()).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM webhook_events WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("records a safe error and retry for one bad rule while still evaluating a healthy rule", async () => {
  await playing();
  const bad = await rule(),
    good = await rule();
  await pool.query(
    "UPDATE data_alert_rules SET configuration=jsonb_set(configuration,'{metric}','\"private-score\"') WHERE id=$1",
    [bad.id],
  );
  expect(await evaluate(60_000)).toEqual({ evaluated: 1, failed: 1 });
  expect((await row(bad.id)).evaluation_error).toBe("invalid_configuration");
  expect((await row(good.id)).last_evaluation.sample.value).toBe(1);
  expect((await row(bad.id)).next_eval_at.getTime()).toBe(
    clock(60_000) + 30_000,
  );
});

it("bounds the evaluation batch and rejects invalid clock or batch configuration", async () => {
  for (let i = 0; i < 10; i++) await rule();
  expect((await evaluateDataAlertRules(clock(60_000), 8)).evaluated).toBe(8);
  expect((await evaluateDataAlertRules(clock(60_000), 8)).evaluated).toBe(2);
  await expect(evaluateDataAlertRules(NaN)).rejects.toThrow();
  await expect(evaluateDataAlertRules(clock(60_000), 9)).rejects.toThrow();
});

it("reports source population saturation without opening or advancing state", async () => {
  const r = await rule();
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,first_event_at,last_event_at,last_received_at)
 SELECT gen_random_uuid(),$1,gen_random_uuid()::text,to_timestamp($2/1000.0),to_timestamp($3/1000.0),now()
 FROM generate_series(1,5001)`,
    [tenant, base, at(120_000)],
  );
  expect(await evaluate(60_000)).toEqual({ evaluated: 0, failed: 1 });
  expect((await row(r.id)).evaluation_error).toBe("query_population_limit");
  expect((await row(r.id)).state.lastSampleAt).toBeNull();
  expect(await incidents()).toEqual([]);
});

it("skips a rule locked by an editor instead of publishing an incident from its stale configuration", async () => {
  await playing();
  const r = await rule();
  const editor = await pool.connect();
  try {
    await editor.query("BEGIN");
    await editor.query(
      "SELECT id FROM data_alert_rules WHERE id=$1 FOR UPDATE",
      [r.id],
    );
    expect(await evaluate(60_000)).toEqual({ evaluated: 0, failed: 0 });
    await editor.query(
      `UPDATE data_alert_rules SET version=version+1,configuration=jsonb_set(configuration,'{threshold}','100'),updated_at=$2 WHERE id=$1`,
      [r.id, new Date(at(60_000))],
    );
    await editor.query("COMMIT");
  } finally {
    await editor.query("ROLLBACK");
    editor.release();
  }
  await evaluate(60_000);
  await evaluate(115_000);
  await evaluate(120_000);
  expect(await incidents()).toEqual([]);
  expect((await row(r.id)).version).toBe(2);
});

it("fails an oversized unique cohort explicitly and atomically instead of silently truncating its count", async () => {
  await playing();
  const state = {
    ...initialThresholdState(),
    lastSampleAt: at(115_000),
    violationSince: at(60_000),
    violationPeak: 1,
  };
  const r = await rule({ state });
  await pool.query(
    "INSERT INTO data_alert_pending_views(rule_id,tenant_id,view_id) SELECT $1,$2,gen_random_uuid() FROM generate_series(1,100000)",
    [r.id, tenant],
  );
  expect(await evaluate(120_000)).toEqual({ evaluated: 0, failed: 1 });
  expect((await row(r.id)).evaluation_error).toBe("population_count_limit");
  expect((await row(r.id)).state).toEqual(state);
  expect(await incidents()).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_alert_pending_views WHERE rule_id=$1",
        [r.id],
      )
    ).rows[0].n,
  ).toBe(100000);
});
