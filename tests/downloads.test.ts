import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { SignJWT, decodeJwt } from "jose";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { createPlaybackSigner } from "../packages/core/assets/playback.js";
const app = await buildApp(),
  tenant = randomUUID(),
  other = randomUUID(),
  org = randomUUID(),
  viewer = randomUUID();
const key = randomBytes(24).toString("hex"),
  otherKey = randomBytes(24).toString("hex");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const headers = { authorization: "Bearer " + key },
  foreign = { authorization: "Bearer " + otherKey };
const session = randomBytes(32).toString("base64url"),
  csrf = randomBytes(32).toString("base64url");
const assets: string[] = [],
  bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
let reader: Record<string, string>;
beforeAll(async () => {
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
    org,
    "Download fixtures",
  ]);
  for (const [id, k] of [
    [tenant, key],
    [other, otherKey],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Download fixtures",
    ]);
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
      hash(k),
      id,
    ]);
  }
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,$3)",
    [tenant, org, "Downloads"],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)",
    [viewer, viewer + "@example.test", "Reader", "unused fixture hash"],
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
  for (const id of assets) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      assets,
    ]);
  await pool.query("DELETE FROM assets WHERE id=ANY($1::uuid[])", [assets]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM environments WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.query("DELETE FROM dashboard_users WHERE id=$1", [viewer]);
  await pool.end();
});
async function asset() {
  const id = randomUUID();
  assets.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration) VALUES($1,$2,$3,$4,'test.mp4','processing','private/source',1,12)",
    [id, tenant, randomUUID(), 'A \"title\" / video'],
  );
  return id;
}
const path = (id: string) => `/v1/assets/${id}/renditions`;
async function ready(id: string, resolution = "highest") {
  const rid = randomUUID(),
    name = resolution === "audio-only" ? "audio.m4a" : resolution + ".mp4",
    prefix = `assets/${id}/static/${rid}/1/fixture`;
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: prefix + "/" + name,
      Body: bytes,
    }),
  );
  await pool.query(
    "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix,filesize) VALUES($1,$2,$3,$4,'ready',$5,$6)",
    [rid, id, resolution, name, prefix, bytes.length],
  );
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [id]);
  return rid;
}
it("native repeated generation is atomic without publishing the asset or duplicating work", async () => {
  const id = await asset();
  const responses = await Promise.all(
    [1, 2].map(() =>
      app.inject({
        method: "POST",
        url: path(id),
        headers,
        payload: { resolution: "highest" },
      }),
    ),
  );
  for (const r of responses) expect(r.statusCode, r.body).toBe(201);
  const rendition = responses[0].json().data;
  expect(responses[1].json().data.id).toBe(rendition.id);
  expect(rendition).toMatchObject({
    resolution: "highest",
    status: "preparing",
    name: "highest.mp4",
  });
  expect(
    (
      await pool.query(
        "SELECT id FROM rendition_outbox WHERE rendition_id=$1",
        [rendition.id],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (await pool.query("SELECT id FROM playback_ids WHERE asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
  const list = await app.inject({ url: path(id), headers });
  expect(list.json().data).toHaveLength(1);
  expect(list.body).not.toMatch(
    /output_prefix|source_key|processing_token|publicUrl/,
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: path(id),
        headers,
        payload: { resolution: "720p" },
      })
    ).statusCode,
  ).toBe(400);
  for (const method of ["GET", "POST", "DELETE"] as const) {
    const result = await app.inject({
      method,
      url: method === "DELETE" ? path(id) + "/" + rendition.id : path(id),
      headers: foreign,
      ...(method === "POST" ? { payload: { resolution: "audio-only" } } : {}),
    });
    expect(result.statusCode).toBe(404);
  }
});
it("private download streams attachment bytes and ranges, checks audience/expiry/scope and invalidates on delete", async () => {
  const id = await asset(),
    rid = await ready(id);
  const response = await app.inject({
    url: path(id) + "/" + rid + "/download",
    headers,
  });
  expect(response.statusCode, response.body).toBe(200);
  const descriptor = response.json(),
    url = new URL(descriptor.url);
  expect(response.headers["cache-control"]).toContain("no-store");
  expect(descriptor.filename).toMatch(/\.mp4$/);
  expect(descriptor.url).not.toContain(key);
  const claims = decodeJwt(url.searchParams.get("token")!);
  expect(claims.aud).toBe("download");
  expect(Number(claims.exp) - Number(claims.iat)).toBe(900);
  const downloaded = await app.inject(url.pathname + url.search);
  expect(downloaded.statusCode).toBe(200);
  expect(downloaded.rawPayload).toEqual(bytes);
  expect(downloaded.headers["content-disposition"]).toMatch(
    /^attachment; filename="[^"\r\n]+\.mp4"$/,
  );
  expect(downloaded.headers["cache-control"]).toContain("no-store");
  const range = await app.inject({
    url: url.pathname + url.search,
    headers: { range: "bytes=10-19" },
  });
  expect(range.statusCode).toBe(206);
  expect(range.rawPayload).toEqual(bytes.subarray(10, 20));
  expect(range.headers["content-range"]).toBe("bytes 10-19/4096");
  const head = await app.inject({
    method: "HEAD",
    url: url.pathname + url.search,
  });
  expect(head.statusCode).toBe(200);
  expect(head.headers["content-length"]).toBe("4096");
  expect(head.rawPayload.length).toBe(0);
  expect((await app.inject(url.pathname)).statusCode).toBe(401);
  const playback = await createPlaybackSigner(config.signingSecret).sign(
    { assetId: id, tenantId: tenant, playbackId: randomUUID(), generation: 1 },
    300,
  );
  expect(
    (await app.inject(url.pathname + "?token=" + playback)).statusCode,
  ).toBe(401);
  const expired = await new SignJWT({
    ...claims,
    exp: Math.floor(Date.now() / 1000) - 1,
  })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(config.signingSecret));
  expect(
    (await app.inject(url.pathname + "?token=" + expired)).statusCode,
  ).toBe(401);
  expect(
    (await app.inject(url.pathname.replace(rid, randomUUID()) + url.search))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: path(id) + "/" + rid + "/download",
        headers: foreign,
      })
    ).statusCode,
  ).toBe(404);
  await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [id]);
  expect((await app.inject(url.pathname + url.search)).statusCode).toBe(404);
  await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [id]);
  await pool.query("UPDATE static_renditions SET generation=2 WHERE id=$1", [
    rid,
  ]);
  expect((await app.inject(url.pathname + url.search)).statusCode).toBe(404);
  await pool.query("UPDATE static_renditions SET generation=1 WHERE id=$1", [
    rid,
  ]);
  expect(
    (await app.inject({ method: "DELETE", url: path(id) + "/" + rid, headers }))
      .statusCode,
  ).toBe(204);
  expect((await app.inject(url.pathname + url.search)).statusCode).toBe(404);
  const replacement = await ready(id);
  expect(replacement).not.toBe(rid);
  expect((await app.inject(url.pathname + url.search)).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        url: path(id) + "/" + replacement + "/download",
        headers,
      })
    ).statusCode,
  ).toBe(200);
});
it("public download links exist only after explicit sharing and stop on revocation", async () => {
  const id = await asset(),
    rid = await ready(id, "audio-only");
  expect(
    (await app.inject({ url: path(id), headers })).json().data[0].publicUrl,
  ).toBeUndefined();
  const share = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/sharing`,
    headers,
    payload: {},
  });
  expect(share.statusCode).toBe(201);
  const item = (await app.inject({ url: path(id), headers })).json().data[0];
  expect(item.id).toBe(rid);
  const link = new URL(item.publicUrl);
  expect(link.searchParams.has("token")).toBe(false);
  const file = await app.inject(link.pathname + link.search);
  expect(file.statusCode).toBe(200);
  expect(file.headers["content-type"]).toBe("audio/mp4");
  expect(file.headers["content-disposition"]).toContain(".m4a");
  await app.inject({
    method: "DELETE",
    url: `/v1/assets/${id}/sharing/${share.json().id}`,
    headers,
  });
  expect((await app.inject(link.pathname + link.search)).statusCode).toBe(404);
});
it("viewer can list and download, but cannot create, retry or delete; retry only schedules one new generation", async () => {
  const id = await asset(),
    rid = await ready(id);
  expect(
    (await app.inject({ url: path(id), headers: reader })).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        url: path(id) + "/" + rid + "/download",
        headers: reader,
      })
    ).statusCode,
  ).toBe(200);
  for (const [method, suffix, payload] of [
    ["POST", "", { resolution: "audio-only" }],
    ["POST", "/" + rid + "/retry", {}],
    ["DELETE", "/" + rid, undefined],
  ] as const) {
    expect(
      (
        await app.inject({
          method,
          url: path(id) + suffix,
          headers: reader,
          payload,
        })
      ).statusCode,
    ).toBe(403);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: path(id) + "/" + rid + "/retry",
        headers,
        payload: {},
      })
    ).statusCode,
  ).toBe(409);
  await pool.query("UPDATE assets SET status='processing' WHERE id=$1", [id]);
  await pool.query(
    "UPDATE static_renditions SET status='errored',error_code='TEST_FAILURE',output_prefix=NULL WHERE id=$1",
    [rid],
  );
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: "POST",
          url: path(id) + "/" + rid + "/retry",
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
  const row = (
    await pool.query(
      "SELECT status,generation,error_code FROM static_renditions WHERE id=$1",
      [rid],
    )
  ).rows[0];
  expect(row).toEqual({ status: "preparing", generation: 2, error_code: null });
  expect(
    (
      await pool.query(
        "SELECT id FROM rendition_outbox WHERE rendition_id=$1",
        [rid],
      )
    ).rowCount,
  ).toBe(1);
});
