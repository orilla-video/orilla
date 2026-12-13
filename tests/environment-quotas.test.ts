import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import { config } from "../packages/core/infrastructure/config.js";

const app = await buildApp();
const environments: string[] = [],
  users: string[] = [],
  organizations: string[] = [];
let tenant: string, other: string, org: string;
const sessions: Record<string, { cookie: string; csrf: string }> = {};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const route = () => `/dashboard/environments/${tenant}/quotas`;
const headers = (role = "admin") => ({
  ...sessions[role],
  cookie: sessions[role].cookie,
  "x-csrf-token": sessions[role].csrf,
  origin: config.webOrigin,
});

async function video(
  owner = tenant,
  status = "uploading",
  id = randomUUID(),
  db: Pick<typeof pool, "query"> = pool,
) {
  await db.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Quota fixture','source.mp4',$4,$5,1)",
    [id, owner, randomUUID(), status, `quota/${id}`],
  );
  return id;
}
async function direct(owner = tenant, reserved = randomUUID(), expires = 3600) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,token_hash,cors_origin,settings,timeout,expires_at) VALUES($1,$2,$3,'fixture','https://example.test','{}',3600,now()+$4::int*interval '1 second')",
    [id, owner, reserved, expires],
  );
  return { id, reserved };
}
async function limits(maxAssets: number | null, maxIngests: number | null) {
  await pool.query(
    "UPDATE environment_quotas SET max_assets=$2,max_active_ingests=$3 WHERE tenant_id=$1",
    [tenant, maxAssets, maxIngests],
  );
}
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  other = randomUUID();
  org = randomUUID();
  organizations.push(org);
  environments.push(tenant, other);
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Quota tests')",
    [org],
  );
  for (const id of [tenant, other]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,'Quota tests')", [
      id,
    ]);
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Quota tests')",
      [id, org],
    );
  }
  for (const role of ["admin", "viewer", "outsider"]) {
    const id = randomUUID(),
      token = randomBytes(32).toString("base64url"),
      csrf = randomUUID();
    users.push(id);
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,'unused')",
      [id, id + "@example.test", role],
    );
    if (role !== "outsider")
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
        [org, id, role],
      );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(token), id, digest(csrf)],
    );
    sessions[role] = { cookie: "orilla_session=" + token, csrf };
  }
});
afterAll(async () => {
  await app.close();
  await pool.query(
    "DELETE FROM direct_uploads WHERE tenant_id=ANY($1::uuid[])",
    [environments],
  );
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[]))`,
      [environments],
    );
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    environments,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    environments,
  ]);
  await pool.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [
    organizations,
  ]);
  await pool.query("DELETE FROM dashboard_users WHERE id=ANY($1::uuid[])", [
    users,
  ]);
  await pool.end();
});

it("defaults to unlimited and isolates environments", async () => {
  await video();
  await video();
  await limits(2, 2);
  await expect(video()).rejects.toMatchObject({ code: "P7501" });
  await expect(video(other)).resolves.toBeTypeOf("string");
});
it("admits only one concurrent creation for the final retained-video slot", async () => {
  await limits(1, null);
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () => video()),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(7);
  for (const result of results)
    if (result.status === "rejected") expect(result.reason.code).toBe("P7501");
  expect(
    (
      await pool.query("SELECT count(*) FROM assets WHERE tenant_id=$1", [
        tenant,
      ])
    ).rows[0].count,
  ).toBe("1");
});
it("serializes mixed direct and native admissions against the same last place", async () => {
  await limits(1, 1);
  const results = await Promise.allSettled([
    direct(),
    video(),
    direct(),
    video(),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  for (const result of results)
    if (result.status === "rejected") expect(result.reason.code).toBe("P7501");
});
it("counts direct reservations once across conversion and frees cancelled or expired reservations", async () => {
  await limits(1, 1);
  const upload = await direct();
  await expect(video()).rejects.toMatchObject({ code: "P7501" });
  await video(tenant, "processing", upload.reserved);
  await pool.query(
    "UPDATE direct_uploads SET status='asset_created',asset_id=reserved_asset_id WHERE id=$1",
    [upload.id],
  );
  await expect(direct()).rejects.toMatchObject({ code: "P7501" });
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
    upload.reserved,
  ]);
  const next = await direct();
  await pool.query("UPDATE direct_uploads SET status='cancelled' WHERE id=$1", [
    next.id,
  ]);
  const expired = await direct();
  await pool.query(
    "UPDATE direct_uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
    [expired.id],
  );
  await expect(video()).resolves.toBeTypeOf("string");
});
it("honors an existing direct reservation when limits are lowered before completion", async () => {
  await limits(1, 1);
  const upload = await direct();
  await limits(0, 0);
  await expect(video(tenant, "processing", upload.reserved)).resolves.toBe(
    upload.reserved,
  );
  await expect(video()).rejects.toMatchObject({ code: "P7501" });
});
it("serializes conversion across reservation expiry with the next admission", async () => {
  await limits(1, 1);
  const upload = await direct();
  await pool.query(
    "UPDATE direct_uploads SET expires_at=clock_timestamp()+interval '500 milliseconds' WHERE id=$1",
    [upload.id],
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await video(tenant, "processing", upload.reserved, client);
    await client.query("SELECT pg_sleep(0.6)");
    const challenger = video().then(
      () => "admitted",
      (error: { code: string }) => error.code,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await client.query("COMMIT");
    expect(await challenger).toBe("P7501");
    expect(
      (await pool.query("SELECT * FROM environment_quota_usage($1)", [tenant]))
        .rows[0],
    ).toEqual({ retained_assets: "1", active_ingests: "1" });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
it("releases active admission on ready and enforces retries without interrupting existing work", async () => {
  await limits(null, 1);
  const first = await video();
  await expect(video()).rejects.toMatchObject({ code: "P7502" });
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [first]);
  const second = await video();
  await expect(
    pool.query("UPDATE assets SET status='processing' WHERE id=$1", [first]),
  ).rejects.toMatchObject({ code: "P7502" });
  await limits(0, 0);
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [second]);
  await pool.query("UPDATE assets SET title='Still usable' WHERE id=$1", [
    first,
  ]);
  expect(
    (await pool.query("SELECT title FROM assets WHERE id=$1", [first])).rows[0]
      .title,
  ).toBe("Still usable");
});
it("retains a deleting video's slot until physical cleanup marks it deleted", async () => {
  await limits(1, null);
  const id = await video();
  await pool.query("UPDATE assets SET status='deleting' WHERE id=$1", [id]);
  await expect(video()).rejects.toMatchObject({ code: "P7501" });
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [id]);
  await expect(video()).resolves.toBeTypeOf("string");
});
it("exposes counts and lets only admins change limits with CSRF protection", async () => {
  const save = await app.inject({
    method: "PUT",
    url: route(),
    headers: headers(),
    payload: { max_assets: 3, max_active_ingests: 1 },
  });
  expect(save.statusCode, save.body).toBe(200);
  await direct();
  const read = await app.inject({ url: route(), headers: headers("viewer") });
  expect(read.json().data).toMatchObject({
    max_assets: 3,
    max_active_ingests: 1,
    retained_assets: 1,
    active_ingests: 1,
  });
  const unlimited = await app.inject({
    method: "PUT",
    url: route(),
    headers: headers(),
    payload: { max_assets: null, max_active_ingests: null },
  });
  expect(unlimited.json().data).toMatchObject({
    max_assets: null,
    max_active_ingests: null,
  });
  for (const role of ["viewer", "outsider"]) {
    const denied = await app.inject({
      method: "PUT",
      url: route(),
      headers: headers(role),
      payload: { max_assets: null, max_active_ingests: null },
    });
    expect([403, 404]).toContain(denied.statusCode);
  }
  expect(
    (
      await app.inject({
        method: "PUT",
        url: route(),
        headers: { cookie: sessions.admin.cookie, origin: config.webOrigin },
        payload: { max_assets: null, max_active_ingests: null },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: route(),
        headers: headers(),
        payload: { max_assets: -1, max_active_ingests: 1 },
      })
    ).statusCode,
  ).toBe(400);
});

it("returns a quota error through imports and preserves an admitted idempotent replay", async () => {
  await limits(1, 1);
  const key = randomUUID();
  const request = {
    method: "POST" as const,
    url: "/v1/assets/import",
    headers: {
      ...headers(),
      "x-environment-id": tenant,
      "idempotency-key": key,
    },
    payload: { url: "https://example.test/source.mp4" },
  };
  const first = await app.inject(request);
  expect(first.statusCode, first.body).toBe(201);
  const replay = await app.inject(request);
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json().id).toBe(first.json().id);
  const rejected = await app.inject({
    ...request,
    headers: { ...request.headers, "idempotency-key": randomUUID() },
  });
  expect(rejected.statusCode, rejected.body).toBe(409);
  expect(rejected.json().code).toBe("ENVIRONMENT_VIDEO_LIMIT");
});
