import { beforeAll, beforeEach, afterAll, expect, it } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { config } from "../packages/core/infrastructure/config.js";
import { inspectOperations } from "../packages/core/infrastructure/operations-report.js";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
import { startWorkerHeartbeat } from "../packages/core/infrastructure/worker-health.js";

const database = "operations_" + randomUUID().replaceAll("-", ""),
  role = "opsread_" + randomUUID().replaceAll("-", ""),
  password = randomBytes(24).toString("hex");
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let pool: pg.Pool,
  broker: PgBoss,
  observerUrl: string,
  directory: string,
  tenant: string;
const execute = promisify(execFile),
  secret = "MUST_NOT_APPEAR_IN_REPORT";
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${database}"`);
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  pool = new pg.Pool({ connectionString: url.href });
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  broker = new PgBoss({
    connectionString: url.href,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  broker.on("error", () => {});
  await broker.start();
  for (const name of videoWorkerQueues) await broker.createQueue(name);
  await pool.query(
    `GRANT USAGE ON SCHEMA public,pgboss TO "${role}"; GRANT SELECT ON ALL TABLES IN SCHEMA public,pgboss TO "${role}"`,
  );
  url.username = role;
  url.password = password;
  observerUrl = url.href;
  directory = await mkdtemp(join(tmpdir(), "orilla-operations-"));
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE tenants,dashboard_users CASCADE; TRUNCATE pgboss.job CASCADE; DELETE FROM pgboss.instance",
  );
  for (const name of videoWorkerQueues) await broker.createQueue(name);
  tenant = randomUUID();
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    secret,
  ]);
  await instance();
});
afterAll(async () => {
  await broker?.stop();
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function instance({ age = 0, stopped = false } = {}) {
  await pool.query(
    "INSERT INTO pgboss.instance(id,host,pid,version,node_version,heartbeat_seconds,supervise,schedule,migrate,persist_queue_stats,persist_warnings,heartbeat_on,stopped_on,config,workers) VALUES($1,$2,1,'12.37.1','22',30,false,false,false,false,false,clock_timestamp()-$3::int*interval '1 second',CASE WHEN $4 THEN now() END,$5,$5)",
    [randomUUID(), secret, age, stopped, JSON.stringify({ sensitive: secret })],
  );
}
async function inspect(maxWaitSeconds = 300) {
  const db = await pool.connect();
  try {
    return await inspectOperations(db, { maxWaitSeconds });
  } finally {
    db.release();
  }
}
const queue = (
  report: Awaited<ReturnType<typeof inspectOperations>>,
  name = "encode",
) => {
  if (report.collection_status !== "complete")
    throw Error("Expected complete observation: " + report.reason);
  return report.queues.find((q) => q.name === name)!;
};
async function queued(
  name = "encode",
  state = "created",
  {
    delay = -120,
    blocked = false,
    expire = 3600,
    heartbeat = null as number | null,
  } = {},
) {
  const id = await broker.send(name, { sensitive: secret });
  await pool.query(
    "UPDATE pgboss.job SET state=$2::pgboss.job_state,created_on=now()-interval '1 hour',start_after=now()+$3::int*interval '1 second',blocked=$4,started_on=CASE WHEN $2='active' THEN now()-interval '2 minutes' ELSE NULL END,expire_seconds=$5,heartbeat_seconds=$6,heartbeat_on=CASE WHEN $6::int IS NOT NULL THEN now()-interval '1 minute' END,output=$7 WHERE name=$8 AND id=$1",
    [
      id,
      state,
      delay,
      blocked,
      expire,
      heartbeat,
      JSON.stringify({ sensitive: secret }),
      name,
    ],
  );
  return id;
}
async function pendingOutbox() {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,$4,$4,'processing',$4,1)",
    [id, tenant, randomUUID(), secret],
  );
  await pool.query(
    "INSERT INTO job_outbox(asset_id,kind,generation) VALUES($1,'encode',1)",
    [id],
  );
}
const cli = (...args: string[]) =>
  execute(
    process.execPath,
    ["--import", "tsx", "scripts/inspect-operations.ts", ...args],
    {
      timeout: 15000,
      env: {
        ...process.env,
        DATABASE_URL: observerUrl,
        WORKER_HEALTH_DIRECTORY: directory,
      },
    },
  );

