import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import {
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
const tenants = [randomUUID(), randomUUID()];
const keys = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
const headers = (index = 0) => ({ authorization: "Bearer " + keys[index] });
const app = await buildApp();
const sessions: Array<{
  assetId: string;
  uploadId: string;
  key: string;
  s3UploadId: string;
}> = [];
beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    await pool.query("INSERT INTO tenants(id,name)VALUES($1,$2)", [
      tenants[i],
      "Test",
    ]);
    await pool.query("INSERT INTO api_keys(key_hash,tenant_id)VALUES($1,$2)", [
      createHash("sha256").update(keys[i]).digest("hex"),
      tenants[i],
    ]);
  }
});
afterAll(async () => {
  for (const u of sessions) {
    await s3
      .send(
        new AbortMultipartUploadCommand({
          Bucket: config.bucket,
          Key: u.key,
          UploadId: u.s3UploadId,
        }),
      )
      .catch(() => {});
    await deletePrefix(`assets/${u.assetId}/`);
  }
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(
      `DELETE FROM ${table} WHERE asset_id IN(SELECT id FROM assets WHERE tenant_id=ANY($1::uuid[]))`,
      [tenants],
    );
  await pool.query("DELETE FROM uploads WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    tenants,
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await app.close();
  await pool.end();
});
async function create(size = 12, idem = randomUUID()) {
  const r = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...headers(), "idempotency-key": idem },
    payload: {
      filename: "fixture.mp4",
      title: "Fixture",
      contentType: "video/mp4",
      sizeBytes: size,
    },
  });
  expect(r.statusCode).toBe(201);
  const data = r.json();
  sessions.push(data);
  return { data, idem };
}
async function upload(u: (typeof sessions)[number], bytes: Uint8Array) {
  const sign = await app.inject({
    method: "POST",
    url: `/v1/uploads/${u.uploadId}/sign`,
    headers: headers(),
    payload: {
      method: "PUT",
      key: u.key,
      uploadId: u.s3UploadId,
      partNumber: 1,
    },
  });
  expect(sign.statusCode).toBe(200);
  const url = sign.json().url;
  expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toContain(
    "content-length",
  );
  const result = await fetch(url, {
    method: "PUT",
    body: bytes as unknown as BodyInit,
  });
  expect(result.status).toBe(200);
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: config.bucket,
      Key: u.key,
      UploadId: u.s3UploadId,
      MultipartUpload: {
        Parts: [{ PartNumber: 1, ETag: result.headers.get("etag")! }],
      },
    }),
  );
}
describe("video API with PostgreSQL and S3", () => {
  it("permits both local panel origins while rejecting unrelated origins", async () => {
    for (const origin of ["http://127.0.0.1:5178", "http://localhost:5178"]) {
      const response = await app.inject({
        url: "/v1/assets",
        headers: { ...headers(), origin },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["access-control-allow-origin"]).toBe(origin);
    }
    const foreign = await app.inject({
      url: "/v1/assets",
      headers: { ...headers(), origin: "https://unrelated.example" },
    });
    expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("requires auth, validates sizes and publishes OpenAPI", async () => {
    expect((await app.inject("/v1/assets")).statusCode).toBe(401);
    const invalid = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers(), "idempotency-key": randomUUID() },
      payload: { filename: "x", title: "x", contentType: "x", sizeBytes: 0 },
    });
    expect(invalid.statusCode).toBe(400);
    const schema = (await app.inject("/openapi.json")).json();
    expect(schema.paths["/v1/uploads"]).toBeDefined();
  });
  it("idempotently creates a session and rejects mismatched requests and other tenants", async () => {
    const { data, idem } = await create();
    const again = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers(), "idempotency-key": idem },
      payload: {
        filename: "fixture.mp4",
        title: "Fixture",
        contentType: "video/mp4",
        sizeBytes: 12,
      },
    });
    expect(again.json().uploadId).toBe(data.uploadId);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/assets/${data.assetId}`,
          headers: headers(1),
        })
      ).statusCode,
    ).toBe(404);
    const sign = await app.inject({
      method: "POST",
      url: `/v1/uploads/${data.uploadId}/sign`,
      headers: headers(),
      payload: {
        method: "PUT",
        key: "another-object",
        uploadId: data.s3UploadId,
        partNumber: 1,
      },
    });
    expect(sign.statusCode).toBe(403);
    const mismatch = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers(), "idempotency-key": idem },
      payload: {
        filename: "fixture.mp4",
        title: "changed",
        contentType: "video/mp4",
        sizeBytes: 12,
      },
    });
    expect(mismatch.statusCode).toBe(409);
  });
  it("completes once under concurrent requests with one transactional outbox record", async () => {
    const { data } = await create();
    await upload(data, new Uint8Array(12));
    const complete = () =>
      app.inject({
        method: "POST",
        url: `/v1/uploads/${data.uploadId}/complete`,
        headers: headers(),
      });
    const responses = await Promise.all([complete(), complete()]);
    expect(responses.map((r) => r.statusCode)).toEqual([202, 202]);
    const events = await pool.query(
      "SELECT count(*) FROM job_outbox WHERE asset_id=$1 AND kind='encode'",
      [data.assetId],
    );
    expect(Number(events.rows[0].count)).toBe(1);
  });
  it("rejects signing and idempotent recreation after cancellation", async () => {
    const { data, idem } = await create();
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/assets/${data.assetId}`,
          headers: headers(),
        })
      ).statusCode,
    ).toBe(202);
    const sign = await app.inject({
      method: "POST",
      url: `/v1/uploads/${data.uploadId}/sign`,
      headers: headers(),
      payload: {
        method: "PUT",
        key: data.key,
        uploadId: data.s3UploadId,
        partNumber: 1,
      },
    });
    expect(sign.statusCode).toBe(409);
    const recreate = await app.inject({
      method: "POST",
      url: "/v1/uploads",
      headers: { ...headers(), "idempotency-key": idem },
      payload: {
        filename: "fixture.mp4",
        title: "Fixture",
        contentType: "video/mp4",
        sizeBytes: 12,
      },
    });
    expect(recreate.statusCode).toBe(409);
  });
  it("resumes multipart after a completed first part and enforces signed part sizes", async () => {
    const { data } = await create(config.partSize + 12);
    const signPart = async (partNumber: number) => {
      const r = await app.inject({
        method: "POST",
        url: `/v1/uploads/${data.uploadId}/sign`,
        headers: headers(),
        payload: {
          method: "PUT",
          key: data.key,
          uploadId: data.s3UploadId,
          partNumber,
        },
      });
      expect(r.statusCode).toBe(200);
      return r.json().url;
    };
    const first = await fetch(await signPart(1), {
      method: "PUT",
      body: new Uint8Array(config.partSize),
    });
    expect(first.status).toBe(200);
    const list = await app.inject({
      method: "POST",
      url: `/v1/uploads/${data.uploadId}/sign`,
      headers: headers(),
      payload: { method: "GET", key: data.key, uploadId: data.s3UploadId },
    });
    const xml = await (await fetch(list.json().url)).text();
    expect(xml).toContain("<PartNumber>1</PartNumber>");
    const wrong = await fetch(await signPart(2), {
      method: "PUT",
      body: new Uint8Array(13),
    });
    expect(wrong.status).toBe(403);
    const second = await fetch(await signPart(2), {
      method: "PUT",
      body: new Uint8Array(12),
    });
    expect(second.status).toBe(200);
    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: config.bucket,
        Key: data.key,
        UploadId: data.s3UploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: first.headers.get("etag")! },
            { PartNumber: 2, ETag: second.headers.get("etag")! },
          ],
        },
      }),
    );
    const completed = await app.inject({
      method: "POST",
      url: `/v1/uploads/${data.uploadId}/complete`,
      headers: headers(),
    });
    expect(completed.statusCode).toBe(202);
  });
  it("reconciles a completed object after a lost application confirmation", async () => {
    const { data } = await create();
    await upload(data, new Uint8Array(12));
    await reconcileUploads();
    const asset = await app.inject({
      url: `/v1/assets/${data.assetId}`,
      headers: headers(),
    });
    expect(asset.json().status).toBe("processing");
  });
  it("denies anonymous object downloads and unsigned media", async () => {
    const { data } = await create();
    expect(
      (await fetch(`${config.s3Endpoint}/${config.bucket}/${data.key}`)).status,
    ).toBe(403);
    expect((await app.inject("/media/unknown/1/master.m3u8")).statusCode).toBe(
      401,
    );
  });
  it("rescues a processing lease after a worker disappears", async () => {
    const { data } = await create();
    await pool.query(
      "UPDATE assets SET status='processing',processing_token=$2,processing_started_at=now()-interval '6 minutes' WHERE id=$1",
      [data.assetId, randomUUID()],
    );
    await pool.query("UPDATE uploads SET status='completed' WHERE id=$1", [
      data.uploadId,
    ]);
    await pool.query(
      "INSERT INTO job_outbox(kind,asset_id,generation,sent_at) VALUES('encode',$1,1,now())",
      [data.assetId],
    );
    await reconcileUploads();
    const asset = await pool.query(
      "SELECT processing_token,processing_started_at FROM assets WHERE id=$1",
      [data.assetId],
    );
    expect(asset.rows[0]).toEqual({
      processing_token: null,
      processing_started_at: null,
    });
    const outbox = await pool.query(
      "SELECT sent_at FROM job_outbox WHERE asset_id=$1 AND kind='encode'",
      [data.assetId],
    );
    expect(outbox.rows).toEqual([{ sent_at: null }]);
  });
});

