import { beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { evaluateDataAnomalies } from "../apps/api/src/modules/analytics/alert-anomalies.js";
import { initialFailureBucket } from "../packages/data/src/alert-anomaly.js";

let tenant: string, foreign: string, key: string;
const now = Date.now();
beforeEach(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  tenant = randomUUID();
  foreign = randomUUID();
  key = randomUUID();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data anomaly evaluator fixture')",
      [id],
    );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name) VALUES($1,$2,$3,'Anomaly test')",
    [randomUUID(), tenant, key],
  );
});
afterEach(() =>
  pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]),
);
afterAll(() => pool.end());
async function enable(env = tenant) {
  await pool.query(
    "INSERT INTO data_anomaly_settings(tenant_id,enabled,next_eval_at) VALUES($1,true,$2)",
    [env, new Date(now - 1000)],
  );
}
async function baseline(views = 1000, failures = 0) {
  await pool.query(
    `INSERT INTO data_anomaly_views(tenant_id,view_id,failed,consumed_at)
 SELECT $1,gen_random_uuid(),i<=$2,$3 FROM generate_series(1,$4) AS i`,
    [tenant, failures, new Date(now - 1000), views],
  );
}
async function source(
  count = 100,
  failed = false,
  title: string | null = "Example title",
  env = tenant,
) {
  await pool.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,projection,first_event_at,last_event_at,last_received_at,finalized_at)
 SELECT gen_random_uuid(),$1,gen_random_uuid()::text,jsonb_build_object('attempted',true,'startupFailure',$2::boolean,'playbackFailure',false,'attributes',jsonb_build_object('video_title',$3::text)),$4,$4,$4,$4
 FROM generate_series(1,$5)`,
    [env, failed, title, new Date(now - 120_000), count],
  );
}
async function incident() {
  return (
    await pool.query(
      "SELECT * FROM data_incidents WHERE tenant_id=$1 AND kind='anomaly' ORDER BY created_at,id",
      [tenant],
    )
  ).rows;
}
async function settings() {
  return (
    await pool.query("SELECT * FROM data_anomaly_settings WHERE tenant_id=$1", [
      tenant,
    ])
  ).rows[0];
}

it("does no work or external notifications until anomaly monitoring is enabled", async () => {
  await source();
  expect(await evaluateDataAnomalies(now)).toEqual({
    environments: 0,
    views: 0,
    failed: 0,
  });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_anomaly_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("real finalized ingestion opens a title anomaly, then a healthy complete bucket resolves it", async () => {
  await enable();
  await baseline();
  const events = [];
  for (let i = 0; i < 100; i++) {
    const id = randomUUID();
    events.push({
      env_key: key,
      view_id: id,
      view_sequence_number: 1,
      event: "play",
      viewer_time: now - 20_000,
      video_title: "Ingested failures",
      view_start: now - 20_000,
    });
    events.push({
      env_key: key,
      view_id: id,
      view_sequence_number: 2,
      event: "error",
      viewer_time: now - 19_000,
      player_error_code: 42,
      player_error_severity: "fatal",
    });
  }
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events,
  });
  await pool.query("UPDATE data_views SET finalized_at=$2 WHERE tenant_id=$1", [
    tenant,
    new Date(now - 1000),
  ]);
  expect(await evaluateDataAnomalies(now)).toEqual({
    environments: 1,
    views: 100,
    failed: 0,
  });
  const [opened] = await incident();
  expect(opened).toMatchObject({
    status: "open",
    kind: "anomaly",
    measurement: "failure_rate",
    current_value: 1,
  });
  expect(opened.configuration).toMatchObject({
    algorithm: "orilla.failure-buckets.v1",
    scope: "title",
    title: "Ingested failures",
    baseline: { views: 1000, failures: 0 },
  });
  expect(opened.observed_views).toBe("100");
  expect(opened.sample.populationSize).toBe(100);
  await source(100, false, "Ingested failures");
  await evaluateDataAnomalies(now + 5000);
  const [closed] = await incident();
  expect(closed.status).toBe("closed");
  expect(closed.configuration).toEqual(opened.configuration);
  expect(closed.evidence.assessment.state).toBe("normal");
  expect(closed.value_on_close).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT kind FROM data_incident_transitions WHERE incident_id=$1 ORDER BY occurred_at,id",
        [opened.id],
      )
    ).rows,
  ).toEqual([{ kind: "opened" }, { kind: "closed" }]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE e.tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("replays and later source corrections do not consume known members twice", async () => {
  await enable();
  await baseline();
  await source(100, true);
  await Promise.all([evaluateDataAnomalies(now), evaluateDataAnomalies(now)]);
  const [opened] = await incident();
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{startupFailure}','false') WHERE tenant_id=$1",
    [tenant],
  );
  expect(await evaluateDataAnomalies(now + 5000)).toEqual({
    environments: 1,
    views: 0,
    failed: 0,
  });
  expect(await incident()).toHaveLength(1);
  expect((await incident())[0].value_on_open).toBe(opened.value_on_open);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_anomaly_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(1100);
});

it("escalates a warning to alert inside one incident without rewriting its opening snapshot or adding an open notification", async () => {
  await enable();
  await baseline();
  await source(2, true);
  await source(98, false);
  await evaluateDataAnomalies(now);
  const [warning] = await incident();
  expect(warning.severity).toBe("warning");
  expect(warning.configuration.severity).toBe("warning");
  await source(100, true);
  await evaluateDataAnomalies(now + 5000);
  const [alert] = await incident();
  expect(await incident()).toHaveLength(1);
  expect(alert.id).toBe(warning.id);
  expect(alert.severity).toBe("alert");
  expect(alert.configuration).toEqual(warning.configuration);
  expect(alert.observed_views).toBe("200");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_incident_transitions WHERE incident_id=$1",
        [alert.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("unknown or unfinalized views remain pending and cold history is visible rather than healthy", async () => {
  await enable();
  await source(100, true);
  await source(1, false, "Unknown result");
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{startupFailure}','null') WHERE tenant_id=$1 AND projection#>>'{attributes,video_title}'='Unknown result'",
    [tenant],
  );
  await source(1, false, "Not final");
  await pool.query(
    "UPDATE data_views SET finalized_at=NULL WHERE tenant_id=$1 AND projection#>>'{attributes,video_title}'='Not final'",
    [tenant],
  );
  expect((await evaluateDataAnomalies(now)).views).toBe(100);
  expect(await incident()).toEqual([]);
  const cold = (
    await pool.query(
      "SELECT last_bucket FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='title' AND title='Example title'",
      [tenant],
    )
  ).rows[0];
  expect(cold.last_bucket.assessment.state).toBe("warmup");
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{startupFailure}','false') WHERE tenant_id=$1 AND projection#>>'{attributes,video_title}'='Unknown result'",
    [tenant],
  );
  expect((await evaluateDataAnomalies(now + 5000)).views).toBe(1);
});

it("never imports a foreign environment history into a baseline or incident", async () => {
  await enable();
  await enable(foreign);
  await baseline();
  await source(100, true, "Foreign title", foreign);
  await evaluateDataAnomalies(now);
  expect(await incident()).toEqual([]);
  const stream = (
    await pool.query(
      "SELECT last_bucket FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='title'",
      [foreign],
    )
  ).rows[0];
  expect(stream.last_bucket.baseline.views).toBe(0);
  expect(stream.last_bucket.assessment.state).toBe("warmup");
});

it("exposes unknown pending coverage after warmup and clears it after a correction is consumed once", async () => {
  await enable();
  await baseline();
  await source(100, true);
  await evaluateDataAnomalies(now);
  const [opened] = await incident();
  await source(1, false, "Unknown result");
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{startupFailure}','null') WHERE tenant_id=$1 AND projection#>>'{attributes,video_title}'='Unknown result'",
    [tenant],
  );
  await evaluateDataAnomalies(now + 5000);
  expect((await settings()).unknown_outcomes_pending).toBe(true);
  expect((await settings()).has_more).toBe(false);
  expect((await incident())[0]).toMatchObject({
    id: opened.id,
    status: "open",
  });
  await pool.query(
    "UPDATE data_views SET projection=jsonb_set(projection,'{startupFailure}','false') WHERE tenant_id=$1 AND projection#>>'{attributes,video_title}'='Unknown result'",
    [tenant],
  );
  expect((await evaluateDataAnomalies(now + 10000)).views).toBe(1);
  expect((await settings()).unknown_outcomes_pending).toBe(false);
  expect((await evaluateDataAnomalies(now + 15000)).views).toBe(0);
});

it("expires an active anomaly after eight days without a complete new bucket", async () => {
  await enable();
  await baseline();
  await source(100, true);
  await evaluateDataAnomalies(now);
  await pool.query(
    "UPDATE data_anomaly_streams SET last_bucket_at=$2 WHERE tenant_id=$1 AND scope='title'",
    [tenant, new Date(now - 9 * 86400_000)],
  );
  await evaluateDataAnomalies(now + 5000);
  expect((await incident())[0]).toMatchObject({
    status: "expired",
    resolution_reason: "inactive",
  });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_incident_transitions WHERE tenant_id=$1 AND kind='expired'",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("bounds titles at 256 and reports omitted title coverage while retaining environment membership", async () => {
  await enable();
  await baseline();
  await pool.query(
    `INSERT INTO data_anomaly_streams(id,tenant_id,scope,title,state,last_member_at)
 SELECT gen_random_uuid(),$1,'title','Title '||i,$2,$3 FROM generate_series(1,256) i`,
    [tenant, JSON.stringify(initialFailureBucket()), new Date(now)],
  );
  await source(1, true, "Beyond title capacity");
  await evaluateDataAnomalies(now);
  expect((await settings()).title_capacity_exceeded).toBe(true);
  expect(Number((await settings()).skipped_title_views)).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='title' AND active",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(256);
  expect(
    (
      await pool.query(
        "SELECT state FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='environment'",
        [tenant],
      )
    ).rows[0].state.views,
  ).toBe(1);
});

it("bounds each environment batch and leaves durable backlog state", async () => {
  await enable();
  await source(201, false);
  expect((await evaluateDataAnomalies(now)).views).toBe(200);
  expect((await settings()).has_more).toBe(true);
  expect((await evaluateDataAnomalies(now + 5000)).views).toBe(1);
  expect((await settings()).has_more).toBe(false);
});

it("rolls back ledger consumption and publication on evaluation failure while other environments advance", async () => {
  await enable();
  await enable(foreign);
  await source(1, true);
  await source(1, false, "Other environment", foreign);
  await pool.query(
    "INSERT INTO data_anomaly_streams(id,tenant_id,scope,state,last_member_at) VALUES($1,$2,'environment',$3,$4)",
    [
      randomUUID(),
      tenant,
      JSON.stringify({ ...initialFailureBucket(), views: 2000 }),
      new Date(now),
    ],
  );
  expect(await evaluateDataAnomalies(now)).toEqual({
    environments: 1,
    views: 1,
    failed: 1,
  });
  expect((await settings()).evaluation_error).toBe("evaluation_failed");
  expect((await settings()).next_eval_at.getTime()).toBe(now + 30_000);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_anomaly_views WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(await incident()).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM webhook_events WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("retires inactive title capacity without forgetting frozen membership or expiring other environments", async () => {
  await enable();
  await baseline();
  await source(100, true);
  await evaluateDataAnomalies(now);
  await pool.query(
    "UPDATE data_anomaly_streams SET last_member_at=$2,last_bucket_at=$2 WHERE tenant_id=$1",
    [tenant, new Date(now - 9 * 86400_000)],
  );
  await source(1, false, "Replacement title");
  await evaluateDataAnomalies(now + 5000);
  const old = (
    await pool.query(
      "SELECT active,state FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='title' AND title='Example title'",
      [tenant],
    )
  ).rows[0];
  expect(old.active).toBe(false);
  expect(old.state.views).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT state FROM data_anomaly_streams WHERE tenant_id=$1 AND scope='title' AND title='Replacement title'",
        [tenant],
      )
    ).rows[0].state.views,
  ).toBe(1);
  expect((await incident())[0].status).toBe("expired");
});

it("reactivates an existing environment stream using its stable identity so a later normal bucket can resolve it", async () => {
  await enable();
  await baseline();
  const stream = randomUUID();
  await pool.query(
    "INSERT INTO data_anomaly_streams(id,tenant_id,scope,active,state,last_member_at) VALUES($1,$2,'environment',false,$3,$4)",
    [stream, tenant, JSON.stringify(initialFailureBucket()), new Date(now)],
  );
  await source(1000, true, null);
  for (let i = 0; i < 5; i++) await evaluateDataAnomalies(now + i * 5000);
  expect((await incident())[0].rule_id).toBe(stream);
  await source(1000, false, null);
  for (let i = 5; i < 10; i++) await evaluateDataAnomalies(now + i * 5000);
  expect((await incident())[0].status).toBe("closed");
});