it("observes thirteen empty registered queues with exact counts and no implied worker health", async () => {
  const report = await inspect();
  expect(report.collection_status).toBe("complete");
  if (report.collection_status !== "complete") return;
  expect(report.queues.map((q) => q.name)).toEqual([...videoWorkerQueues]);
  expect(report.queues).toHaveLength(13);
  expect(report.signals).toEqual([]);
  expect(report.worker_progress).toEqual({ scope: "not_observed" });
  expect(queue(report)).toMatchObject({
    registered: true,
    total: "0",
    ready: "0",
    active: "0",
    oldest_ready_seconds: null,
    oldest_active_seconds: null,
  });
  expect(report.broker_instances).toEqual({
    live: "1",
    quiet: "0",
    stopped: "0",
  });
});

it("separates ready/retry, deferred, blocked, active and retained terminal jobs", async () => {
  await queued();
  await queued("encode", "retry");
  await queued("encode", "created", { delay: 3600 });
  await queued("encode", "retry", { blocked: true, delay: 3600 });
  await queued("encode", "active");
  for (const state of ["failed", "completed", "cancelled"])
    await queued("encode", state);
  const report = await inspect(60),
    row = queue(report);
  expect(row).toMatchObject({
    queued: "4",
    ready: "2",
    deferred: "1",
    blocked: "1",
    active: "1",
    failed: "1",
    completed: "1",
    cancelled: "1",
    total: "8",
    expired_active_leases: "0",
  });
  expect(row.oldest_ready_seconds).toBeGreaterThanOrEqual(120);
  expect(row.oldest_ready_seconds).toBeLessThan(180);
  expect(
    report.collection_status === "complete" && report.signals,
  ).toContainEqual({ code: "READY_WAIT_EXCEEDED", queue: "encode" });
});

it("does not report scheduled/blocked jobs or retained failures as an overdue ready backlog", async () => {
  await queued("encode", "created", { delay: 3600 });
  await queued("encode", "retry", { blocked: true });
  await queued("encode", "failed");
  const report = await inspect(0);
  expect(queue(report).oldest_ready_seconds).toBeNull();
  expect(report.collection_status === "complete" && report.signals).toEqual([]);
});

it("observes expired runtime and heartbeat leases without changing the jobs", async () => {
  await queued("encode", "active", { expire: 60 });
  await queued("encode", "active", { heartbeat: 10 });
  await queued("encode", "active");
  const report = await inspect();
  expect(queue(report)).toMatchObject({
    active: "3",
    expired_active_leases: "2",
  });
  expect(
    report.collection_status === "complete" && report.signals,
  ).toContainEqual({ code: "ACTIVE_LEASE_EXPIRED", queue: "encode" });
  expect(
    (
      await pool.query("SELECT state::text FROM pgboss.job WHERE name='encode'")
    ).rows.every((row) => row.state === "active"),
  ).toBe(true);
});

it("identifies missing queue registration without exposing unrelated queue names", async () => {
  await broker.deleteQueue("encode");
  await broker.createQueue("private-" + secret);
  await queued("private-" + secret);
  const report = await inspect();
  expect(queue(report)).toMatchObject({ registered: false });
  expect(
    report.collection_status === "complete" && report.signals,
  ).toContainEqual({ code: "QUEUE_NOT_REGISTERED", queue: "encode" });
  expect(JSON.stringify(report)).not.toContain(secret);
  await broker.deleteQueue("private-" + secret);
});

it("reports quiet and stopped broker registrations without treating them as live consumers", async () => {
  await pool.query("DELETE FROM pgboss.instance");
  await instance({ age: 120 });
  await instance({ stopped: true });
  const report = await inspect();
  expect(
    report.collection_status === "complete" && report.broker_instances,
  ).toEqual({ live: "0", quiet: "1", stopped: "1" });
  expect(
    report.collection_status === "complete" && report.signals,
  ).toContainEqual({ code: "NO_LIVE_BROKER_INSTANCE" });
});

it("observes actual broker registration and graceful stop without starting a consumer", async () => {
  await pool.query("DELETE FROM pgboss.instance");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  const registered = new PgBoss({
    connectionString: url.href,
    supervise: false,
    schedule: false,
    instanceName: secret,
  });
  registered.on("error", () => {});
  try {
    await registered.start();
    const live = await inspect();
    expect(
      live.collection_status === "complete" && live.broker_instances,
    ).toEqual({ live: "1", quiet: "0", stopped: "0" });
    expect(JSON.stringify(live)).not.toContain(secret);
  } finally {
    await registered.stop();
  }
  const stopped = await inspect();
  expect(
    stopped.collection_status === "complete" && stopped.broker_instances,
  ).toEqual({ live: "0", quiet: "0", stopped: "1" });
});

