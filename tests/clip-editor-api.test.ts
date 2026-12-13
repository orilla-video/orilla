import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp(),
  tenant = randomUUID(),
  other = randomUUID(),
  org = randomUUID(),
  viewer = randomUUID();
const key = randomBytes(24).toString("hex"),
  hash = (value: string) => createHash("sha256").update(value).digest("hex");
const headers = { authorization: "Bearer " + key },
  session = randomBytes(32).toString("base64url"),
  csrf = randomBytes(32).toString("base64url");
let reader: Record<string, string>;
beforeAll(async () => {
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Clip editor",
  ]);
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Clip editor",
    ]);
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    hash(key),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [tenant, org, "Local"],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [viewer, viewer + "@example.test", "Reader", "unused"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, viewer],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [hash(session), viewer, hash(csrf)],
  );
  reader = {
    cookie: "orilla_session=" + session,
    "x-csrf-token": csrf,
    origin: config.webOrigin,
    "x-environment-id": tenant,
  };
});
afterAll(async () => {
  await app.close();
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      [tenant, other],
    ])
  ).rows.map((r) => r.id);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM environments WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [viewer]);
  await pool.end();
});
async function source(env = tenant) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,compat_settings) VALUES($1,$2,$3,'Original','source.mp4','ready',$4,1,5,$5)`,
    [
      id,
      env,
      randomUUID(),
      `assets/${id}/source`,
      JSON.stringify({
        max_resolution_tier: "2160p",
        meta: { title: "Original" },
      }),
    ],
  );
  return id;
}
const payload = { title: "Mi clip", start_time: 0.2, end_time: 0.7 };
const post = (
  id: string,
  k: string,
  body: Record<string, unknown> = payload,
  auth: Record<string, string> = headers,
) =>
  app.inject({
    method: "POST",
    url: `/v1/assets/${id}/clips`,
    headers: { ...auth, "idempotency-key": k },
    payload: body,
  });
it("concurrent retries create one private clip with native DTO and preserved resolution tier", async () => {
  const id = await source(),
    k = randomUUID(),
    responses = await Promise.all([post(id, k), post(id, k), post(id, k)]);
  for (const response of responses)
    expect(response.statusCode, response.body).toBe(201);
  const child = responses[0].json();
  expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
  expect(child.title).toBe("Mi clip");
  expect(child.status).toBe("processing");
  expect(child.source_asset_id).toBe(id);
  expect(child.max_resolution_tier).toBe("2160p");
  expect(JSON.stringify(child)).not.toMatch(/source_key|clip_spec|source_text/);
  expect(
    (
      await pool.query("SELECT id FROM playback_ids WHERE asset_id=$1", [
        child.id,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await pool.query("SELECT id FROM job_outbox WHERE asset_id=$1", [
        child.id,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT id FROM webhook_events WHERE type='video.asset.created' AND payload->'data'->>'id'=$1",
        [child.id],
      )
    ).rowCount,
  ).toBe(1);
  expect((await post(id, k, { ...payload, end_time: 1 })).statusCode).toBe(409);
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [id]);
  expect((await post(id, k)).json().id).toBe(child.id);
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
    child.id,
  ]);
  expect((await post(id, k)).statusCode).toBe(410);
});
it("enforces writer, tenant and request validation before creating a clip", async () => {
  const id = await source(),
    foreign = await source(other);
  expect((await post(id, randomUUID(), payload, reader)).statusCode).toBe(403);
  expect((await post(foreign, randomUUID())).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/assets/${id}/clips`,
        headers,
        payload,
      })
    ).statusCode,
  ).toBe(400);
  for (const [k, body] of [
    ["invalid", payload],
    [randomUUID(), { ...payload, title: "" }],
    [randomUUID(), { ...payload, title: "x".repeat(513) }],
    [randomUUID(), { ...payload, start_time: -1 }],
    [randomUUID(), { ...payload, end_time: 0.3 }],
    [randomUUID(), { ...payload, end_time: 6 }],
  ] as const)
    expect((await post(id, k, body)).statusCode).toBe(400);
  expect(
    (await pool.query("SELECT id FROM assets WHERE source_asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
it("rejects coerced bounds instead of accidentally creating a full-length clip", async () => {
  const id = await source();
  for (const value of [null, false, true, " ", "0", "5", [0], [5]])
    for (const field of ["start_time", "end_time"]) {
      const response = await post(id, randomUUID(), {
        title: "Invalid bounds",
        start_time: 0,
        end_time: 5,
        [field]: value,
      });
      expect(
        response.statusCode,
        `${field}=${JSON.stringify(value)}: ${response.body}`,
      ).toBe(400);
    }
  expect(
    (await pool.query("SELECT id FROM assets WHERE source_asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
it("gives English recovery guidance when source captions are pending", async () => {
  const id = await source();
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,source_url) VALUES($1,$2,'subtitles','es','Pendientes','https://example.test/captions.vtt')",
    [randomUUID(), id],
  );
  const response = await post(id, randomUUID());
  expect(response.statusCode).toBe(409);
  expect(response.json().message).toMatch(/Wait.*tracks.*ready/);
  expect(
    (await pool.query("SELECT id FROM assets WHERE source_asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
