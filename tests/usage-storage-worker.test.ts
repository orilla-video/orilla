import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
import { scanUsageStorage } from "../packages/core/usage/usage-storage.js";
let tenant: string, asset: string, prefix: string;
beforeAll(async () => {
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  asset = randomUUID();
  prefix = `assets/${asset}/`;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage inventory worker fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,output_prefix,output_files) VALUES($1,$2,$3,'Storage fixture','fixture.mp4','ready',$4,3,$5,'[]')",
    [asset, tenant, randomUUID(), prefix + "source", prefix + "outputs/1"],
  );
  for (const [key, size] of [
    ["source", 3],
    ["outputs/1/segment.m4s", 7],
  ] as const)
    await s3.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: prefix + key,
        Body: Buffer.alloc(size),
      }),
    );
});
afterEach(async () => {
  await s3.send(
    new DeleteObjectsCommand({
      Bucket: config.bucket,
      Delete: {
        Objects: ["source", "outputs/1/segment.m4s"].map((key) => ({
          Key: prefix + key,
        })),
      },
    }),
  );
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
});
afterAll(() => pool.end());
it("publishes measured S3 bytes and preserves its last valid result after a real storage error", async () => {
  const { processUsageScan } = await import("../apps/worker/src/jobs/usage.js");
  expect(await processUsageScan({ assetId: asset, generation: 1 })).toBe(true);
  let row = (
    await pool.query("SELECT * FROM video_storage_usage WHERE asset_id=$1", [
      asset,
    ])
  ).rows[0];
  expect(row).toMatchObject({
    status: "complete",
    bytes: "10",
    object_count: 2,
    measured_generation: 1,
    error_code: null,
  });
  await pool.query(
    "UPDATE video_storage_usage SET next_scan_at=now()-interval '1 second' WHERE asset_id=$1",
    [asset],
  );
  expect(
    await processUsageScan(
      { assetId: asset, generation: 1 },
      (prefixes, keys, options) =>
        scanUsageStorage(prefixes, keys, {
          ...options,
          bucket: "absent-inventory-" + randomUUID(),
        }),
    ),
  ).toBe(true);
  row = (
    await pool.query("SELECT * FROM video_storage_usage WHERE asset_id=$1", [
      asset,
    ])
  ).rows[0];
  expect(row).toMatchObject({
    status: "error",
    bytes: "10",
    object_count: 2,
    measured_generation: 1,
    error_code: "storage_unavailable",
  });
  expect(row.measured_finished_at).toBeTruthy();
  expect(row.processing_token).toBeNull();
});
it("discards a scan finishing after reprocessing changed the asset generation", async () => {
  const { processUsageScan } = await import("../apps/worker/src/jobs/usage.js");
  expect(
    await processUsageScan(
      { assetId: asset, generation: 1 },
      async (prefixes, keys, options) => {
        const result = await scanUsageStorage(prefixes, keys, options);
        await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [asset]);
        return result;
      },
    ),
  ).toBe(false);
  const row = (
    await pool.query("SELECT * FROM video_storage_usage WHERE asset_id=$1", [
      asset,
    ])
  ).rows[0];
  expect(row.bytes).toBeNull();
  expect(row.processing_token).toBeNull();
  expect(await processUsageScan({ assetId: asset, generation: 2 })).toBe(true);
  expect(
    (
      await pool.query(
        "SELECT bytes,measured_generation FROM video_storage_usage WHERE asset_id=$1",
        [asset],
      )
    ).rows[0],
  ).toEqual({ bytes: "10", measured_generation: 2 });
});

it("prevents a replaced scan from deleting the winning delivery catalog", async () => {
  const { refreshDeliveryCatalog } = await import(
    "../apps/worker/src/jobs/usage-catalog.js"
  );
  const current = randomUUID(),
    stale = randomUUID();
  await pool.query(
    "UPDATE video_storage_usage SET status='scanning',processing_token=$2,processing_started_at=now() WHERE asset_id=$1",
    [asset, current],
  );
  await pool.query(
    "INSERT INTO video_delivery_catalog(asset_id,tenant_id,generation,object_key,media_duration_ms,resolution_tier) VALUES($1,$2,1,$3,1000,'720p')",
    [asset, tenant, prefix + "outputs/1/segment.m4s"],
  );
  const value = (await pool.query("SELECT * FROM assets WHERE id=$1", [asset]))
    .rows[0];
  expect(
    await refreshDeliveryCatalog(value, AbortSignal.timeout(5000), stale),
  ).toBe(false);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM video_delivery_catalog WHERE asset_id=$1",
        [asset],
      )
    ).rows[0].n,
  ).toBe(1);
});
