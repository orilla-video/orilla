import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { config } from "../packages/core/infrastructure/config.js";
const app = await buildApp(),
  tenant = randomUUID(),
  foreign = randomUUID(),
  key = randomBytes(24).toString("hex"),
  other = randomBytes(24).toString("hex"),
  headers = { authorization: "Bearer " + key };
beforeAll(async () => {
  for (const [id, secret] of [
    [tenant, key],
    [foreign, other],
  ]) {
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "Upload immutable settings",
    ]);
    await pool.query("INSERT INTO api_keys(tenant_id,key_hash) VALUES($1,$2)", [
      id,
      createHash("sha256").update(secret).digest("hex"),
    ]);
  }
});
afterAll(async () => {
  for (const u of (
    await pool.query("SELECT * FROM uploads WHERE tenant_id=$1", [tenant])
  ).rows)
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket: config.bucket,
        Key: u.object_key,
        UploadId: u.s3_id,
      }),
    );
  await pool.query("DELETE FROM uploads WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await app.close();
  await pool.end();
});
for (const value of [undefined, false, true])
  it(`reports immutable saved normalization ${String(value)} to the owning resume client`, async () => {
    const r = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: {
        filename: "source.wav",
        title: "Source",
        contentType: "audio/wav",
        sizeBytes: 1024,
        max_resolution_tier: "1440p",
        ...(value === undefined ? {} : { normalize_audio: value }),
      },
    });
    expect(r.statusCode).toBe(201);
    const state = await app.inject({
      url: `/v1/uploads/${r.json().uploadId}`,
      headers,
    });
    expect(state.statusCode).toBe(200);
    expect(state.json().normalize_audio).toBe(value ?? false);
    expect(state.json().max_resolution_tier).toBe("1440p");
    expect(
      (
        await app.inject({
          url: `/v1/uploads/${r.json().uploadId}`,
          headers: { authorization: "Bearer " + other },
        })
      ).statusCode,
    ).toBe(404);
  });
