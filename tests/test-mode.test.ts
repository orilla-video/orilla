import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile, mkdtemp, rm, copyFile, stat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import Mux from "@mux/ts";
import { Orilla } from "../packages/sdk/src/index.js";
const faults = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/processing/encode.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/encode.js")>();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (faults.encode) throw new Error("transient test encoder");
      return actual.encodeVideo(...args);
    },
  };
});
const tenant = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  owned: string[] = [];
const database = "test_mode_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false,
  dir: string,
  mux: Mux,
  sdk: Orilla;
const auth = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
const row = async (id: string) =>
  (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0];
const job = (id: string) =>
  ({
    data: { assetId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
async function create(test = true) {
  const r = await app.inject({
    method: "POST",
    url: "/video/v1/assets",
    headers: auth,
    payload: {
      inputs: [{ url: "https://example.com/test.mp4" }],
      test,
      playback_policies: ["public"],
    },
  });
  expect(r.statusCode).toBe(201);
  owned.push(r.json().data.id);
  return r.json().data;
}
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8")),
    root = previous ?? runtime.DATABASE_URL;
  admin = new Pool({ connectionString: root, max: 1 });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(root);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  dir = await mkdtemp(join(tmpdir(), "orilla-test-mode-"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Test mode fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write"],
    ],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  mux = new Mux({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  sdk = new Orilla({ baseURL: origin, tokenId: token, tokenSecret: secret });
  const { runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    ),
    { config } = await import("../packages/core/infrastructure/config.js"),
    media = join(dir, "long.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "12",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    media,
  ]);
});
afterAll(async () => {
  try {
    await app?.close();
    if (owned.length) {
      const { deletePrefix } = await import(
        "../packages/core/infrastructure/storage.js"
      );
      for (const id of owned) await deletePrefix(`assets/${id}/`);
    }
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("accepts test creation through actual Mux and owned SDK, reads and lifecycle payloads", async () => {
  const a = await mux.video.assets.create({
    inputs: [{ url: "https://example.com/test.mp4" }],
    test: true,
  });
  owned.push(a.id);
  expect(a.test).toBe(true);
  expect((await mux.video.assets.retrieve(a.id)).test).toBe(true);
  expect((await sdk.assets.retrieve(a.id)).test).toBe(true);
  const current = await row(a.id);
  expect(
    new Date(current.test_expires_at).getTime() -
      new Date(current.created_at).getTime(),
  ).toBe(86400000);
  const events = (
    await pool.query(
      "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.created'",
      [tenant],
    )
  ).rows;
  expect(
    events.some(
      (e) => e.payload.data.id === a.id && e.payload.data.test === true,
    ),
  ).toBe(true);
  const normal = await create(false);
  expect(normal.test).toBe(false);
  expect((await row(normal.id)).test_expires_at).toBeNull();
  const invalid = await app.inject({
    method: "POST",
    url: "/video/v1/assets",
    headers: auth,
    payload: { inputs: [{ url: "https://example.com/a" }], test: "yes" },
  });
  expect(invalid.statusCode).toBe(400);
  const patch = await app.inject({
    method: "PATCH",
    url: "/video/v1/assets/" + a.id,
    headers: auth,
    payload: { test: false },
  });
  expect(patch.statusCode).toBe(400);
});
it("supports native import replay and native multipart reservations with the same test setting", async () => {
  const key = randomUUID(),
    req = {
      method: "POST" as const,
      url: "/v1/assets/import",
      headers: { authorization: "Bearer " + secret, "idempotency-key": key },
      payload: { url: "https://example.com/native.mp4", test: true },
    };
  const first = await app.inject(req);
  expect(first.statusCode).toBe(201);
  const id = first.json().id;
  owned.push(id);
  expect(first.json().test).toBe(true);
  expect((await app.inject(req)).json().id).toBe(id);
  const upload = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: {
      authorization: "Bearer " + secret,
      "idempotency-key": randomUUID(),
    },
    payload: {
      filename: "test.mp4",
      title: "Test upload",
      sizeBytes: 7,
      contentType: "video/mp4",
      test: true,
    },
  });
  expect(upload.statusCode).toBe(201);
  owned.push(upload.json().assetId);
  expect((await row(upload.json().assetId)).compat_settings.test).toBe(true);
  const settings = await app.inject({
    url: "/v1/uploads/" + upload.json().uploadId,
    headers: { authorization: "Bearer " + secret },
  });
  expect(settings.statusCode).toBe(200);
  expect(settings.json().test).toBe(true);
  expect(settings.json().test_expires_at).not.toBeNull();
  const outsider = randomUUID(),
    otherKey = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Foreign upload reader')",
    [outsider],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(otherKey).digest("hex"),
    outsider,
  ]);
  expect(
    (
      await app.inject({
        url: "/v1/uploads/" + upload.json().uploadId,
        headers: { authorization: "Bearer " + otherKey },
      })
    ).statusCode,
  ).toBe(404);
  await pool.query(
    "UPDATE assets SET compat_settings='{}',test_expires_at=NULL WHERE id=$1",
    [upload.json().assetId],
  );
  const legacySettings = await app.inject({
    url: "/v1/uploads/" + upload.json().uploadId,
    headers: { authorization: "Bearer " + secret },
  });
  expect(legacySettings.json()).toMatchObject({
    test: false,
    test_expires_at: null,
  });
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
  await s3.send(
    new AbortMultipartUploadCommand({
      Bucket: config.bucket,
      Key: upload.json().key,
      UploadId: upload.json().s3UploadId,
    }),
  );
});
it("preserves test settings through actual compatible direct-upload completion", async () => {
  const u = await sdk.uploads.create({
    cors_origin: "*",
    new_asset_settings: { test: true },
  });
  const reserved = (
    await pool.query(
      "SELECT reserved_asset_id FROM direct_uploads WHERE id=$1",
      [u.id],
    )
  ).rows[0].reserved_asset_id;
  owned.push(reserved);
  expect(u.new_asset_settings.test).toBe(true);
  const url = new URL(u.url!);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: url.pathname + url.search,
        headers: { "content-type": "video/mp4" },
        payload: Buffer.from("fixture"),
      })
    ).statusCode,
  ).toBe(200);
  expect((await sdk.assets.retrieve(reserved)).test).toBe(true);
  expect((await row(reserved)).test_expires_at).not.toBeNull();
});
it("publishes a limited canonical source for HLS, static/master and clips while measuring original ingest", async () => {
  const a = await create(),
    id = a.id,
    { config } = await import("../packages/core/infrastructure/config.js"),
    { runMediaProcess, probeSource } = await import(
      "../packages/media/processing/encode.js"
    ),
    { processEncoding } = await import("../apps/worker/src/index.js");
  const media = join(dir, "long.mp4");
  let downloads = 0;
  const ingest = async (_url: string, path: string) => {
    downloads++;
    await copyFile(media, path);
    return (await stat(media)).size;
  };
  faults.encode = true;
  try {
    await expect(processEncoding(job(id), ingest)).rejects.toThrow(
      "transient test encoder",
    );
    expect((await row(id)).source_key).not.toContain("test-source");
  } finally {
    faults.encode = false;
  }
  await processEncoding(job(id), ingest);
  expect(downloads).toBe(1);
  const current = await row(id);
  expect(current.status).toBe("ready");
  expect(current.duration).toBeLessThanOrEqual(10.05);
  expect(current.source_key).toContain("test-source");
  expect(current.output_files).not.toContain("test-source.mp4");
  const { downloadObject } = await import(
    "../packages/core/infrastructure/storage.js"
  );
  const canonical = join(dir, "canonical.mp4");
  await downloadObject(current.source_key, canonical);
  expect((await probeSource(canonical)).duration).toBeLessThanOrEqual(10.05);
  expect(current.source_size).toBe(String((await stat(canonical)).size));
  const hls = join(dir, "published-hls");
  await mkdir(hls, { recursive: true });
  for (const file of current.output_files) {
    await mkdir(join(hls, file, ".."), { recursive: true });
    await downloadObject(current.output_prefix + "/" + file, join(hls, file));
  }
  const { probeVideo } = await import("../packages/media/processing/encode.js");
  expect(
    (await probeVideo(join(hls, current.variants[0].name, "index.m3u8")))
      .duration,
  ).toBeLessThanOrEqual(10.1);
  const receipt = (
    await pool.query("SELECT * FROM video_ingest_receipts WHERE asset_id=$1", [
      id,
    ])
  ).rows[0];
  expect(receipt.duration_ms).toBe("12000");
  expect(receipt.accepted_bytes).toBe(String((await stat(media)).size));
  expect(
    current.input_info[0].file.tracks.find(
      (t: { type: string }) => t.type === "video",
    ).duration,
  ).toBe(12);
  const { createRendition } = await import(
    "../apps/api/src/modules/renditions/rendition-service.js"
  );
  const r = await createRendition(tenant, id, { resolution: "highest" });
  const { processRendition } = await import(
    "../apps/worker/src/jobs/renditions.js"
  );
  await processRendition({
    data: { renditionId: r.id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ renditionId: string; generation: number }>);
  const rendition = (
    await pool.query("SELECT * FROM static_renditions WHERE id=$1", [r.id])
  ).rows[0];
  expect(rendition.status).toBe("ready");
  const path = join(dir, "static.mp4");
  await downloadObject(rendition.output_prefix + "/" + rendition.name, path);
  expect((await probeSource(path)).duration).toBeLessThanOrEqual(10.1);
  const { requestMaster } = await import("../packages/core/assets/master.js"),
    { processMaster } = await import("../apps/worker/src/jobs/master.js");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await requestMaster(client, id, "temporary");
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  const master = (
    await pool.query("SELECT * FROM master_exports WHERE asset_id=$1", [id])
  ).rows[0];
  await processMaster({
    data: { exportId: master.id, generation: master.generation },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ exportId: string; generation: number }>);
  const readyMaster = (
    await pool.query("SELECT * FROM master_exports WHERE id=$1", [master.id])
  ).rows[0];
  expect(readyMaster.status).toBe("ready");
  const masterPath = join(dir, "master.mp4");
  await downloadObject(readyMaster.output_prefix + "/master.mp4", masterPath);
  expect((await probeSource(masterPath)).duration).toBeLessThanOrEqual(10.1);
  const { createClippedAsset } = await import(
    "../apps/api/src/modules/assets/clip-service.js"
  );
  const child = await createClippedAsset(
    tenant,
    `mux://assets/${id}`,
    { start_time: 0, end_time: 1 },
    { test: false },
  );
  owned.push(child.id);
  expect(child.compat_settings.test).toBe(true);
  expect(new Date(child.test_expires_at!).getTime()).toBe(
    new Date(current.test_expires_at).getTime(),
  );
  await processEncoding(job(child.id));
  expect((await row(child.id)).status).toBe("ready");
});
it("expires due test assets atomically in bounded batches while skipping locked, normal and future assets", async () => {
  const { expireTestAssets } = await import(
    "../apps/api/src/modules/assets/test-assets.js"
  );
  const ids = Array.from({ length: 27 }, () => randomUUID());
  owned.push(...ids);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,compat_settings,test_expires_at) SELECT x,$1,gen_random_uuid(),'Due test','test.mp4','errored','unused',0,'{\"test\":true}',now()-interval '1 second' FROM unnest($2::uuid[]) x",
    [tenant, ids],
  );
  const normal = await create(false),
    future = await create(true),
    lock = await pool.connect();
  await lock.query("BEGIN");
  await lock.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [ids[0]]);
  try {
    expect(await expireTestAssets()).toBe(25);
    expect((await row(ids[0])).status).toBe("errored");
    expect((await row(normal.id)).status).toBe("processing");
    expect((await row(future.id)).status).toBe("processing");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect(await expireTestAssets()).toBe(2);
  expect(await expireTestAssets()).toBe(0);
  const outbox = (
    await pool.query(
      "SELECT * FROM job_outbox WHERE asset_id=ANY($1::uuid[]) AND kind='cleanup'",
      [ids],
    )
  ).rows;
  expect(outbox).toHaveLength(27);
  expect(outbox.every((r) => r.generation === 2)).toBe(true);
  const { processCleanup } = await import("../apps/worker/src/index.js");
  await processCleanup({
    ...job(ids[0]),
    data: { assetId: ids[0], generation: 2 },
  });
  expect((await row(ids[0])).status).toBe("deleted");
});

