import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { SignJWT, decodeJwt } from "jose";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
const tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  reader = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  native = randomBytes(24).toString("hex");
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const app = await buildApp(),
  ids: string[] = [];
let sdk: Mux, base: string;
const bytes = Buffer.from(Array.from({ length: 2048 }, (_, i) => i % 239));
const endpoint = (id: string) => `/video/v1/assets/${id}/master-access`;
const headers = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Master fixture",
    ]);
  for (const [id, scopes] of [
    [token, ["video:read", "video:write"]],
    [reader, ["video:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
      [id, tenant, hash(secret), scopes],
    );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    hash(native),
    tenant,
  ]);
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  sdk = new Mux({
    baseURL: base,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterAll(async () => {
  await app.close();
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  await pool.query("DELETE FROM direct_uploads WHERE tenant_id=$1", [tenant]);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE id=ANY($1::uuid[])", [ids]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.end();
});
async function asset(owner = tenant, managed = true) {
  const id = randomUUID();
  ids.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed) VALUES($1,$2,$3,'Master title','source.mp4','processing',$4,1,$5)",
    [id, owner, randomUUID(), `assets/${id}/source`, managed],
  );
  return id;
}
async function enable(id: string) {
  return sdk.video.assets.updateMasterAccess(id, {
    master_access: "temporary",
  });
}
it("SDK enables one asynchronous master without publishing and rejects tenant/scope violations", async () => {
  const id = await asset();
  const a = await enable(id);
  expect(a).toMatchObject({
    id,
    master_access: "temporary",
    master: { status: "preparing" },
  });
  expect(a.playback_ids).toEqual([]);
  await Promise.all([enable(id), enable(id)]);
  const exports = await pool.query(
    "SELECT id FROM master_exports WHERE asset_id=$1",
    [id],
  );
  expect(exports.rowCount).toBe(1);
  expect(
    (
      await pool.query("SELECT id FROM master_outbox WHERE export_id=$1", [
        exports.rows[0].id,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT id FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.master.preparing' AND payload->'object'->>'id'=$2",
        [tenant, id],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: endpoint(await asset(other)),
        headers,
        payload: { master_access: "temporary" },
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: endpoint(id),
        headers: {
          authorization:
            "Basic " + Buffer.from(reader + ":" + secret).toString("base64"),
        },
        payload: { master_access: "none" },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: endpoint(id),
        headers,
        payload: { master_access: "public" },
      })
    ).statusCode,
  ).toBe(400);
});
it("private master URL serves bytes/HEAD/ranges, has fixed expiry and stops on revocation or generation changes", async () => {
  const id = await asset();
  await enable(id);
  const row = (
    await pool.query("SELECT * FROM master_exports WHERE asset_id=$1", [id])
  ).rows[0];
  const expires = Math.floor(Date.now() / 1000) + 86400;
  const tokenValue = await new SignJWT({
    assetId: id,
    tenantId: tenant,
    generation: 1,
    exportId: row.id,
    exportGeneration: 1,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("master")
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(new TextEncoder().encode(config.signingSecret));
  const path = `/masters/${id}/${row.id}/master.mp4?token=${tokenValue}`,
    url = base + path,
    prefix = `assets/${id}/masters/${row.id}/1/fixture`;
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: prefix + "/master.mp4",
      Body: bytes,
    }),
  );
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [id]);
  await pool.query(
    "UPDATE master_exports SET status='ready',output_prefix=$2,url=$3,expires_at=to_timestamp($4) WHERE id=$1",
    [row.id, prefix, url, expires],
  );
  const a = await sdk.video.assets.retrieve(id);
  expect(a.master).toEqual({ status: "ready", url });
  expect((await sdk.video.assets.retrieve(id)).master?.url).toBe(url);
  expect(decodeJwt(tokenValue).exp).toBe(expires);
  const file = await app.inject(path + "&download=edit%20copy.mp4");
  expect(file.statusCode).toBe(200);
  expect(file.rawPayload).toEqual(bytes);
  expect(file.headers["content-disposition"]).toContain("edit_copy.mp4");
  expect(file.headers["cache-control"]).toContain("no-store");
  const head = await app.inject({ method: "HEAD", url: path });
  expect(head.statusCode).toBe(200);
  expect(head.rawPayload.length).toBe(0);
  const range = await app.inject({
    url: path,
    headers: { range: "bytes=7-15" },
  });
  expect(range.statusCode).toBe(206);
  for (const response of [head, range]) {
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["content-encoding"]).toBeUndefined();
  }
  expect(range.headers["content-range"]).toBe(`bytes 7-15/${bytes.length}`);
  expect(range.rawPayload).toEqual(bytes.subarray(7, 16));
  const wrongAudience = await new SignJWT({
    ...decodeJwt<Record<string, unknown>>(tokenValue),
    aud: "download",
  })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(config.signingSecret));
  expect(
    (await app.inject(path.split("?")[0] + "?token=" + wrongAudience))
      .statusCode,
  ).toBe(401);
  await pool.query("UPDATE master_exports SET generation=2 WHERE id=$1", [
    row.id,
  ]);
  expect((await app.inject(path)).statusCode).toBe(404);
  await pool.query("UPDATE master_exports SET generation=1 WHERE id=$1", [
    row.id,
  ]);
  await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [id]);
  expect((await app.inject(path)).statusCode).toBe(404);
  await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [id]);
  await pool.query(
    "UPDATE master_exports SET expires_at=now()-interval '1 second' WHERE id=$1",
    [row.id],
  );
  expect((await sdk.video.assets.retrieve(id)).master_access).toBe("none");
  expect((await sdk.video.assets.retrieve(id)).master).toBeUndefined();
  expect((await app.inject(path)).statusCode).toBe(404);
  await pool.query(
    "UPDATE master_exports SET expires_at=to_timestamp($2) WHERE id=$1",
    [row.id, expires],
  );
  expect(
    (await sdk.video.assets.updateMasterAccess(id, { master_access: "none" }))
      .master_access,
  ).toBe("none");
  expect((await app.inject(path)).statusCode).toBe(404);
  await enable(id);
  expect((await app.inject(path)).statusCode).toBe(404);
});
it("native assets share the master lifecycle and compatible creation accepts initial master access", async () => {
  const id = await asset(tenant, false),
    auth = { authorization: "Bearer " + native };
  const enabled = await app.inject({
    method: "PUT",
    url: `/v1/assets/${id}/master-access`,
    headers: auth,
    payload: { master_access: "temporary" },
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  expect(enabled.json().data.master.status).toBe("preparing");
  expect(
    (
      await app.inject({ url: `/v1/assets/${id}/master-access`, headers: auth })
    ).json().data.master_access,
  ).toBe("temporary");
  const created = await sdk.video.assets.create({
    inputs: [{ url: "https://example.com/master-fixture.mp4" }],
    master_access: "temporary",
  });
  ids.push(created.id);
  expect(created.master).toEqual({ status: "preparing" });
  const upload = await sdk.video.uploads.create({
    cors_origin: config.webOrigin,
    new_asset_settings: { master_access: "temporary" },
  });
  expect(upload.new_asset_settings?.master_access).toBe("temporary");
});
