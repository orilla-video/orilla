import { randomUUID, createHash } from "node:crypto";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { requireConfig } from "../packages/core/infrastructure/config.js";
import { hashPassword } from "../packages/core/identity/passwords.js";

class BootstrapConflict extends Error {}
function input(name: string, minimum: number, maximum = 512) {
  const value = process.env[name];
  if (
    !value ||
    value.length < minimum ||
    value.length > maximum ||
    /[\r\n\0]/.test(value)
  ) {
    throw new BootstrapConflict(`Invalid ${name}.`);
  }
  return value;
}
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

try {
  requireConfig();
  const email = input("BOOTSTRAP_EMAIL", 3, 254).toLowerCase();
  const password = input("BOOTSTRAP_PASSWORD", 24, 256);
  const environmentId = input("BOOTSTRAP_ENVIRONMENT_ID", 36, 36);
  const tokenId = input("BOOTSTRAP_TOKEN_ID", 16, 128);
  const tokenSecret = input("BOOTSTRAP_TOKEN_SECRET", 24);
  const apiKey = input("BOOTSTRAP_API_KEY", 24);
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      environmentId,
    ) ||
    !/^[A-Za-z0-9_-]+$/.test(tokenId)
  )
    throw new BootstrapConflict("Invalid bootstrap identity.");
  const passwordHash = await hashPassword(password);
  const created = await transaction(async (db) => {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('orilla.production.bootstrap.v1'))",
    );
    // An initialization receipt deliberately survives account/environment deletion.
    // Restarting the deployment must never resurrect deleted access or grants.
    await db.query(`CREATE TABLE IF NOT EXISTS deployment_bootstrap_state (
      initialized boolean PRIMARY KEY DEFAULT true CHECK(initialized),
      version integer NOT NULL CHECK(version=1), environment_id uuid NOT NULL,
      admin_user_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`);
    const marker = (
      await db.query(
        "SELECT version,environment_id FROM deployment_bootstrap_state WHERE initialized=true",
      )
    ).rows[0];
    if (marker) {
      if (marker.version !== 1 || marker.environment_id !== environmentId) {
        throw new BootstrapConflict(
          "Database belongs to a different initialized deployment; restore its private configuration.",
        );
      }
      return false;
    }
    if (
      (await db.query("SELECT 1 FROM dashboard_users WHERE email=$1", [email]))
        .rowCount
    ) {
      throw new BootstrapConflict(
        "This account already exists; initialization cannot grant or reset its access.",
      );
    }
    const userId = randomUUID();
    await db.query(
      "INSERT INTO tenants(id,name) VALUES($1,'My video workspace')",
      [environmentId],
    );
    await db.query(
      "INSERT INTO organizations(id,name) VALUES($1,'My video workspace')",
      [environmentId],
    );
    await db.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$1,'Primary')",
      [environmentId],
    );
    await db.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Administrator',$3)",
      [userId, email, passwordHash],
    );
    await db.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
      [environmentId, userId],
    );
    await db.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      digest(apiKey),
      environmentId,
    ]);
    await db.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [
        tokenId,
        digest(tokenSecret),
        environmentId,
        [
          "video:read",
          "video:write",
          "system:read",
          "system:write",
          "data:read",
          "data:write",
        ],
      ],
    );
    await db.query(
      "INSERT INTO deployment_bootstrap_state(initialized,version,environment_id,admin_user_id) VALUES(true,1,$1,$2)",
      [environmentId, userId],
    );
    return true;
  });
  console.log(
    created
      ? "Initial workspace created; credentials remain in the private deployment directory."
      : "Deployment already initialized; existing accounts and grants preserved.",
  );
} catch (error) {
  console.error(
    error instanceof BootstrapConflict
      ? error.message
      : "Bootstrap initialization failed.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
