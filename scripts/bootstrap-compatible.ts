import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { transaction, pool } from "../packages/core/infrastructure/db.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
const workspace = JSON.parse(
  await readFile(".local/current-workspace.json", "utf8"),
);
const id = randomBytes(18).toString("base64url"),
  secret = randomBytes(32).toString("base64url");
await transaction(async (db) => {
  await db.query(
    "INSERT INTO organizations(id,name) SELECT id,name FROM tenants WHERE id=$1 ON CONFLICT DO NOTHING",
    [workspace.tenantId],
  );
  await db.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$1,'Default') ON CONFLICT DO NOTHING",
    [workspace.tenantId],
  );
  await db.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      id,
      hashSecret(secret),
      workspace.tenantId,
      ["video:read", "video:write", "system:read", "system:write"],
    ],
  );
});
// Separate named file on every invocation; existing credentials remain usable.
const file = `.local/mux-token-${id}.json`;
await writeFile(
  file,
  JSON.stringify(
    { tokenId: id, tokenSecret: secret, environmentId: workspace.tenantId },
    null,
    2,
  ) + "\n",
  { mode: 0o600, flag: "wx" },
);
console.log(`Compatibility API credentials saved privately to ${file}`);
await pool.end();
