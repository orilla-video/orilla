import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { processTrack } from "../apps/worker/src/jobs/tracks.js";
import type { JobWithMetadata } from "pg-boss";
const app = await buildApp(),
  tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex");
let sdk: Mux;
const ids: string[] = [];
const auth = {
  authorization:
    "Basic " + Buffer.from(`${token}:${secret}`).toString("base64"),
};
async function source(status = "ready", env = tenant) {
  const id = randomUUID();
  ids.push(id);
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed,compat_settings) VALUES($1,$2,$3,'Parent','source.mp4',$4,$5,100,5,true,$6)`,
    [
      id,
      env,
      randomUUID(),
      status,
      `assets/${id}/source`,
      JSON.stringify({
        meta: { title: "Parent", external_id: "not-inherited" },
        passthrough: "private-parent",
      }),
    ],
  );
  await pool.query(
    "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
    [randomUUID(), id],
  );
  return id;
}
async function track(parent: string, status = "ready") {
  const id = randomUUID(),
    prefix = `assets/${parent}/tracks/${id}/1/snapshot`;
  await pool.query(
    `INSERT INTO text_tracks(id,asset_id,text_type,language_code,name,closed_captions,status,output_prefix) VALUES($1,$2,'subtitles','es','Español',true,$3,$4)`,
    [id, parent, status, prefix],
  );
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: prefix + "/track.vtt",
      Body: "WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nFirst\n\n00:00:03.000 --> 00:00:05.000\nLast\n",
    }),
  );
  return id;
}
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Clip API tests",
    ]);
  await pool.query(
    "INSERT INTO access_tokens(id,tenant_id,secret_hash,scopes) VALUES($1,$2,$3,$4)",
    [token, tenant, hashSecret(secret), ["video:read", "video:write"]],
  );
  sdk = new Mux({
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
});
afterAll(async () => {
  const all = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      [tenant, other],
    ])
  ).rows.map((r) => r.id);
  for (const id of all) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      all,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await app.close();
  await pool.end();
});
it("creates independent clips through SDK with source provenance, defaults and explicit new settings", async () => {
  const parent = await source();
  const clip = await sdk.video.assets.create({
    inputs: [
      { url: `mux://assets/${parent}`, start_time: 1.25, end_time: 3.75 },
    ],
    meta: { title: "Clip" },
    master_access: "temporary",
    static_renditions: [{ resolution: "highest" }],
  });
  ids.push(clip.id);
  expect(clip.id).not.toBe(parent);
  expect(clip.source_asset_id).toBe(parent);
  expect(clip.status).toBe("preparing");
  expect(clip.playback_ids).toEqual([]);
  expect(clip.passthrough).toBeUndefined();
  expect(clip.meta).toEqual({ title: "Clip" });
  expect(clip.master?.status).toBe("preparing");
  expect(clip.static_renditions?.files?.[0].status).toBe("preparing");
  const defaultClip = await sdk.video.assets.create({
    inputs: [{ url: `mux://assets/${parent}` }],
    playback_policies: ["signed"],
  });
  ids.push(defaultClip.id);
  expect(defaultClip.playback_ids?.[0].policy).toBe("signed");
  const row = (
    await pool.query("SELECT * FROM assets WHERE id=$1", [defaultClip.id])
  ).rows[0];
  expect(row.clip_spec.start_time).toBe(0);
  expect(row.clip_spec.end_time).toBe(5);
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE type='video.asset.created' AND payload->'data'->>'id'=$1",
    [clip.id],
  );
  expect(events.rowCount).toBe(1);
  expect(events.rows[0].payload.data.source_asset_id).toBe(parent);
  expect(JSON.stringify(events.rows)).not.toContain(`/source`);
});
it("snapshots and retimes source text, then processes it without depending on the deleted original track", async () => {
  const parent = await source(),
    original = await track(parent);
  const clip = await sdk.video.assets.create({
    inputs: [{ url: `mux://assets/${parent}`, start_time: 1.5, end_time: 3.5 }],
  });
  ids.push(clip.id);
  const copied = (
    await pool.query("SELECT * FROM text_tracks WHERE asset_id=$1", [clip.id])
  ).rows[0];
  expect(copied.id).not.toBe(original);
  expect(copied.name).toBe("Español");
  expect(copied.closed_captions).toBe(true);
  expect(copied.source_text).toContain("00:00:00.000 --> 00:00:01.500");
  expect(copied.source_text).toContain("00:00:01.500 --> 00:00:02.000");
  expect(copied.source_url).toBeNull();
  await deletePrefix(`assets/${parent}/tracks/${original}/`);
  await pool.query("UPDATE text_tracks SET status='deleted' WHERE id=$1", [
    original,
  ]);
  await pool.query("UPDATE assets SET status='ready',duration=2 WHERE id=$1", [
    clip.id,
  ]);
  await processTrack({
    data: { trackId: copied.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ trackId: string; generation: number }>);
  expect(
    (
      await pool.query("SELECT status FROM text_tracks WHERE id=$1", [
        copied.id,
      ])
    ).rows[0].status,
  ).toBe("ready");
  expect(
    JSON.stringify(await sdk.video.assets.retrieve(clip.id)),
  ).not.toContain("First");
});
it("rejects cross-tenant, unavailable and pending-caption sources without side effects", async () => {
  const foreign = await source("ready", other),
    processing = await source("processing"),
    pending = await source();
  await track(pending, "preparing");
  const count = async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*) AS n FROM assets WHERE tenant_id=$1",
            [tenant],
          )
        ).rows[0].n,
      ),
    before = await count();
  for (const [id, status] of [
    [foreign, 404],
    [randomUUID(), 404],
    [processing, 409],
    [pending, 409],
  ] as const)
    await expect(
      sdk.video.assets.create({ inputs: [{ url: `mux://assets/${id}` }] }),
    ).rejects.toMatchObject({ status });
  expect(await count()).toBe(before);
});
it("validates clip bounds and URI exactly and forbids silently trimming an HTTP import", async () => {
  const parent = await source(),
    before = Number(
      (
        await pool.query(
          "SELECT count(*) AS n FROM assets WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0].n,
    );
  for (const input of [
    { url: `mux://assets/${parent}`, start_time: -1, end_time: 2 },
    { url: `mux://assets/${parent}`, start_time: 1, end_time: 1.49 },
    { url: `mux://assets/${parent}`, start_time: 2, end_time: 1 },
    { url: `mux://assets/${parent}`, end_time: 6 },
    { url: `mux://assets/${parent}?x=1` },
    { url: `mux://assets/${parent}/more` },
    { url: `mux://user@assets/${parent}` },
    { url: "https://example.com/video.mp4", start_time: 0, end_time: 1 },
  ]) {
    const r = await app.inject({
      method: "POST",
      url: "/video/v1/assets",
      headers: auth,
      payload: { inputs: [input] },
    });
    expect(r.statusCode).toBe(400);
  }
  expect(
    Number(
      (
        await pool.query(
          "SELECT count(*) AS n FROM assets WHERE tenant_id=$1",
          [tenant],
        )
      ).rows[0].n,
    ),
  ).toBe(before);
  await pool.query("UPDATE access_tokens SET scopes=$2 WHERE id=$1", [
    token,
    ["video:read"],
  ]);
  try {
    await expect(
      sdk.video.assets.create({ inputs: [{ url: `mux://assets/${parent}` }] }),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("UPDATE access_tokens SET scopes=$2 WHERE id=$1", [
      token,
      ["video:read", "video:write"],
    ]);
  }
});
