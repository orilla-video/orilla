import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
const id = randomUUID();
const key = "vp_" + randomBytes(32).toString("base64url");
await transaction(async (db) => {
  await db.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    id,
    "My video workspace",
  ]);
  await db.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(key).digest("hex"),
    id,
  ]);
});
await mkdir(".local", { recursive: true, mode: 0o700 });
await writeFile(`.local/api-key-${id}.txt`, key + "\n", { mode: 0o600 });
await writeFile(
  ".local/current-workspace.json",
  JSON.stringify({ tenantId: id, keyFile: `.local/api-key-${id}.txt` }),
  { mode: 0o600 },
);
console.log(
  `Workspace created: ${id}. API key saved in .local/api-key-${id}.txt`,
);
await pool.end();
