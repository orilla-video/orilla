import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { config } from "../packages/core/infrastructure/config.js";
import { inspectOperations } from "../packages/core/infrastructure/operations-report.js";
import { formatOperationsMetrics } from "../packages/core/infrastructure/operations-metrics.js";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
const database = "storagerecovery_" + randomUUID().replaceAll("-", ""),
  role = "recoveryread_" + randomUUID().replaceAll("-", ""),
  secret = "PRIVATE_STORAGE_RECOVERY";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let pool: pg.Pool,
  observer: pg.Pool,
  boss: PgBoss,
  tenant: string,
  asset: string,
  upload: string;
beforeAll(async () => {
  const url = new URL(config.databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.search || url.hash)
    throw Error("Owned loopback fixtures only");
  await admin.query(`CREATE DATABASE "${database}"`);
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
  url.pathname = "/" + database;
  pool = new pg.Pool({ connectionString: url.href });
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  boss = new PgBoss({
    connectionString: url.href,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", () => {});
  await boss.start();
  for (const q of videoWorkerQueues) await boss.createQueue(q);
  await pool.query(
    (
      await readFile("infra/observability/read-only-role.sql", "utf8")
    ).replaceAll("orilla_operations", `"${role}"`),
  );
  url.username = role;
  url.password = password;
  observer = new pg.Pool({ connectionString: url.href });
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE; TRUNCATE storage_write_intents");
  tenant = randomUUID();
  asset = randomUUID();
  upload = randomUUID();
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    secret,
  ]);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,$4,$4,'ready',$4,1)",
    [asset, tenant, randomUUID(), secret],
  );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,status,size_bytes) VALUES($1,$2,$3,$4,$4,$4,'cancelled',1)",
    [upload, tenant, asset, secret],
  );
});
afterAll(async () => {
  await observer?.end();
  await boss?.stop();
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
});
async function report() {
  const db = await observer.connect();
  try {
    const r = await inspectOperations(db);
    expect(r.collection_status).toBe("complete");
    if (r.collection_status !== "complete")
      throw Error("Expected operations snapshot");
    return r;
  } finally {
    db.release();
  }
}
async function receipt(state: "unknown" | "finished" | "cleaned", age = 600) {
  const created = new Date(Date.now() - age * 1000);
  await pool.query(
    `INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,created_at,writer_finished_at,writer_finished_order,cleaned_at)
    VALUES($1,$2,$3,$4,7,$5,CASE WHEN $6 THEN $5::timestamptz ELSE NULL END,CASE WHEN $6 THEN nextval('storage_write_order') ELSE NULL END,CASE WHEN $7 THEN $5::timestamptz ELSE NULL END)`,
    [
      randomUUID(),
      asset,
      tenant,
      secret,
      created,
      state !== "unknown",
      state === "cleaned",
    ],
  );
}
async function multipart(age: number, dueIn: number | string) {
  // The report round-trips its transaction timestamp through a JS Date.
  // Match its precision even when both transactions start in the same millisecond.
  await pool.query(
    `INSERT INTO upload_multipart_cleanup(upload_id,s3_id,first_seen_at,next_check_at)
    SELECT $1,$2,observed-$3::int*interval '1 second',
      CASE WHEN $4='-infinity' THEN '-infinity'::timestamptz ELSE observed+$4::int*interval '1 second' END
    FROM (SELECT date_trunc('milliseconds', now()) AS observed) AS fixture`,
    [upload, secret + randomUUID(), age, String(dueIn)],
  );
}
it("observes empty ledgers as zero counts with absent ages and keeps inventory independent", async () => {
  const r = await report();
  expect(r).toMatchObject({
    storage_recovery: {
      collection_status: "complete",
      scope: "durable_storage_receipts",
      write_receipts: { unknown: "0", finished: "0", cleaned: "0" },
      oldest_unknown_write_seconds: null,
      multipart_ids: "0",
      multipart_due_ids: "0",
      oldest_multipart_due_seconds: null,
    },
  });
  const text = formatOperationsMetrics(r);
  expect(text).toContain(
    'orilla_storage_recovery_write_receipts{state="unknown"} 0\n',
  );
  expect(text).not.toContain(
    "orilla_storage_recovery_oldest_unknown_write_seconds ",
  );
  expect(text).not.toContain(
    "orilla_storage_recovery_oldest_multipart_due_seconds ",
  );
  expect(text).toContain("orilla_operations_collection_success 1\n");
});
it("partitions receipt states and exposes uncertainty without treating finished retained files as overdue", async () => {
  await receipt("unknown", 600);
  await receipt("unknown", 300);
  await receipt("finished", 90000);
  await receipt("cleaned", 90000);
  const r = await report(),
    value = r.storage_recovery!;
  expect(value).toMatchObject({
    write_receipts: { unknown: "2", finished: "1", cleaned: "1" },
  });
  if (value.collection_status !== "complete")
    throw Error("Expected recovery observation");
  expect(value.oldest_unknown_write_seconds).toBeGreaterThanOrEqual(600);
  expect(value.oldest_unknown_write_seconds).toBeLessThan(610);
  const text = formatOperationsMetrics(r);
  expect(text).toContain(
    'orilla_storage_recovery_write_receipts{state="finished"} 1\n',
  );
  expect(text).not.toContain(secret);
});
it("separates future checks and bounds initial negative-infinity scheduling by first observation", async () => {
  await multipart(1200, -600);
  await multipart(900, "-infinity");
  await multipart(86400, 600);
  const value = (await report()).storage_recovery!;
  expect(value).toMatchObject({ multipart_ids: "3", multipart_due_ids: "2" });
  if (value.collection_status !== "complete")
    throw Error("Expected recovery observation");
  expect(value.oldest_multipart_due_seconds).toBeGreaterThanOrEqual(900);
  expect(value.oldest_multipart_due_seconds).toBeLessThan(910);
});
it("clamps future creation clocks to observed zero age without inventing absent observations", async () => {
  await receipt("unknown", -3600);
  await multipart(-3600, "-infinity");
  expect((await report()).storage_recovery).toMatchObject({
    oldest_unknown_write_seconds: 0,
    oldest_multipart_due_seconds: 0,
  });
});
it("retains orphaned uncertainty in aggregate observations after environment removal", async () => {
  await receipt("unknown", 700);
  await pool.query(
    "DELETE FROM upload_multipart_cleanup; DELETE FROM uploads; DELETE FROM asset_storage_state; DELETE FROM assets; DELETE FROM tenants",
  );
  expect((await report()).storage_recovery).toMatchObject({
    write_receipts: { unknown: "1", finished: "0", cleaned: "0" },
  });
});
it("uses column-only grants and cannot read storage identities, sizes or mutate receipts", async () => {
  await receipt("unknown");
  await multipart(600, -300);
  expect((await report()).storage_recovery?.collection_status).toBe("complete");
  for (const sql of [
    "SELECT object_key,tenant_id FROM storage_write_intents",
    "SELECT bytes FROM storage_write_intents",
    "SELECT s3_id,upload_id FROM upload_multipart_cleanup",
    "DELETE FROM storage_write_intents",
  ])
    await expect(observer.query(sql)).rejects.toMatchObject({ code: "42501" });
  const text = JSON.stringify(await report());
  expect(text).not.toContain(secret);
  expect(text).not.toContain(asset);
  expect(text).not.toContain(tenant);
});
it("isolates denied recovery access from valid queue and inventory observations", async () => {
  await pool.query(
    `REVOKE SELECT(created_at) ON storage_write_intents FROM "${role}"`,
  );
  try {
    const r = await report();
    expect(r.queues).toHaveLength(13);
    expect(r.storage.collection_status).toBe("complete");
    expect(r.storage_recovery).toEqual({
      collection_status: "unavailable",
      reason: "ACCESS_DENIED",
    });
    const text = formatOperationsMetrics(r);
    expect(text).toContain("orilla_operations_collection_success 1\n");
    expect(text).toContain("orilla_storage_recovery_collection_success 0\n");
    expect(text).not.toContain("orilla_storage_recovery_write_receipts{");
  } finally {
    await pool.query(
      `GRANT SELECT(created_at) ON storage_write_intents TO "${role}"`,
    );
  }
});
it("rolls back only the recovery savepoint when its table is locked", async () => {
  const lock = await pool.connect();
  try {
    await lock.query(
      "BEGIN; LOCK TABLE upload_multipart_cleanup IN ACCESS EXCLUSIVE MODE",
    );
    const r = await report();
    expect(r.storage_recovery).toEqual({
      collection_status: "unavailable",
      reason: "OBSERVATION_BUSY",
    });
    expect(r.queues).toHaveLength(13);
    expect(r.storage.collection_status).toBe("complete");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
});
it("omits partial recovery samples when a count contains unsafe reflected content", async () => {
  const r = await report();
  Object.assign(r.storage_recovery!, {
    multipart_ids: 'SECRET\nunsafe{key="raw"} 1',
  });
  const text = formatOperationsMetrics(r);
  expect(text).toContain("orilla_storage_recovery_collection_success 0\n");
  expect(text).toContain("orilla_operations_collection_success 1\n");
  expect(text).not.toContain("SECRET");
  expect(text).not.toContain("orilla_storage_recovery_write_receipts{");
});
