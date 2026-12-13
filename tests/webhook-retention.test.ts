import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { pruneWebhookHistory } from "../packages/core/notifications/webhook-retention.js";

const database = "webhook_retention_" + randomUUID().replaceAll("-", "");
let db: pg.Pool, tenant: string, endpoint: string;
const now = Date.now(),
  day = 86400000;
const old = new Date(now - 100 * day),
  fresh = new Date(now - day);
beforeAll(async () => {
  await pool.query(`CREATE DATABASE "${database}"`);
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  db = new pg.Pool({ connectionString: url.href });
  await db.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  await db.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  endpoint = randomUUID();
  await db.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Retention fixture')",
    [tenant],
  );
  await db.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,'https://example.test/hooks','unused')",
    [endpoint, tenant],
  );
});
afterAll(async () => {
  await db?.end();
  await pool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await pool.end();
});
async function fixture({
  delivered = true,
  age = old,
  attempts = 1,
  token = false,
  last = old,
  history = 1,
} = {}) {
  const event = randomUUID();
  await db.query(
    "INSERT INTO webhook_events(id,tenant_id,type,payload,created_at) VALUES($1,$2,'video.asset.ready','{}',$3)",
    [event, tenant, age],
  );
  const row = (
    await db.query(
      "INSERT INTO webhook_deliveries(event_id,endpoint_id,attempts,next_attempt_at,delivered_at,attempt_token) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
      [
        event,
        endpoint,
        attempts,
        last,
        delivered ? last : null,
        token ? randomUUID() : null,
      ],
    )
  ).rows[0];
  for (let i = 0; i < history; i++)
    await db.query(
      "INSERT INTO webhook_attempts(delivery_id,status,created_at) VALUES($1,200,$2)",
      [row.id, age],
    );
  return { event, delivery: row.id };
}
async function sweep(options: { retentionDays?: number; limit?: number } = {}) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await pruneWebhookHistory(client, { now, ...options });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
const counts = async () =>
  (
    await db.query(
      "SELECT (SELECT count(*) FROM webhook_attempts)::int AS attempts,(SELECT count(*) FROM webhook_deliveries)::int AS deliveries,(SELECT count(*) FROM webhook_events)::int AS events",
    )
  ).rows[0];

it("removes expired ordinary history in bounded stages without cascading arbitrary attempt counts", async () => {
  await fixture({ history: 3 });
  expect(await sweep({ limit: 2 })).toEqual({
    attempts: 2,
    deliveries: 0,
    events: 0,
  });
  expect(await counts()).toEqual({ attempts: 1, deliveries: 1, events: 1 });
  expect(await sweep({ limit: 2 })).toEqual({
    attempts: 1,
    deliveries: 1,
    events: 1,
  });
  expect(await counts()).toEqual({ attempts: 0, deliveries: 0, events: 0 });
});
it("preserves pending retries, live claims, recent deliveries and recent replays", async () => {
  await fixture({ delivered: false, attempts: 2 });
  await fixture({
    delivered: false,
    attempts: 12,
    token: true,
    last: new Date(now + 30000),
  });
  await fixture({ delivered: true, last: fresh });
  await fixture({ delivered: false, attempts: 0, last: fresh });
  await sweep();
  expect((await counts()).deliveries).toBe(4);
  expect((await counts()).events).toBe(4);
  expect((await counts()).attempts).toBe(1); // Only the live claim retains its old attempts.
});
it("expires exhausted retries only after their final schedule is outside retention", async () => {
  await fixture({ delivered: false, attempts: 12 });
  await fixture({ delivered: false, attempts: 12, last: fresh });
  await sweep();
  expect((await counts()).deliveries).toBe(1);
});
it("keeps incident-linked attempts, deliveries and transition snapshots intact", async () => {
  const row = await fixture();
  const incident = randomUUID();
  await db.query(
    "INSERT INTO data_incidents(id,tenant_id,rule_id,rule_version,kind,status,severity,configuration,measurement,threshold,started_at,detected_at,value_on_open,peak_value,sample) VALUES($1,$2,$3,1,'threshold','open','warning','{}','views',1,$4,$4,2,2,'{}')",
    [incident, tenant, randomUUID(), old],
  );
  await db.query(
    "INSERT INTO data_incident_transitions(id,incident_id,tenant_id,kind,event_id,occurred_at) VALUES($1,$2,$3,'opened',$4,$5)",
    [randomUUID(), incident, tenant, row.event, old],
  );
  expect(await sweep()).toEqual({ attempts: 0, deliveries: 0, events: 0 });
  expect(await counts()).toEqual({ attempts: 1, deliveries: 1, events: 1 });
});
it("skips a locked delivery and its attempts, preserving work until a later pass", async () => {
  const row = await fixture();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM webhook_deliveries WHERE id=$1 FOR UPDATE",
      [row.delivery],
    );
    expect(await sweep()).toEqual({ attempts: 0, deliveries: 0, events: 0 });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect(await sweep()).toEqual({ attempts: 1, deliveries: 1, events: 1 });
});
it("honors disabled retention, exact boundaries and fresh replays after old history", async () => {
  const row = await fixture();
  expect(await sweep({ retentionDays: 0 })).toEqual({
    attempts: 0,
    deliveries: 0,
    events: 0,
  });
  await db.query(
    "UPDATE webhook_deliveries SET delivered_at=NULL,attempts=0,attempt_token=NULL,next_attempt_at=$2 WHERE id=$1",
    [row.delivery, new Date(now)],
  );
  await sweep();
  expect(await counts()).toEqual({ attempts: 0, deliveries: 1, events: 1 });
  const boundary = new Date(now - 90 * day);
  await fixture({ age: boundary, last: boundary });
  await sweep();
  expect((await counts()).attempts).toBe(1);
});
it("caps orphan-event deletion and skips a locked event", async () => {
  const events = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of events)
    await db.query(
      "INSERT INTO webhook_events(id,tenant_id,type,payload,created_at) VALUES($1,$2,'fixture','{}',$3)",
      [id, tenant, old],
    );
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM webhook_events WHERE id=$1 FOR UPDATE", [
      events[0],
    ]);
    expect((await sweep({ limit: 1 })).events).toBe(1);
    expect((await sweep({ limit: 1 })).events).toBe(1);
    expect((await sweep({ limit: 1 })).events).toBe(0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect((await sweep({ limit: 1 })).events).toBe(1);
});
it("rejects invalid maintenance bounds before deleting history", async () => {
  await fixture();
  for (const options of [
    { retentionDays: -1 },
    { retentionDays: 3651 },
    { limit: 0 },
    { limit: 1001 },
  ])
    await expect(sweep(options)).rejects.toThrow();
  expect((await counts()).events).toBe(1);
});
