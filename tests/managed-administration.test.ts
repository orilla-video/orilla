import { beforeAll, afterAll, expect, it } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { buildApp } from "../apps/api/src/app.js";
const settings = config as typeof config & { administrationMode?: string };
const app = await buildApp();
const user = randomUUID(),
  org = randomUUID(),
  env = randomUUID();
const token = randomBytes(32).toString("base64url"),
  csrf = randomUUID();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const headers = {
  cookie: `orilla_session=${token}`,
  "x-csrf-token": csrf,
  origin: config.webOrigin,
};
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Operator','unused')",
    [user, `${user}@test.invalid`],
  );
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Managed test')",
    [org],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
    [org, user],
  );
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,'Managed test')", [
    env,
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Primary')",
    [env, org],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [hash(token), user, hash(csrf)],
  );
});
afterAll(async () => {
  settings.administrationMode = "standalone";
  await app.close();
  await pool.query(
    "DELETE FROM tenants WHERE id IN(SELECT id FROM environments WHERE organization_id IN(SELECT organization_id FROM memberships WHERE user_id=$1))",
    [user],
  );
  await pool.query(
    "DELETE FROM organizations WHERE id IN(SELECT organization_id FROM memberships WHERE user_id=$1)",
    [user],
  );
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  await pool.end();
});
it("standalone retains organization, environment and quota administration", async () => {
  settings.administrationMode = "standalone";
  const a = await app.inject({
    method: "POST",
    url: "/dashboard/organizations",
    headers,
    payload: { name: "Independent" },
  });
  expect(a.statusCode).toBe(201);
  const b = await app.inject({
    method: "POST",
    url: `/dashboard/organizations/${org}/environments`,
    headers,
    payload: { name: "Second" },
  });
  expect(b.statusCode).toBe(201);
  const c = await app.inject({
    method: "PUT",
    url: `/dashboard/environments/${env}/quotas`,
    headers,
    payload: { max_assets: 20, max_active_ingests: 1 },
  });
  expect(c.statusCode).toBe(200);
});
it("managed administrators cannot provision through tenant routes or forge standalone headers", async () => {
  settings.administrationMode = "managed";
  for (const [url, payload] of [
    ["/dashboard/organizations", { name: "Bypass" }],
    [`/dashboard/organizations/${org}/environments`, { name: "Bypass" }],
  ] as const) {
    const r = await app.inject({
      method: "POST",
      url,
      headers: { ...headers, "x-orilla-mode": "standalone" },
      payload,
    });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("MANAGED_BY_OPERATOR");
  }
});
it("managed quota writes fail while existing reads remain available", async () => {
  settings.administrationMode = "managed";
  const url = `/dashboard/environments/${env}/quotas`;
  expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(
    200,
  );
  const r = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: { max_assets: null, max_active_ingests: null },
  });
  expect(r.statusCode).toBe(403);
  expect(r.json().code).toBe("MANAGED_BY_OPERATOR");
  expect(
    (
      await pool.query(
        "SELECT max_assets FROM environment_quotas WHERE tenant_id=$1",
        [env],
      )
    ).rows[0].max_assets,
  ).toBe(20);
});
it("capabilities are session-authorized and disclose only management permissions", async () => {
  settings.administrationMode = "managed";
  expect(
    (await app.inject({ url: "/dashboard/capabilities" })).statusCode,
  ).toBe(401);
  const r = await app.inject({ url: "/dashboard/capabilities", headers });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({
    mode: "managed",
    canCreateOrganizations: false,
    canCreateEnvironments: false,
    canEditQuotas: false,
  });
});