it("rolls expiration back when cleanup cannot be enqueued", async () => {
  const a = await create();
  await pool.query(
    "UPDATE assets SET test_expires_at=now()-interval '1 second' WHERE id=$1",
    [a.id],
  );
  await pool.query(
    "CREATE FUNCTION fail_test_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='cleanup' THEN RAISE EXCEPTION 'cleanup unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_test_cleanup BEFORE INSERT ON job_outbox FOR EACH ROW EXECUTE FUNCTION fail_test_cleanup()",
  );
  const { expireTestAssets } = await import(
    "../apps/api/src/modules/assets/test-assets.js"
  );
  try {
    await expect(expireTestAssets()).rejects.toThrow("cleanup unavailable");
    expect((await row(a.id)).status).toBe("processing");
    expect((await row(a.id)).generation).toBe(1);
  } finally {
    await pool.query(
      "DROP TRIGGER fail_test_cleanup ON job_outbox; DROP FUNCTION fail_test_cleanup()",
    );
  }
  expect(await expireTestAssets()).toBe(1);
  expect((await row(a.id)).generation).toBe(2);
});
it("cannot publish a test canonical source after a concurrent deletion changes generation", async () => {
  const a = await create(),
    { processEncoding } = await import("../apps/worker/src/index.js");
  await processEncoding(job(a.id), async (_url, path) => {
    await copyFile(join(dir, "long.mp4"), path);
    await pool.query(
      "UPDATE assets SET generation=2,status='deleting' WHERE id=$1",
      [a.id],
    );
    return (await stat(path)).size;
  });
  const stale = await row(a.id);
  expect(stale.status).toBe("deleting");
  expect(stale.output_prefix).toBeNull();
  expect(stale.source_key).not.toContain("test-source");
});
it("retains a winning canonical test source when ready COMMIT acknowledgement is lost", async () => {
  const a = await create(),
    { processEncoding } = await import("../apps/worker/src/index.js"),
    { Client } = await import("pg");
  let armed = false,
    lost = false;
  const real = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: InstanceType<typeof Client>,
    ...args: any[]
  ) {
    const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
    if (
      typeof sql === "string" &&
      sql.includes("UPDATE assets SET status='ready'") &&
      args[1]?.[0] === a.id
    )
      armed = true;
    const result = (real as Function).apply(this, args);
    if (sql === "COMMIT" && armed && !lost) {
      lost = true;
      armed = false;
      return Promise.resolve(result).then(() => {
        throw new Error("ready COMMIT acknowledgement lost");
      });
    }
    return result;
  } as typeof Client.prototype.query);
  try {
    await processEncoding(job(a.id), async (_url, path) => {
      await copyFile(join(dir, "long.mp4"), path);
      return (await stat(path)).size;
    });
  } finally {
    spy.mockRestore();
  }
  expect(lost).toBe(true);
  const current = await row(a.id);
  expect(current.status).toBe("ready");
  expect(current.source_key).toContain("test-source");
  const { downloadObject } = await import(
      "../packages/core/infrastructure/storage.js"
    ),
    { probeSource } = await import("../packages/media/processing/encode.js");
  const path = join(dir, "lost-ack.mp4");
  await downloadObject(current.source_key, path);
  expect((await probeSource(path)).duration).toBeLessThanOrEqual(10.05);
  await processEncoding(job(a.id));
  expect((await row(a.id)).source_key).toBe(current.source_key);
});

