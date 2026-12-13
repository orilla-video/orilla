import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { config } from "../packages/core/infrastructure/config.js";
import { inspectStorageOperations } from "../packages/core/infrastructure/storage-operations.js";
import { inspectOperations } from "../packages/core/infrastructure/operations-report.js";
import { videoWorkerQueues } from "../packages/core/infrastructure/queue-names.js";
const name = "storageops_" + randomUUID().replaceAll("-", "");
const role = "storageopsread_" + randomUUID().replaceAll("-", "");
const admin = new pg.Pool({ connectionString: config.databaseUrl });
let pool: pg.Pool, observer: pg.Pool, boss: PgBoss, tenant: string;
const instant = new Date("2026-10-17T12:00:00Z");
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${name}"`);
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + name;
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
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'PRIVATE_STORAGE')",
    [tenant],
  );
});
afterAll(async () => {
  await observer?.end();
  await boss?.stop();
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
});
async function sample({
  status = "complete",
  bytes = "10" as string | null,
  age = 60 as number | null,
  generation = 1,
  measured = 1 as number | null,
  enabled = true,
} = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title,status,bytes,object_count,measured_generation,measured_started_at,measured_finished_at,next_scan_at)
 VALUES($1,$2,$3,'PRIVATE_STORAGE',$4,$5,2,$6,$7::timestamptz-interval '1 second',$7,CASE WHEN $8 THEN $9::timestamptz ELSE 'infinity'::timestamptz END)`,
    [
      id,
      tenant,
      generation,
      status,
      bytes,
      measured,
      age === null ? null : new Date(instant.getTime() - age * 1000),
      enabled,
      instant,
    ],
  );
  return id;
}
async function inspect() {
  const db = await observer.connect();
  try {
    await db.query("BEGIN READ ONLY");
    const result = await inspectStorageOperations(db, instant);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
it("exposes unknown rather than zero bytes for empty or unmeasured inventory", async () => {
  let result = await inspect();
  expect(result).toMatchObject({
    collection_status: "complete",
    tracked_assets: "0",
    known_bytes: null,
    fresh_bytes: null,
    oldest_measurement_seconds: null,
  });
  await sample({
    status: "pending",
    bytes: null,
    measured: null,
    age: null,
  });
  result = await inspect();
  expect(result).toMatchObject({
    tracked_assets: "1",
    unknown_assets: "1",
    measured_assets: "0",
    known_bytes: null,
    fresh_bytes: null,
  });
});
it("counts observed zero bytes as a measured fresh inventory", async () => {
  await sample({ bytes: "0" });
  expect(await inspect()).toMatchObject({
    measured_assets: "1",
    fresh_assets: "1",
    known_bytes: "0",
    fresh_bytes: "0",
    unknown_assets: "0",
  });
});
it.each(["pending", "scanning", "partial", "error"])(
  "preserves last known bytes while %s is stale",
  async (status) => {
    await sample({ status });
    expect(await inspect()).toMatchObject({
      known_bytes: "10",
      fresh_bytes: null,
      measured_assets: "1",
      stale_assets: "1",
      fresh_assets: "0",
    });
  },
);
it("matches the existing twenty-minute freshness boundary and generation fence", async () => {
  await sample({ age: 1200 });
  await sample({ age: 1201 });
  await sample({ generation: 2, measured: 1 });
  expect(await inspect()).toMatchObject({
    tracked_assets: "3",
    fresh_assets: "1",
    stale_assets: "2",
    known_bytes: "30",
    fresh_bytes: "10",
    oldest_measurement_seconds: 1201,
  });
});
it("does not treat disabled historical rows as current physical inventory", async () => {
  await sample({ bytes: "999", enabled: false, status: "error" });
  await sample({ bytes: "7" });
  expect(await inspect()).toMatchObject({
    inactive_records: "1",
    tracked_assets: "1",
    known_bytes: "7",
    error_assets: "0",
  });
});
it("sums decimal bytes exactly without rounding and exposes fixed scan status counts", async () => {
  await sample({ bytes: "9007199254740993" });
  await sample({ bytes: "4", status: "partial" });
  expect(await inspect()).toMatchObject({
    known_bytes: "9007199254740997",
    fresh_bytes: "9007199254740993",
    error_assets: "1",
    statuses: {
      pending: "0",
      scanning: "0",
      complete: "1",
      partial: "1",
      error: "0",
    },
  });
});
it("queries aggregate-only with a column-limited role that cannot read inventory identity", async () => {
  await sample();
  expect((await inspect()).collection_status).toBe("complete");
  await expect(
    observer.query("SELECT title,tenant_id FROM video_storage_usage"),
  ).rejects.toMatchObject({ code: "42501" });
  expect(JSON.stringify(await inspect())).not.toContain("PRIVATE_STORAGE");
});
it("preserves completed queue observations when storage access is unavailable", async () => {
  await pool.query(
    `REVOKE SELECT(status) ON video_storage_usage FROM "${role}"`,
  );
  try {
    const db = await observer.connect();
    try {
      const report = await inspectOperations(db);
      expect(report.collection_status).toBe("complete");
      if (report.collection_status !== "complete")
        throw Error("Expected queue observations");
      expect(report.queues).toHaveLength(13);
      expect(report.storage).toEqual({
        collection_status: "unavailable",
        reason: "ACCESS_DENIED",
      });
      expect(report.signals).toContainEqual({
        code: "STORAGE_OBSERVATION_UNAVAILABLE",
      });
    } finally {
      db.release();
    }
  } finally {
    await pool.query(
      `GRANT SELECT(status) ON video_storage_usage TO "${role}"`,
    );
  }
});
it("storage lock failure rolls back only its savepoint and keeps the read-only transaction usable", async () => {
  const locker = await pool.connect();
  try {
    await locker.query(
      "BEGIN; LOCK TABLE video_storage_usage IN ACCESS EXCLUSIVE MODE",
    );
    const db = await observer.connect();
    try {
      await db.query("BEGIN READ ONLY; SET LOCAL lock_timeout='25ms'");
      expect(await inspectStorageOperations(db, instant)).toEqual({
        collection_status: "unavailable",
        reason: "OBSERVATION_BUSY",
      });
      expect(
        (
          await db.query(
            "SELECT current_setting('transaction_read_only') AS ro",
          )
        ).rows[0].ro,
      ).toBe("on");
      await db.query("COMMIT");
    } finally {
      db.release();
    }
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
});