it("reports pending dispatch counts and does not invent their unrecorded age", async () => {
  await pendingOutbox();
  const report = await inspect();
  expect(
    report.collection_status === "complete" && report.outboxes,
  ).toContainEqual({ name: "job_outbox", pending: "1" });
  expect((await pool.query("SELECT sent_at FROM job_outbox")).rows).toEqual([
    { sent_at: null },
  ]);
});

it("observes delivery schedules, live/expired leases, exhaustion and inactive recovery links", async () => {
  const endpoint = randomUUID(),
    user = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,$3,$3)",
    [endpoint, tenant, secret],
  );
  for (const [attempts, delay, token] of [
    [0, -120, false],
    [1, 120, false],
    [1, 120, true],
    [2, -120, true],
    [12, -120, false],
  ] as const) {
    const event = randomUUID();
    await pool.query(
      "INSERT INTO webhook_events(id,tenant_id,type,payload) VALUES($1,$2,'fixture',$3)",
      [event, tenant, JSON.stringify({ sensitive: secret })],
    );
    await pool.query(
      "INSERT INTO webhook_deliveries(event_id,endpoint_id,attempts,next_attempt_at,attempt_token) VALUES($1,$2,$3,now()+$4::int*interval '1 second',$5)",
      [event, endpoint, attempts, delay, token ? randomUUID() : null],
    );
  }
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$3)",
    [user, user + "@example.test", secret],
  );
  for (const expires of [3600, -3600])
    await pool.query(
      "INSERT INTO dashboard_password_resets(id,user_id,token_hash,expires_at,next_attempt_at) VALUES($1,$2,$3,now()+$4::int*interval '1 second',now()-interval '2 minutes')",
      [randomUUID(), user, randomUUID() + secret, expires],
    );
  const report = await inspect(60);
  if (report.collection_status !== "complete")
    throw Error("Observation unavailable");
  expect(report.deliveries.find((d) => d.kind === "webhooks")).toMatchObject({
    outstanding: "5",
    ready_by_schedule: "2",
    scheduled: "1",
    leased: "1",
    expired_leases: "1",
    exhausted: "1",
  });
  expect(
    report.deliveries.find((d) => d.kind === "password_recovery"),
  ).toMatchObject({ outstanding: "1", ready_by_schedule: "1" });
  expect(report.signals).toContainEqual({
    code: "DELIVERY_RETRIES_EXHAUSTED",
    kind: "webhooks",
  });
  expect(report.signals).toContainEqual({
    code: "DELIVERY_WAIT_EXCEEDED",
    kind: "password_recovery",
  });
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("collects one repeatable read snapshot despite new dispatch work arriving mid-report", async () => {
  const db = await pool.connect();
  let inserted = false;
  const wrapped = {
    query: async (sql: string, args?: unknown[]) => {
      const result = await db.query(sql, args);
      if (!inserted && sql.includes("FROM pgboss.job")) {
        expect(
          (await db.query("SHOW transaction_read_only")).rows[0]
            .transaction_read_only,
        ).toBe("on");
        expect(
          (await db.query("SHOW transaction_isolation")).rows[0]
            .transaction_isolation,
        ).toBe("repeatable read");
        inserted = true;
        await pendingOutbox();
      }
      return result;
    },
  } as Pick<pg.PoolClient, "query">;
  try {
    const report = await inspectOperations(wrapped);
    expect(
      report.collection_status === "complete" && report.outboxes,
    ).toContainEqual({ name: "job_outbox", pending: "0" });
  } finally {
    db.release();
  }
  expect(inserted).toBe(true);
  const after = await inspect();
  expect(
    after.collection_status === "complete" && after.outboxes,
  ).toContainEqual({ name: "job_outbox", pending: "1" });
});