it("expiration revokes playback and physically removes the real test media through existing cleanup", async () => {
  const a = await create(),
    { processEncoding, processCleanup } = await import(
      "../apps/worker/src/index.js"
    );
  await processEncoding(job(a.id), async (_url, path) => {
    await copyFile(join(dir, "long.mp4"), path);
    return (await stat(path)).size;
  });
  expect((await row(a.id)).status).toBe("ready");
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  const inventory = () =>
    s3.send(
      new ListObjectsV2Command({
        Bucket: config.bucket,
        Prefix: `assets/${a.id}/`,
      }),
    );
  expect((await inventory()).KeyCount).toBeGreaterThan(0);
  await pool.query(
    "UPDATE assets SET test_expires_at=now()-interval '1 second' WHERE id=$1",
    [a.id],
  );
  const { expireTestAssets } = await import(
    "../apps/api/src/modules/assets/test-assets.js"
  );
  expect(await expireTestAssets()).toBe(1);
  const r = await app.inject({ url: `/stream/${a.playback_ids[0].id}.m3u8` });
  expect(r.statusCode).toBe(404);
  await processCleanup({
    ...job(a.id),
    data: { assetId: a.id, generation: 2 },
  });
  expect((await row(a.id)).status).toBe("deleted");
  expect((await inventory()).KeyCount).toBe(0);
});
