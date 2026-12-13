import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { createPlaybackSigner } from "../packages/core/assets/playback.js";
const app = await buildApp(),
  tenant = randomUUID(),
  other = randomUUID(),
  asset = randomUUID(),
  nativeId = randomUUID(),
  key = randomBytes(24).toString("hex");
const headers = { authorization: "Bearer " + key };
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Sharing test",
    ]);
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(key).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration) VALUES($1,$2,$3,'Secret admin title','test.mp4','ready','secret/source',1,12)",
    [asset, tenant, nativeId],
  );
});
afterAll(async () => {
  await app.close();
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.end();
});
it("opens a native private embed from a scoped expiring grant without publishing the video", async () => {
  const response = await app.inject({
    method: "POST",
    url: `/v1/assets/${asset}/playback`,
    headers,
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toContain("no-store");
  const descriptor = response.json();
  expect(descriptor.embedUrl).toContain("/embed/" + nativeId);
  const url = new URL(descriptor.embedUrl);
  const query = url.search;
  const playback = await app.inject(`/playback/${nativeId}${query}`);
  expect(playback.statusCode, playback.body).toBe(200);
  expect(playback.json()).toMatchObject({
    playbackId: nativeId,
    url: descriptor.url,
  });
  expect(playback.body).not.toContain("Secret admin title");
  expect(playback.body).not.toContain("secret/source");
  expect((await app.inject(`/playback/${nativeId}`)).statusCode).toBe(404);
  expect(
    (await app.inject(`/playback/${randomUUID()}${query}`)).statusCode,
  ).toBe(403);
  expect(
    (await app.inject(`/playback/${nativeId}${query}&playback-token=x`))
      .statusCode,
  ).toBe(400);
  const expired = await createPlaybackSigner(config.signingSecret).sign(
    { assetId: asset, tenantId: tenant, playbackId: nativeId, generation: 1 },
    -1,
  );
  expect(
    (await app.inject(`/playback/${nativeId}?native-token=${expired}`))
      .statusCode,
  ).toBe(401);
  await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [asset]);
  expect((await app.inject(`/playback/${nativeId}${query}`)).statusCode).toBe(
    404,
  );
  await pool.query("UPDATE assets SET generation=1 WHERE id=$1", [asset]);
  expect(
    (await pool.query("SELECT id FROM playback_ids WHERE asset_id=$1", [asset]))
      .rowCount,
  ).toBe(0);
});
it("creates and revokes a public embed explicitly, idempotently, and within the asset tenant", async () => {
  const path = `/v1/assets/${asset}/sharing`;
  expect((await app.inject({ url: path, headers })).json()).toEqual({
    data: [],
  });
  const created = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {},
  });
  expect(created.statusCode, created.body).toBe(201);
  const link = created.json();
  expect(link.policy).toBe("public");
  expect(link.embedUrl).toContain("/embed/" + link.id);
  const repeated = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {},
  });
  expect(repeated.json().id).toBe(link.id);
  expect((await app.inject("/playback/" + link.id)).statusCode).toBe(200);
  await pool.query("UPDATE api_keys SET tenant_id=$2 WHERE key_hash=$1", [
    createHash("sha256").update(key).digest("hex"),
    other,
  ]);
  for (const method of ["GET", "POST", "DELETE"] as const)
    expect(
      (
        await app.inject({
          method,
          url: method === "DELETE" ? path + "/" + link.id : path,
          headers,
          ...(method === "POST" ? { payload: {} } : {}),
        })
      ).statusCode,
    ).toBe(404);
  await pool.query("UPDATE api_keys SET tenant_id=$2 WHERE key_hash=$1", [
    createHash("sha256").update(key).digest("hex"),
    tenant,
  ]);
  expect(
    (await app.inject({ method: "DELETE", url: path + "/" + link.id, headers }))
      .statusCode,
  ).toBe(204);
  expect((await app.inject("/playback/" + link.id)).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "POST",
        url: path,
        headers,
        payload: { policy: "drm" },
      })
    ).statusCode,
  ).toBe(400);
});
