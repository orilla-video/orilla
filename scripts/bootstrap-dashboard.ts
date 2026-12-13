import { randomUUID, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { hashPassword } from "../packages/core/identity/passwords.js";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
const workspace = JSON.parse(
  await readFile(".local/current-workspace.json", "utf8"),
);
const email = process.env.DASHBOARD_EMAIL ?? "admin@orilla.local";
const id = randomUUID(),
  password = randomBytes(24).toString("base64url"),
  hash = await hashPassword(password);
try {
  const created = await transaction(async (db) => {
    await db.query(
      "INSERT INTO organizations(id,name) SELECT id,name FROM tenants WHERE id=$1 ON CONFLICT DO NOTHING",
      [workspace.tenantId],
    );
    await db.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$1,'Primary') ON CONFLICT DO NOTHING",
      [workspace.tenantId],
    );
    const user = await db.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING RETURNING id",
      [id, email.toLowerCase(), "Administrator", hash],
    );
    if (!user.rowCount) return false;
    await db.query(
      "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
      [workspace.tenantId, id],
    );
    return true;
  });
  if (created) {
    await writeFile(
      ".local/dashboard-admin.json",
      JSON.stringify(
        { email: email.toLowerCase(), password, userId: id },
        null,
        2,
      ) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    console.log(
      "Administrator created. Private credentials saved in .local/dashboard-admin.json",
    );
  } else
    console.log(
      "This email already exists. Its password and permissions are preserved.",
    );
} finally {
  await pool.end();
}
