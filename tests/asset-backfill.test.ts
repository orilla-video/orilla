import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  uploadFile,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import { processEncoding } from "../apps/worker/src/index.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
const app = await buildApp(),
  tenant = randomUUID(),
  foreign = randomUUID(),
  key = randomBytes(24).toString("hex"),
  token = randomUUID(),
  secret = randomBytes(24).toString("hex"),
  headers = { authorization: "Bearer " + key };
let sdk: Mux, dir: string;
beforeAll(async () => {
  for (const id of [tenant, foreign])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Asset backfill test",
    ]);
  await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
    tenant,
    createHash("sha256").update(key).digest("hex"),
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), tenant, ["video:read", "video:write"]],
  );
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "asset-backfill-"));
});
afterAll(async () => {
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[])", [
      [tenant, foreign],
    ])
  ).rows.map((r) => r.id);
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await app.close();
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function legacy(status: string, settings: unknown = {}, owner = tenant) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,compat_settings,created_at) VALUES($1,$2,$3,'Historical video','source.mp4',$4,$5,1,$6,'2020-01-01T00:00:00Z')",
    [
      id,
      owner,
      randomUUID(),
      status,
      `assets/${id}/source`,
      JSON.stringify(settings),
    ],
  );
  return id;
}
const relative = (url: string) => {
  const u = new URL(url);
  return u.pathname + u.search;
};
it("historical adoption preserves original media native grants explicit sharing and metadata without lifecycle replay", async () => {
  const id = await legacy("processing", {
      normalize_audio: true,
      max_resolution_tier: "2160p",
      meta: { creator_id: "kept-creator" },
      passthrough: "kept-reference",
    }),
    file = join(dir, "historical.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=320x240:rate=24",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    file,
  ]);
  await uploadFile(`assets/${id}/source`, file);
  await processEncoding({
    data: { assetId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>);
  await expect(sdk.video.assets.retrieve(id)).rejects.toMatchObject({
    status: 404,
  });
  const grant = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/playback`,
    headers,
  });
  expect(grant.statusCode).toBe(200);
  const sharing = await app.inject({
    method: "POST",
    url: `/v1/assets/${id}/sharing`,
    headers,
    payload: {},
  });
  expect(sharing.statusCode).toBe(201);
  const before = (await pool.query("SELECT * FROM assets WHERE id=$1", [id]))
      .rows[0],
    playbacks = (
      await pool.query("SELECT id,policy FROM playback_ids WHERE asset_id=$1", [
        id,
      ])
    ).rows;
  const { backfillNativeAssets } = await import(
    "../packages/core/assets/native-assets.js"
  );
  expect(await backfillNativeAssets(tenant, 100)).toBe(1);
  expect(await backfillNativeAssets(tenant, 100)).toBe(0);
  const after = (await pool.query("SELECT * FROM assets WHERE id=$1", [id]))
    .rows[0];
  for (const field of [
    "id",
    "playback_id",
    "generation",
    "source_key",
    "source_size",
    "output_prefix",
    "duration",
  ])
    expect(after[field]).toEqual(before[field]);
  expect(after.created_at).toEqual(before.created_at);
  expect(after.output_files).toEqual(before.output_files);
  expect(after.variants).toEqual(before.variants);
  expect(after.input_info).toEqual(before.input_info);
  expect(await sdk.video.assets.retrieve(id)).toMatchObject({
    status: "ready",
    normalize_audio: true,
    max_resolution_tier: "2160p",
    meta: { title: "Historical video", creator_id: "kept-creator" },
    passthrough: "kept-reference",
  });
  expect(
    (
      await pool.query("SELECT id,policy FROM playback_ids WHERE asset_id=$1", [
        id,
      ])
    ).rows,
  ).toEqual(playbacks);
  expect((await app.inject(relative(grant.json().url))).statusCode).toBe(200);
  expect(
    (
      await pool.query("SELECT id FROM webhook_events WHERE tenant_id=$1", [
        tenant,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (await pool.query("SELECT id FROM job_outbox WHERE asset_id=$1", [id]))
      .rowCount,
  ).toBe(0);
});
it("bounded scoped batches skip incomplete deleted and locked rows then retry without overwriting known metadata", async () => {
  const ids = [];
  for (const state of [
    "processing",
    "ready",
    "errored",
    "uploading",
    "deleting",
    "deleted",
  ])
    ids.push(
      await legacy(
        state,
        state === "ready"
          ? {
              meta: { title: "Recorded title", external_id: "kept" },
              normalize_audio: true,
            }
          : { meta: null, max_resolution_tier: "1440p" },
      ),
    );
  const other = await legacy("ready", {}, foreign);
  const { backfillNativeAssets } = await import(
    "../packages/core/assets/native-assets.js"
  );
  const locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [
      ids[0],
    ]);
    expect(await backfillNativeAssets(tenant, 1)).toBe(1);
    expect(await backfillNativeAssets(tenant, 1)).toBe(1);
    expect(await backfillNativeAssets(tenant, 1)).toBe(0);
    expect(
      (await pool.query("SELECT mux_managed FROM assets WHERE id=$1", [ids[0]]))
        .rows[0].mux_managed,
    ).toBe(false);
    await locker.query("COMMIT");
    expect(await backfillNativeAssets(tenant, 1)).toBe(1);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  for (const id of ids.slice(0, 3))
    expect((await sdk.video.assets.retrieve(id)).id).toBe(id);
  expect((await sdk.video.assets.retrieve(ids[1])).meta).toEqual({
    title: "Recorded title",
    external_id: "kept",
  });
  expect((await sdk.video.assets.retrieve(ids[2])).errors?.messages).toEqual(
    [],
  );
  for (const id of [...ids.slice(3), other])
    await expect(sdk.video.assets.retrieve(id)).rejects.toMatchObject({
      status: 404,
    });
  expect(
    (
      await pool.query("SELECT id FROM webhook_events WHERE tenant_id=$1", [
        tenant,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT id FROM job_outbox WHERE asset_id=ANY($1::uuid[])",
        [ids],
      )
    ).rowCount,
  ).toBe(0);
  expect(await backfillNativeAssets(tenant, 100)).toBe(0);
});
it("null historical titles use the stored title while known input URLs stay in private history", async () => {
  const id = await legacy("processing", {
      meta: { title: null, creator_id: "kept" },
      normalize_audio: true,
    }),
    address = "https://example.com/historical.mp4?reference=private-input";
  await pool.query("UPDATE assets SET source_url=$2 WHERE id=$1", [
    id,
    address,
  ]);
  const { backfillNativeAssets } = await import(
    "../packages/core/assets/native-assets.js"
  );
  expect(await backfillNativeAssets(tenant, 100)).toBe(1);
  const asset = await sdk.video.assets.retrieve(id);
  expect(asset.meta).toEqual({ title: "Historical video", creator_id: "kept" });
  expect(JSON.stringify(asset).includes("private-input")).toBe(false);
  expect((await sdk.video.assets.retrieveInputInfo(id))[0].settings?.url).toBe(
    address,
  );
});