it("reports scheduled incident-channel work and exhausted recovery links without reading destinations", async () => {
  const incident = randomUUID(),
    channel = randomUUID(),
    subscription = randomUUID(),
    event = randomUUID(),
    transition = randomUUID(),
    user = randomUUID();
  await pool.query(
    "INSERT INTO data_incidents(id,tenant_id,rule_id,rule_version,kind,status,severity,configuration,measurement,threshold,started_at,detected_at,value_on_open,peak_value,sample) VALUES($1,$2,$3,1,'threshold','open','alert',$4,'fixture',1,now(),now(),2,2,$4)",
    [incident, tenant, randomUUID(), JSON.stringify({ sensitive: secret })],
  );
  await pool.query(
    "INSERT INTO data_notification_channels(id,tenant_id,name,type,kind,enabled,destination_ciphertext,creation_request_id,creation_hash) VALUES($1,$2,$3,'slack','all',false,$3,$4,$3)",
    [channel, tenant, secret, randomUUID()],
  );
  await pool.query(
    "INSERT INTO data_incident_channel_subscriptions(id,tenant_id,incident_id,channel_id,channel_version,name,type,destination_ciphertext) VALUES($1,$2,$3,$4,1,$5,'slack',$5)",
    [subscription, tenant, incident, channel, secret],
  );
  await pool.query(
    "INSERT INTO webhook_events(id,tenant_id,type,payload) VALUES($1,$2,'fixture',$3)",
    [event, tenant, JSON.stringify({ sensitive: secret })],
  );
  await pool.query(
    "INSERT INTO data_incident_transitions(id,tenant_id,incident_id,event_id,kind,occurred_at) VALUES($1,$2,$3,$4,'opened',now())",
    [transition, tenant, incident, event],
  );
  await pool.query(
    "INSERT INTO data_channel_deliveries(subscription_id,transition_id,next_attempt_at) VALUES($1,$2,now()-interval '2 minutes')",
    [subscription, transition],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$3)",
    [user, user + "@example.test", secret],
  );
  await pool.query(
    "INSERT INTO dashboard_password_resets(id,user_id,token_hash,expires_at,attempts,failed_at) VALUES($1,$2,$3,now()+interval '1 hour',5,now())",
    [randomUUID(), user, secret],
  );
  const report = await inspect(60);
  if (report.collection_status !== "complete")
    throw Error("Observation unavailable");
  // Schedule due is not dispatch eligibility: disabled channels remain visible.
  expect(
    report.deliveries.find((d) => d.kind === "incident_channels"),
  ).toMatchObject({ outstanding: "1", ready_by_schedule: "1", exhausted: "0" });
  expect(
    report.deliveries.find((d) => d.kind === "password_recovery"),
  ).toMatchObject({ outstanding: "1", ready_by_schedule: "0", exhausted: "1" });
  expect(report.signals).toContainEqual({
    code: "DELIVERY_WAIT_EXCEEDED",
    kind: "incident_channels",
  });
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("keeps a final in-flight delivery attempt leased until its deadline", async () => {
  const endpoint = randomUUID(),
    event = randomUUID();
  await pool.query(
    "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,$3,$3)",
    [endpoint, tenant, secret],
  );
  await pool.query(
    "INSERT INTO webhook_events(id,tenant_id,type,payload) VALUES($1,$2,'fixture','{}')",
    [event, tenant],
  );
  await pool.query(
    "INSERT INTO webhook_deliveries(event_id,endpoint_id,attempts,next_attempt_at,attempt_token) VALUES($1,$2,12,now()+interval '1 minute',$3)",
    [event, endpoint, randomUUID()],
  );
  const report = await inspect(0);
  if (report.collection_status !== "complete")
    throw Error("Observation unavailable");
  expect(report.deliveries.find((d) => d.kind === "webhooks")).toMatchObject({
    outstanding: "1",
    ready_by_schedule: "0",
    leased: "1",
    exhausted: "0",
  });
  expect(report.signals).toEqual([]);
});

it("distinguishes a terminal recovery-link failure from exhausted retries", async () => {
  const user = randomUUID();
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$3)",
    [user, user + "@example.test", secret],
  );
  await pool.query(
    "INSERT INTO dashboard_password_resets(id,user_id,token_hash,expires_at,attempts,failed_at) VALUES($1,$2,$3,now()+interval '1 hour',1,now())",
    [randomUUID(), user, secret],
  );
  const report = await inspect();
  if (report.collection_status !== "complete")
    throw Error("Observation unavailable");
  const delivery = report.deliveries.find(
    (d) => d.kind === "password_recovery",
  );
  expect(delivery).toMatchObject({
    outstanding: "1",
    ready_by_schedule: "0",
    exhausted: "0",
    terminal_failed: "1",
  });
  expect(report.signals).toContainEqual({
    code: "DELIVERY_TERMINAL_FAILURE",
    kind: "password_recovery",
  });
  expect(report.signals).not.toContainEqual({
    code: "DELIVERY_RETRIES_EXHAUSTED",
    kind: "password_recovery",
  });
});

