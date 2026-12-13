import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
const app = await buildApp(),
  tenant = randomUUID(),
  asset = randomUUID(),
  legacyPlayback = randomUUID(),
  publicPlayback = randomUUID(),
  key = randomUUID();
const headers = { authorization: "Bearer " + key };
beforeAll(async () => {
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data descriptor fixture')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(key),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed,variants) VALUES($1,$2,$3,'Analytics fixture','fixture.mp4','ready','private-source',1,20,true,$4)",
    [
      asset,
      tenant,
      legacyPlayback,
      JSON.stringify([
        { name: "360p", width: 640, height: 360, bandwidth: 1000000 },
      ]),
    ],
  );
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [publicPlayback, asset],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await app.close();
  await pool.end();
});
it("keeps legacy and public descriptors unchanged until the environment activates analytics", async () => {
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/v1/assets/${asset}/playback`,
        headers,
      })
    ).json(),
  ).not.toHaveProperty("analytics");
  expect(
    (await app.inject({ url: `/playback/${publicPlayback}` })).json(),
  ).not.toHaveProperty("analytics");
});
it("publishes only collector settings for an active environment and covers native-token embeds", async () => {
  const created = (
    await app.inject({
      method: "POST",
      url: "/v1/data/collection-keys",
      headers,
      payload: { name: "Site" },
    })
  ).json().data;
  const native = (
    await app.inject({
      method: "POST",
      url: `/v1/assets/${asset}/playback`,
      headers,
    })
  ).json();
  const publicDescriptor = (
    await app.inject({ url: `/playback/${publicPlayback}` })
  ).json();
  const token = new URL(native.embedUrl).searchParams.get("native-token");
  const embedded = (
    await app.inject({
      url: `/playback/${legacyPlayback}?native-token=${encodeURIComponent(token!)}`,
    })
  ).json();
  for (const d of [native, publicDescriptor, embedded]) {
    expect(d.analytics).toMatchObject({
      collectionKey: created.collection_key,
      collectionDomain: "localhost:4321",
      videoId: asset,
      assetId: asset,
      videoTitle: "Analytics fixture",
    });
    expect(JSON.stringify(d.analytics)).not.toMatch(
      /private-source|tenantId|tokenSecret|signingSecret/,
    );
  }
  await app.inject({
    method: "DELETE",
    url: "/v1/data/collection-keys/" + created.id,
    headers,
  });
  expect(
    (await app.inject({ url: `/playback/${publicPlayback}` })).json(),
  ).not.toHaveProperty("analytics");
});
