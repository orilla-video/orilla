import { beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  hashPassword,
  verifyPassword,
} from "../packages/core/identity/passwords.js";

const execute = promisify(execFile);
let database: string,
  db: pg.Pool,
  environment: Record<string, string>,
  created = false;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
beforeEach(async () => {
  database = "deployment_fixture_" + randomUUID().replaceAll("-", "");
  created = false;
  await pool.query(`CREATE DATABASE "${database}"`);
  created = true;
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  db = new pg.Pool({ connectionString: url.href, max: 2 });
  await db.query(await readFile("packages/core/schema.sql", "utf8"));
  environment = {
    ...process.env,
    DATABASE_URL: url.href,
    BOOTSTRAP_EMAIL: randomUUID() + "@bootstrap.example.test",
    BOOTSTRAP_PASSWORD: randomBytes(24).toString("base64url"),
    BOOTSTRAP_ENVIRONMENT_ID: randomUUID(),
    BOOTSTRAP_TOKEN_ID: randomUUID(),
    BOOTSTRAP_TOKEN_SECRET: randomBytes(32).toString("base64url"),
    BOOTSTRAP_API_KEY: "vp_" + randomBytes(32).toString("base64url"),
  };
});
afterEach(async () => {
  await db?.end();
  if (created) await pool.query(`DROP DATABASE "${database}" WITH (FORCE)`);
});
afterAll(async () => {
  await pool.end();
});
async function initialize() {
  const result = await execute(
    process.execPath,
    ["--import", "tsx", "scripts/bootstrap-production.ts"],
    { env: environment, timeout: 15000 },
  );
  for (const key of [
    "BOOTSTRAP_PASSWORD",
    "BOOTSTRAP_TOKEN_SECRET",
    "BOOTSTRAP_API_KEY",
  ]) {
    if ((result.stdout + result.stderr).includes(environment[key]))
      throw new Error("Bootstrap leaked a secret.");
  }
  return result;
}
async function counts() {
  return (
    await db.query(`SELECT
    (SELECT count(*)::int FROM tenants) AS tenants,
    (SELECT count(*)::int FROM organizations) AS organizations,
    (SELECT count(*)::int FROM dashboard_users) AS users,
    (SELECT count(*)::int FROM memberships) AS memberships,
    (SELECT count(*)::int FROM api_keys) AS keys,
    (SELECT count(*)::int FROM access_tokens) AS tokens`)
  ).rows[0];
}

it("initializes a usable admin once and respects later password changes, revocations and deletion", async () => {
  await initialize();
  expect(await counts()).toEqual({
    tenants: 1,
    organizations: 1,
    users: 1,
    memberships: 1,
    keys: 1,
    tokens: 1,
  });
  const user = (
    await db.query("SELECT * FROM dashboard_users WHERE email=$1", [
      environment.BOOTSTRAP_EMAIL,
    ])
  ).rows[0];
  expect(
    await verifyPassword(environment.BOOTSTRAP_PASSWORD, user.password_hash),
  ).toBe(true);
  expect(
    (await db.query("SELECT role FROM memberships WHERE user_id=$1", [user.id]))
      .rows[0].role,
  ).toBe("admin");
  expect(
    (
      await db.query(
        "SELECT 1 FROM access_tokens WHERE id=$1 AND tenant_id=$2 AND secret_hash=$3 AND 'data:write'=ANY(scopes)",
        [
          environment.BOOTSTRAP_TOKEN_ID,
          environment.BOOTSTRAP_ENVIRONMENT_ID,
          hash(environment.BOOTSTRAP_TOKEN_SECRET),
        ],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await db.query(
        "SELECT 1 FROM api_keys WHERE tenant_id=$1 AND key_hash=$2",
        [
          environment.BOOTSTRAP_ENVIRONMENT_ID,
          hash(environment.BOOTSTRAP_API_KEY),
        ],
      )
    ).rowCount,
  ).toBe(1);
  const changed = await hashPassword("changed fixture password");
  await db.query("UPDATE dashboard_users SET password_hash=$1 WHERE id=$2", [
    changed,
    user.id,
  ]);
  await db.query("DELETE FROM access_tokens");
  await db.query("DELETE FROM api_keys");
  await db.query("UPDATE memberships SET role='viewer'");
  await initialize();
  expect(
    (
      await db.query(
        "SELECT password_hash=$1 AS preserved FROM dashboard_users WHERE id=$2",
        [changed, user.id],
      )
    ).rows[0].preserved,
  ).toBe(true);
  expect(
    (await db.query("SELECT role FROM memberships WHERE user_id=$1", [user.id]))
      .rows[0].role,
  ).toBe("viewer");
  expect(await counts()).toEqual({
    tenants: 1,
    organizations: 1,
    users: 1,
    memberships: 1,
    keys: 0,
    tokens: 0,
  });
  await db.query("DELETE FROM dashboard_users WHERE id=$1", [user.id]);
  await initialize();
  expect(await counts()).toEqual({
    tenants: 1,
    organizations: 1,
    users: 0,
    memberships: 0,
    keys: 0,
    tokens: 0,
  });
});

it("refuses an existing account without granting memberships or changing its password", async () => {
  const passwordHash = await hashPassword("existing fixture password");
  await db.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Existing',$3)",
    [randomUUID(), environment.BOOTSTRAP_EMAIL, passwordHash],
  );
  await expect(initialize()).rejects.toThrow(/already exists/);
  expect(await counts()).toEqual({
    tenants: 0,
    organizations: 0,
    users: 1,
    memberships: 0,
    keys: 0,
    tokens: 0,
  });
  expect(
    (
      await db.query(
        "SELECT password_hash=$1 AS preserved FROM dashboard_users",
        [passwordHash],
      )
    ).rows[0].preserved,
  ).toBe(true);
});

it("rolls back the whole initialization if token publication fails", async () => {
  await db.query(
    "CREATE FUNCTION reject_fixture_token() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture token failure'; END $$; CREATE TRIGGER reject_fixture_token BEFORE INSERT ON access_tokens FOR EACH ROW EXECUTE FUNCTION reject_fixture_token()",
  );
  await expect(initialize()).rejects.toThrow(/Bootstrap initialization failed/);
  expect(await counts()).toEqual({
    tenants: 0,
    organizations: 0,
    users: 0,
    memberships: 0,
    keys: 0,
    tokens: 0,
  });
  await db.query("DROP TRIGGER reject_fixture_token ON access_tokens");
  await initialize();
  expect(await counts()).toEqual({
    tenants: 1,
    organizations: 1,
    users: 1,
    memberships: 1,
    keys: 1,
    tokens: 1,
  });
});

it("rejects an initial password longer than the login contract before creating accounts", async () => {
  environment.BOOTSTRAP_PASSWORD = "fixture-password-".repeat(20);
  await expect(initialize()).rejects.toThrow(/Invalid BOOTSTRAP_PASSWORD/);
  expect(await counts()).toEqual({
    tenants: 0,
    organizations: 0,
    users: 0,
    memberships: 0,
    keys: 0,
    tokens: 0,
  });
});
