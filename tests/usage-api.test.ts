import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pool } from "../packages/core/infrastructure/db.js";
import { buildApp } from "../apps/api/src/app.js";
import {
  beginDeliveryReceipt,
  finishDeliveryReceipt,
  stopDeliveryReceipts,
} from "../packages/core/usage/usage.js";
import { Orilla } from "../packages/sdk/src/index.js";

const app = await buildApp();
let tenant: string,
  asset: string,
  other: string,
  apiKey: string,
  token: string,
  secret: string,
  origin: string;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  tenant = randomUUID();
  other = randomUUID();
  asset = randomUUID();
  apiKey = randomUUID();
  token = randomUUID();
  secret = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage API fixture'),($2,'Other usage API fixture')",
    [tenant, other],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(apiKey).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,ARRAY['video:read'])",
    [token, createHash("sha256").update(secret).digest("hex"), tenant],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Usage video','fixture.mp4','ready','fixture/source',1)",
    [asset, tenant, randomUUID()],
  );
});
afterEach(async () => {
  await pool.query("DELETE FROM api_keys WHERE key_hash=$1", [
    createHash("sha256").update(apiKey).digest("hex"),
  ]);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
});
afterAll(async () => {
  await app.close();
  await stopDeliveryReceipts();
  await pool.end();
});
const get = (query = "", compatible = false) =>
  app.inject({
    url: (compatible ? "/video/v1/usage" : "/v1/usage") + query,
    headers: {
      authorization: compatible
        ? "Basic " + Buffer.from(token + ":" + secret).toString("base64")
        : "Bearer " + apiKey,
    },
  });

it("exposes usage through the owned SDK with actual Basic transport and pagination metadata", async () => {
  const client = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const result = await client.usage.retrieve({
    page: 2,
    limit: 1,
    timeframe: ["24:hours"],
    assetId: asset,
  });
  expect(result).toMatchObject({
    page: 2,
    limit: 1,
    total_row_count: 1,
    data: { assets: [], storage: { observed_bytes: null } },
  });
});

it("exposes exact byte strings, durable delivery coverage and the last observed storage", async () => {
  await pool.query(
    "UPDATE video_storage_usage SET bytes=9007199254740993,object_count=3,status='complete',measured_generation=1,measured_started_at=now(),measured_finished_at=now() WHERE asset_id=$1",
    [asset],
  );
  const identity = { tenantId: tenant, assetId: asset, generation: 1 };
  const completed = (await beginDeliveryReceipt(identity, {
    kind: "download",
    expectedBytes: 12,
    durationMs: 1250,
    tier: "720p",
  }))!;
  await finishDeliveryReceipt(completed, {
    outcome: "complete",
    expectedBytes: 12,
    observedBytes: 12,
    confirmedBytes: 12,
    reason: null,
  });
  await beginDeliveryReceipt(identity, {
    kind: "segment",
    expectedBytes: 8,
    durationMs: null,
    tier: null,
  });
  const interrupted = (await beginDeliveryReceipt(identity, {
    kind: "segment",
    expectedBytes: 9,
    durationMs: null,
    tier: null,
  }))!;
  await finishDeliveryReceipt(interrupted, {
    outcome: "incomplete",
    expectedBytes: 9,
    observedBytes: 2,
    confirmedBytes: null,
    reason: "client_close",
  });
  const response = await get();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    page: 1,
    limit: 25,
    total_row_count: 1,
    data: {
      storage: {
        observed_bytes: "9007199254740993",
        measured_assets: 1,
        unknown_assets: 0,
      },
      delivery: {
        confirmed_bytes: "12",
        completed_requests: 1,
        incomplete_requests: 1,
        pending_requests: 1,
        known_duration_ms: "1250",
      },
      assets: [
        {
          asset_id: asset,
          title: "Usage video",
          storage: { observed_bytes: "9007199254740993" },
          delivery: { confirmed_bytes: "12" },
        },
      ],
    },
  });
  const alias = await get("", true);
  expect(alias.statusCode).toBe(200);
  expect(alias.json().data).toEqual(response.json().data);
});
it("keeps unmeasured storage unknown and retains deleted video attribution", async () => {
  expect((await get()).json().data.storage).toMatchObject({
    observed_bytes: null,
    unknown_assets: 1,
  });
  const id = (await beginDeliveryReceipt(
    { tenantId: tenant, assetId: asset, generation: 1 },
    { kind: "segment", expectedBytes: 7, durationMs: null, tier: null },
  ))!;
  await finishDeliveryReceipt(id, {
    outcome: "complete",
    expectedBytes: 7,
    observedBytes: 7,
    confirmedBytes: 7,
    reason: null,
  });
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  expect((await get()).json().data.assets[0]).toMatchObject({
    asset_id: asset,
    status: "deleted",
    delivery: { confirmed_bytes: "7", unknown_duration_requests: 1 },
  });
});
it("validates query bounds, returns empty terminal pages and enforces authentication/scopes", async () => {
  for (const query of [
    "?page=0",
    "?limit=101",
    "?asset_id=invalid",
    "?asset_id=",
    "?page=1&page=2",
    "?timeframe[]=91:days",
    "?timeframe[]=1&timeframe[]=2",
    "?unsupported=1",
  ])
    expect((await get(query)).statusCode, query).toBe(400);
  const last = await get("?page=2&limit=1");
  expect(last.statusCode).toBe(200);
  expect(last.json()).toMatchObject({
    data: { assets: [] },
    total_row_count: 1,
    page: 2,
  });
  expect((await get("?asset_id=" + randomUUID())).json()).toMatchObject({
    data: { assets: [], storage: { observed_bytes: null } },
    total_row_count: 0,
  });
  expect((await app.inject("/v1/usage")).statusCode).toBe(401);
  await pool.query(
    "UPDATE access_tokens SET scopes=ARRAY['data:read'] WHERE id=$1",
    [token],
  );
  expect((await get("", true)).statusCode).toBe(403);
  await pool.query("UPDATE api_keys SET tenant_id=$2 WHERE key_hash=$1", [
    createHash("sha256").update(apiKey).digest("hex"),
    other,
  ]);
  expect((await get()).json()).toMatchObject({
    data: { assets: [] },
    total_row_count: 0,
  });
});