it("fails closed for unsupported broker schema instead of showing misleading zero queues", async () => {
  await pool.query("UPDATE pgboss.version SET version=44");
  try {
    expect(await inspect()).toMatchObject({
      collection_status: "unavailable",
      reason: "BROKER_SCHEMA_UNSUPPORTED",
    });
  } finally {
    await pool.query("UPDATE pgboss.version SET version=45");
  }
});

it("reports an uninitialized broker and leaves the existing database usable", async () => {
  await pool.query("ALTER SCHEMA pgboss RENAME TO hidden_broker_fixture");
  try {
    expect(await inspect()).toMatchObject({
      collection_status: "unavailable",
      reason: "BROKER_NOT_INITIALIZED",
    });
  } finally {
    await pool.query("ALTER SCHEMA hidden_broker_fixture RENAME TO pgboss");
  }
  expect((await pool.query("SELECT 1 value")).rows[0].value).toBe(1);
});

it("bounds blocking observation and rolls back before returning an unavailable result", async () => {
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN; LOCK TABLE job_outbox IN ACCESS EXCLUSIVE MODE");
    const report = await inspect();
    expect(report).toMatchObject({
      collection_status: "unavailable",
      reason: "OBSERVATION_BUSY",
    });
    expect(report).not.toHaveProperty("queues");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect((await pool.query("SELECT 1 value")).rows[0].value).toBe(1);
});

it("enforces the statement budget and discards partial observation on timeout", async () => {
  const db = await pool.connect();
  let delayed = false;
  const wrapped = {
    query: async (sql: string, args?: unknown[]) => {
      if (!delayed && sql.includes("FROM pgboss.job")) {
        delayed = true;
        await db.query("SELECT pg_sleep(3)");
      }
      return db.query(sql, args);
    },
  } as Pick<pg.PoolClient, "query">;
  try {
    const report = await inspectOperations(wrapped);
    expect(report).toEqual({
      version: 1,
      collection_status: "unavailable",
      reason: "OBSERVATION_TIMEOUT",
    });
    expect((await db.query("SELECT 1 value")).rows[0].value).toBe(1);
  } finally {
    db.release();
  }
});

it("does not disguise a missing application table as an empty dispatch backlog", async () => {
  await pool.query("ALTER TABLE job_outbox RENAME TO hidden_outbox_fixture");
  try {
    expect(await inspect()).toEqual({
      version: 1,
      collection_status: "unavailable",
      reason: "APPLICATION_SCHEMA_UNAVAILABLE",
    });
  } finally {
    await pool.query("ALTER TABLE hidden_outbox_fixture RENAME TO job_outbox");
  }
});

it("runs the actual CLI with a SELECT-only role and emits no IDs, payloads or credentials", async () => {
  await queued();
  await pendingOutbox();
  const result = await cli();
  const report = JSON.parse(result.stdout);
  expect(report.collection_status).toBe("complete");
  expect(
    report.queues.find((q: { name: string }) => q.name === "encode").ready,
  ).toBe("1");
  expect(result.stderr).toBe("");
  for (const value of [secret, tenant, password, observerUrl])
    expect(result.stdout).not.toContain(value);
});

it("combines optional local progress with the existing heartbeat without certifying other containers", async () => {
  const health = await startWorkerHeartbeat("video", { directory });
  await health.beat();
  const ready = JSON.parse((await cli("--worker=video")).stdout);
  expect(ready.worker_progress).toEqual({
    scope: "local",
    service: "video",
    ready: true,
  });
  await health.stop();
  await expect(cli("--worker=video")).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("LOCAL_WORKER_NOT_READY"),
  });
});

it("sets attention exit status for backlog and unavailable exit status for denied reads", async () => {
  await queued();
  await expect(cli("--max-wait-seconds=60")).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("READY_WAIT_EXCEEDED"),
  });
  await pool.query(`REVOKE SELECT ON job_outbox FROM "${role}"`);
  try {
    await expect(cli()).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringContaining("ACCESS_DENIED"),
    });
  } finally {
    await pool.query(`GRANT SELECT ON job_outbox TO "${role}"`);
  }
});

it.each([
  "--worker=",
  "--worker=unknown",
  "--max-wait-seconds=-1",
  "--max-wait-seconds=0.5",
  "--max-wait-seconds=86401",
  "--unknown=" + secret,
])(
  "rejects invalid CLI options without reflecting their value: %s",
  async (option) => {
    await expect(cli(option)).rejects.toMatchObject({
      code: 2,
      stdout:
        JSON.stringify({
          version: 1,
          collection_status: "unavailable",
          reason: "INVALID_ARGUMENT",
        }) + "\n",
      stderr: "",
    });
  },
);