it("persists the native upload resolution ceiling and rejects invalid values", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...headers(), "idempotency-key": randomUUID() },
    payload: {
      filename: "4k.mp4",
      title: "4K",
      contentType: "video/mp4",
      sizeBytes: 12,
      max_resolution_tier: "2160p",
    },
  });
  expect(r.statusCode, r.body).toBe(201);
  sessions.push(r.json());
  const a = await app.inject({
    url: `/v1/assets/${r.json().assetId}`,
    headers: headers(),
  });
  expect(a.json().max_resolution_tier).toBe("2160p");
  expect(
    (
      await pool.query("SELECT compat_settings FROM assets WHERE id=$1", [
        r.json().assetId,
      ])
    ).rows[0].compat_settings.max_resolution_tier,
  ).toBe("2160p");
  const bad = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...headers(), "idempotency-key": randomUUID() },
    payload: {
      filename: "4k.mp4",
      title: "4K",
      contentType: "video/mp4",
      sizeBytes: 12,
      max_resolution_tier: "720p",
    },
  });
  expect(bad.statusCode).toBe(400);
});

it("preserves native import resolution and rejects idempotency reuse with a different cap", async () => {
  const h = { ...headers(), "idempotency-key": randomUUID() },
    payload = {
      url: "https://example.com/video.mp4",
      title: "Import cap",
      max_resolution_tier: "2160p",
    };
  const created = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: h,
    payload,
  });
  expect(created.statusCode, created.body).toBe(201);
  expect(created.json().max_resolution_tier).toBe("2160p");
  const repeated = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: h,
    payload,
  });
  expect(repeated.json().id).toBe(created.json().id);
  const changed = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: h,
    payload: { ...payload, max_resolution_tier: "1080p" },
  });
  expect(changed.statusCode).toBe(409);
  const invalid = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: { ...headers(), "idempotency-key": randomUUID() },
    payload: { ...payload, max_resolution_tier: "720p" },
  });
  expect(invalid.statusCode).toBe(400);
});
