import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
const fixture = vi.hoisted(() => ({
  name: "derivedquota_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
}));
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg");
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.search || url.hash)
    throw Error("Owned loopback fixtures only");
  url.pathname = "/" + fixture.name;
  const pool = new pg.Pool({ connectionString: url.href });
  return {
    pool,
    transaction: async <T>(fn: (db: pg.PoolClient) => Promise<T>) => {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const result = await fn(db);
        await db.query("COMMIT");
        return result;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
  };
});
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  beginAssetFileWrite,
  finishAssetFileWrite,
  beginAssetPrefixCleanup,
  finishAssetPrefixCleanup,
} from "../packages/core/infrastructure/storage-write-intents.js";
let admin: pg.Pool, tenant: string, asset: string;
const legacyTenant = randomUUID(),
  legacyAsset = randomUUID(),
  legacyTrack = randomUUID(),
  legacyUpload = randomUUID();
async function addAsset(owner: string, id = randomUUID()) {
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Quota fixture','fixture.mp4','ready',$4,1)",
    [id, owner, randomUUID(), `assets/${id}/source`],
  );
  return id;
}
beforeAll(async () => {
  const url = new URL(config.databaseUrl);
  if (url.hostname !== "127.0.0.1") throw Error("Owned loopback fixtures only");
  admin = new pg.Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  const schema = await readFile("packages/core/schema.sql", "utf8");
  const marker = schema.indexOf("-- Derived asset file admission");
  await pool.query(marker < 0 ? schema : schema.slice(0, marker));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Existing quota fixture')",
    [legacyTenant],
  );
  await addAsset(legacyTenant, legacyAsset);
  await pool.query(
    "UPDATE video_storage_usage SET next_scan_at=now()+interval '1 hour' WHERE asset_id=$1",
    [legacyAsset],
  );
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name) VALUES($1,$2,'text','en','Historical track')",
    [legacyTrack, legacyAsset],
  );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,track_id) VALUES($1,$2,$3,'historical','fixture',$4,17,$5)",
    [
      legacyUpload,
      legacyTenant,
      legacyAsset,
      `assets/${legacyAsset}/tracks/${legacyTrack}/uploads/${legacyUpload}/original`,
      legacyTrack,
    ],
  );
  await pool.query(schema);
});
beforeEach(async () => {
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Derived quota fixture')",
    [tenant],
  );
  asset = await addAsset(tenant);
});
afterAll(async () => {
  await api?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${fixture.name}" WITH (FORCE)`);
  await admin.end();
});
const key = (name = "segment.m4s") =>
  `assets/${asset}/outputs/1/attempt/${name}`;
async function usage(owner = tenant) {
  return (
    await pool.query(
      "SELECT environment_derived_byte_usage($1)::text AS bytes",
      [owner],
    )
  ).rows[0].bytes;
}
async function limit(bytes: number | null, owner = tenant) {
  await pool.query(
    "UPDATE environment_quotas SET max_derived_bytes=$2 WHERE tenant_id=$1",
    [owner, bytes],
  );
}
async function observed(objectKey: string, bytes: number) {
  await pool.query(
    "INSERT INTO storage_object_baselines(asset_id,tenant_id,object_key,bytes,observed_order) VALUES($1,$2,$3,$4,nextval('storage_write_order')) ON CONFLICT(asset_id,object_key) DO UPDATE SET bytes=GREATEST(storage_object_baselines.bytes,EXCLUDED.bytes),observed_order=EXCLUDED.observed_order",
    [asset, tenant, objectKey, bytes],
  );
}
it("keeps existing coverage unknown and new empty assets ready without inventing old bytes", async () => {
  expect(
    (
      await pool.query(
        "SELECT environment_derived_baseline_missing($1)::text n",
        [legacyTenant],
      )
    ).rows[0].n,
  ).toBe("1");
  expect(
    (
      await pool.query(
        "SELECT environment_derived_baseline_missing($1)::text n",
        [tenant],
      )
    ).rows[0].n,
  ).toBe("0");
  expect(
    (
      await pool.query(
        "SELECT max_derived_bytes FROM environment_quotas WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].max_derived_bytes,
  ).toBeNull();
  expect(await usage()).toBe("0");
  await expect(limit(100, legacyTenant)).rejects.toMatchObject({
    code: "P7505",
  });
  await expect(limit(null, legacyTenant)).resolves.toBeUndefined();
});
it("denies positive growth at zero before creating an intent but allows a zero-byte object", async () => {
  await limit(0);
  await expect(beginAssetFileWrite(key(), 1)).rejects.toMatchObject({
    code: "P7504",
  });
  await beginAssetFileWrite(key("empty"), 0);
  expect(await usage()).toBe("0");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM storage_write_intents WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(1);
});
it("shares a finite boundary across simultaneous different keys", async () => {
  await limit(100);
  const result = await Promise.allSettled([
    beginAssetFileWrite(key("a"), 60),
    beginAssetFileWrite(key("b"), 60),
  ]);
  expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(
    (result.find((x) => x.status === "rejected") as PromiseRejectedResult)
      .reason.code,
  ).toBe("P7504");
  expect(await usage()).toBe("60");
  await beginAssetFileWrite(key("c"), 40);
  expect(await usage()).toBe("100");
});
it("charges concurrent retries of one key once at their greatest potential size", async () => {
  await limit(100);
  await Promise.all([
    beginAssetFileWrite(key(), 70),
    beginAssetFileWrite(key(), 90),
    beginAssetFileWrite(key(), 80),
  ]);
  expect(await usage()).toBe("90");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM storage_write_intents WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(3);
});
it("combines baseline and uncertain receipts by exact key without adding their bytes twice", async () => {
  await observed(key(), 80);
  await limit(100);
  await beginAssetFileWrite(key(), 90);
  await beginAssetFileWrite(key(), 70);
  await beginAssetFileWrite(key("second"), 10);
  expect(await usage()).toBe("100");
  await expect(beginAssetFileWrite(key("third"), 1)).rejects.toMatchObject({
    code: "P7504",
  });
});
it("allows no-growth rewrites and cleanup after lowering a limit below usage", async () => {
  await beginAssetFileWrite(key(), 80);
  await limit(20);
  await beginAssetFileWrite(key(), 80);
  await expect(beginAssetFileWrite(key(), 81)).rejects.toMatchObject({
    code: "P7504",
  });
  await limit(null);
  await beginAssetFileWrite(key("other"), 100);
  expect(await usage()).toBe("180");
});
it("excludes primary source copies and ingress while counting auxiliary originals", async () => {
  await limit(10);
  for (const path of [
    "source",
    "ingress/0",
    "sources/1/attempt/source",
    "outputs/1/attempt/overlay-source.mp4",
    "outputs/1/attempt/test-source.mp4",
  ])
    await beginAssetFileWrite(`assets/${asset}/${path}`, 200);
  await beginAssetFileWrite(
    `assets/${asset}/tracks/track/1/attempt/original`,
    10,
  );
  expect(await usage()).toBe("10");
  await expect(beginAssetFileWrite(key(), 1)).rejects.toMatchObject({
    code: "P7504",
  });
});
it("reserves native auxiliary bytes before a session can commit and rolls back track creation on denial", async () => {
  await limit(0);
  const track = randomUUID();
  await expect(
    transaction(async (db) => {
      await db.query(
        "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name) VALUES($1,$2,'text','en','Quota track')",
        [track, asset],
      );
      await db.query(
        "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,track_id,track_generation) VALUES($1,$2,$3,$4,'fixture',$5,10,$6,1)",
        [
          randomUUID(),
          tenant,
          asset,
          randomUUID(),
          `assets/${asset}/tracks/${track}/uploads/attempt/original`,
          track,
        ],
      );
    }),
  ).rejects.toMatchObject({ code: "P7504" });
  expect(
    (
      await pool.query("SELECT count(*)::int n FROM text_tracks WHERE id=$1", [
        track,
      ])
    ).rows[0].n,
  ).toBe(0);
  expect(await usage()).toBe("0");
});
it("keeps native auxiliary exposure after upload and track deletion, without duplicating a later observation", async () => {
  await limit(100);
  const track = randomUUID(),
    upload = randomUUID(),
    object = `assets/${asset}/tracks/${track}/uploads/${upload}/original`;
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name) VALUES($1,$2,'text','en','Quota track')",
    [track, asset],
  );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,track_id,track_generation) VALUES($1,$2,$3,$4,'fixture',$5,30,$6,1)",
    [upload, tenant, asset, randomUUID(), object, track],
  );
  await observed(object, 30);
  expect(await usage()).toBe("30");
  await pool.query("DELETE FROM text_tracks WHERE id=$1", [track]);
  expect(await usage()).toBe("30");
  expect(
    (
      await pool.query(
        "SELECT writer_finished_at FROM storage_write_intents WHERE id=$1",
        [upload],
      )
    ).rows[0].writer_finished_at,
  ).toBeNull();
});
it("isolates budgets by environment", async () => {
  await limit(1);
  const otherTenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Other quota fixture')",
    [otherTenant],
  );
  const other = await addAsset(otherTenant);
  await beginAssetFileWrite(`assets/${other}/outputs/1/attempt/segment`, 100);
  await beginAssetFileWrite(key(), 1);
  expect(await usage()).toBe("1");
  expect(await usage(otherTenant)).toBe("100");
});
it("releases only causally earlier baselines and confirmed writers while retaining unknown exposure", async () => {
  await observed(key("old"), 30);
  const confirmed = await beginAssetFileWrite(key("old"), 40);
  await finishAssetFileWrite(confirmed);
  await beginAssetFileWrite(key("unknown"), 20);
  const cleanup = await beginAssetPrefixCleanup(`assets/${asset}/outputs/`);
  await observed(key("late"), 10);
  await finishAssetPrefixCleanup(cleanup);
  expect(await usage()).toBe("30");
  expect(
    (
      await pool.query(
        "SELECT object_key FROM storage_object_baselines WHERE asset_id=$1",
        [asset],
      )
    ).rows.map((x) => x.object_key),
  ).toEqual([key("late")]);
});
it("advances storage revision on write, acknowledgement and both cleanup boundaries", async () => {
  const revision = async () =>
    BigInt(
      (
        await pool.query(
          "SELECT revision FROM asset_storage_state WHERE asset_id=$1",
          [asset],
        )
      ).rows[0].revision,
    );
  let before = await revision();
  const id = await beginAssetFileWrite(key(), 1);
  expect(await revision()).toBeGreaterThan(before);
  before = await revision();
  await finishAssetFileWrite(id);
  expect(await revision()).toBeGreaterThan(before);
  before = await revision();
  const cleanup = await beginAssetPrefixCleanup(`assets/${asset}/outputs/`);
  expect(await revision()).toBeGreaterThan(before);
  before = await revision();
  await finishAssetPrefixCleanup(cleanup);
  expect(await revision()).toBeGreaterThan(before);
});
it("preserves configured quotas, receipts, baselines and missing old coverage on migration rerun", async () => {
  await limit(100);
  await beginAssetFileWrite(key(), 30);
  await observed(key(), 20);
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(await usage()).toBe("30");
  expect(
    (
      await pool.query(
        "SELECT max_derived_bytes FROM environment_quotas WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].max_derived_bytes,
  ).toBe("100");
  expect(
    (
      await pool.query(
        "SELECT environment_derived_baseline_missing($1)::text n",
        [legacyTenant],
      )
    ).rows[0].n,
  ).toBe("1");
});

it("captures validated exact object lengths from real paged S3 responses", async () => {
  const { createServer } = await import("node:http");
  const { S3Client } = await import("@aws-sdk/client-s3");
  const { scanUsageStorage } = await import(
    "../packages/core/usage/usage-storage.js"
  );
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://owned.invalid");
    const second = url.searchParams.get("continuation-token") === "next";
    seen.push(url.searchParams.get("prefix")!);
    res.setHeader("content-type", "application/xml");
    res.end(
      `<ListBucketResult><IsTruncated>${!second}</IsTruncated><KeyCount>1</KeyCount>${second ? "" : "<NextContinuationToken>next</NextContinuationToken>"}<Contents><Key>${key(second ? "b" : "a")}</Key><Size>${second ? 9 : 7}</Size></Contents></ListBucketResult>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new S3Client({
    endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    region: "us-east-1",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
  });
  try {
    const result = await scanUsageStorage([`assets/${asset}/`], [], {
      client,
      pageSize: 1,
      captureObjects: true,
    } as Parameters<typeof scanUsageStorage>[2]);
    expect(result).toMatchObject({
      status: "complete",
      bytes: "16",
      pages: 2,
      objects: [
        { key: key("a"), bytes: "7" },
        { key: key("b"), bytes: "9" },
      ],
    });
    expect(seen).toEqual([`assets/${asset}/`, `assets/${asset}/`]);
  } finally {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const baselineModule = "../packages/core/usage/derived-baseline.js";
async function capture() {
  const token = randomUUID();
  await pool.query(
    "UPDATE asset_storage_state SET baseline_at=NULL WHERE asset_id=$1",
    [asset],
  );
  await pool.query(
    "UPDATE video_storage_usage SET status='scanning',processing_token=$2,processing_started_at=now() WHERE asset_id=$1",
    [asset, token],
  );
  const baseline = await import(baselineModule);
  const scope = await baseline.beginDerivedBaseline(
    { id: asset, generation: 1, source_key: `assets/${asset}/source` },
    token,
    [`assets/${asset}/`],
  );
  return { baseline, scope, token };
}
it("includes old derived objects once with receipt overlap and excludes the primary source", async () => {
  const known = await beginAssetFileWrite(key(), 8);
  await finishAssetFileWrite(known);
  const { baseline, scope } = await capture();
  expect(
    await baseline.publishDerivedBaseline(scope, [
      { key: key(), bytes: "7" },
      { key: key("older"), bytes: "9" },
      { key: `assets/${asset}/source`, bytes: "1000" },
    ]),
  ).toBe(true);
  expect(await usage()).toBe("17");
  await expect(limit(17)).resolves.toBeUndefined();
  await expect(beginAssetFileWrite(key("more"), 1)).rejects.toMatchObject({
    code: "P7504",
  });
});
it("does not initialize a baseline when a writer starts during its scan", async () => {
  const { baseline, scope } = await capture();
  await beginAssetFileWrite(key(), 10);
  expect(
    await baseline.publishDerivedBaseline(scope, [
      { key: key("old"), bytes: "3" },
    ]),
  ).toBe(false);
  await expect(limit(100)).rejects.toMatchObject({ code: "P7505" });
  expect(await usage()).toBe("10");
});
it("keeps coverage unknown while an unresolved writer can still change the listing", async () => {
  await beginAssetFileWrite(key(), 10);
  const { scope } = await capture();
  expect(scope).toBeUndefined();
  await expect(limit(100)).rejects.toMatchObject({ code: "P7505" });
});
it("discards a baseline after cleanup begins or the Usage claim is replaced", async () => {
  let current = await capture();
  await beginAssetPrefixCleanup(`assets/${asset}/outputs/`);
  expect(
    await current.baseline.publishDerivedBaseline(current.scope, [
      { key: key(), bytes: "3" },
    ]),
  ).toBe(false);
  current = await capture();
  await pool.query(
    "UPDATE video_storage_usage SET processing_token=$2 WHERE asset_id=$1",
    [asset, randomUUID()],
  );
  expect(
    await current.baseline.publishDerivedBaseline(current.scope, [
      { key: key(), bytes: "3" },
    ]),
  ).toBe(false);
});
it("does not reduce high-water credit through a smaller baseline observation", async () => {
  let current = await capture();
  expect(
    await current.baseline.publishDerivedBaseline(current.scope, [
      { key: key(), bytes: "9" },
    ]),
  ).toBe(true);
  current = await capture();
  expect(
    await current.baseline.publishDerivedBaseline(current.scope, [
      { key: key(), bytes: "2" },
    ]),
  ).toBe(true);
  expect(await usage()).toBe("9");
});
it("rejects out-of-scope or invalid baseline objects without initializing coverage", async () => {
  const current = await capture();
  await expect(
    current.baseline.publishDerivedBaseline(current.scope, [
      { key: "assets/" + randomUUID() + "/other", bytes: "4" },
    ]),
  ).rejects.toThrow();
  await expect(
    current.baseline.publishDerivedBaseline(current.scope, [
      { key: key(), bytes: "-1" },
    ]),
  ).rejects.toThrow();
  await expect(limit(100)).rejects.toMatchObject({ code: "P7505" });
  expect(await usage()).toBe("0");
});
it("accepts a complete empty old baseline as zero and fences it from an older cleanup", async () => {
  const { baseline, scope } = await capture();
  expect(await baseline.publishDerivedBaseline(scope, [])).toBe(true);
  await expect(limit(0)).resolves.toBeUndefined();
  await limit(null);
  const cleanup = await beginAssetPrefixCleanup(`assets/${asset}/outputs/`);
  const later = await capture();
  expect(
    await baseline.publishDerivedBaseline(later.scope, [
      { key: key(), bytes: "9" },
    ]),
  ).toBe(true);
  await finishAssetPrefixCleanup(cleanup);
  expect(await usage()).toBe("9");
});

it("initializes existing-asset coverage through the existing Usage worker publication", async () => {
  const { processUsageScan } = await import("../apps/worker/src/jobs/usage.js");
  await pool.query(
    "UPDATE asset_storage_state SET baseline_at=NULL WHERE asset_id=$1",
    [asset],
  );
  expect(
    await processUsageScan({ assetId: asset, generation: 1 }, async () => ({
      status: "complete",
      bytes: "12",
      observedBytes: "12",
      objectCount: 2,
      pages: 1,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      error: null,
      objects: [
        { key: `assets/${asset}/source`, bytes: "5" },
        { key: key(), bytes: "7" },
      ],
    })),
  ).toBe(true);
  expect(await usage()).toBe("7");
  await expect(limit(7)).resolves.toBeUndefined();
});
it("leaves old coverage unknown when an injected scan has no exact object capture", async () => {
  const { processUsageScan } = await import("../apps/worker/src/jobs/usage.js");
  await pool.query(
    "UPDATE asset_storage_state SET baseline_at=NULL WHERE asset_id=$1",
    [asset],
  );
  expect(
    await processUsageScan({ assetId: asset, generation: 1 }, async () => ({
      status: "complete",
      bytes: "0",
      observedBytes: "0",
      objectCount: 0,
      pages: 1,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      error: null,
    })),
  ).toBe(true);
  await expect(limit(0)).rejects.toMatchObject({ code: "P7505" });
});

it.each([
  ["missing completion flag", "<KeyCount>0</KeyCount>", "error"],
  [
    "wrong count",
    "<IsTruncated>false</IsTruncated><KeyCount>2</KeyCount>",
    "error",
  ],
  [
    "nested delimiter grouping",
    "<IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>nested/</Prefix></CommonPrefixes>",
    "error",
  ],
  [
    "foreign key",
    "<IsTruncated>false</IsTruncated><Contents><Key>foreign/key</Key><Size>1</Size></Contents>",
    "error",
  ],
  [
    "negative size",
    "<IsTruncated>false</IsTruncated><Contents><Key>KEY</Key><Size>-1</Size></Contents>",
    "error",
  ],
  ["missing next cursor", "<IsTruncated>true</IsTruncated>", "partial"],
  [
    "repeated next cursor",
    "<IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken>",
    "partial",
  ],
] as const)(
  "never publishes captured objects for %s",
  async (_name, xml, status) => {
    const { createServer } = await import("node:http");
    const { S3Client } = await import("@aws-sdk/client-s3");
    const { scanUsageStorage } = await import(
      "../packages/core/usage/usage-storage.js"
    );
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/xml");
      res.end(
        "<ListBucketResult>" +
          xml.replace("KEY", key()) +
          "</ListBucketResult>",
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const client = new S3Client({
      endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      region: "us-east-1",
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
    });
    try {
      const result = await scanUsageStorage([`assets/${asset}/`], [], {
        client,
        captureObjects: true,
      });
      expect(result.status).toBe(status);
      expect(result.objects).toBeUndefined();
      expect(result.bytes).toBeNull();
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

let api: import("fastify").FastifyInstance | undefined;
async function apiSession() {
  if (!api) api = await (await import("../apps/api/src/app.js")).buildApp();
  const { createHash, randomBytes } = await import("node:crypto");
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const org = randomUUID();
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Derived quota API fixture')",
    [org],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Quota fixture')",
    [tenant, org],
  );
  const sessions: Record<string, Record<string, string>> = {};
  for (const role of ["admin", "viewer", "outsider"]) {
    const user = randomUUID(),
      token = randomBytes(32).toString("base64url"),
      csrf = randomUUID();
    await pool.query(
      "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,$3,'unused')",
      [user, user + "@example.test", role],
    );
    if (role !== "outsider")
      await pool.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
        [org, user, role],
      );
    await pool.query(
      "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [digest(token), user, digest(csrf)],
    );
    sessions[role] = {
      cookie: "orilla_session=" + token,
      "x-csrf-token": csrf,
      origin: config.webOrigin,
    };
  }
  const token = randomUUID();
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(token),
    tenant,
  ]);
  return {
    app: api,
    sessions,
    authorization: "Bearer " + token,
    path: `/dashboard/environments/${tenant}/quotas`,
  };
}
it("API derived quota reads exact strings and preserves an omitted limit", async () => {
  const { app, sessions, path, authorization } = await apiSession();
  await beginAssetFileWrite(key(), 30);
  let response = await app.inject({
    method: "PUT",
    url: path,
    headers: sessions.admin,
    payload: {
      max_assets: null,
      max_active_ingests: null,
      max_derived_bytes: 40,
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().data).toMatchObject({
    max_derived_bytes: "40",
    derived_bytes_reserved: "30",
    derived_baseline_missing: "0",
  });
  response = await app.inject({
    method: "PUT",
    url: path,
    headers: sessions.admin,
    payload: { max_assets: 20, max_active_ingests: 1 },
  });
  expect(response.json().data.max_derived_bytes).toBe("40");
  response = await app.inject({
    url: "/v1/quotas",
    headers: { authorization },
  });
  expect(response.json().data.derived_bytes_reserved).toBe("30");
  response = await app.inject({
    method: "PUT",
    url: path,
    headers: sessions.admin,
    payload: {
      max_assets: null,
      max_active_ingests: null,
      max_derived_bytes: null,
    },
  });
  expect(response.json().data.max_derived_bytes).toBeNull();
});
it("API derived quota reports unknown baseline without claiming zero and rejects activation with a useful code", async () => {
  const { app, sessions, path } = await apiSession();
  await pool.query(
    "UPDATE asset_storage_state SET baseline_at=NULL WHERE asset_id=$1",
    [asset],
  );
  const read = await app.inject({ url: path, headers: sessions.viewer });
  expect(read.json().data).toMatchObject({
    derived_bytes_reserved: null,
    derived_baseline_missing: "1",
  });
  const response = await app.inject({
    method: "PUT",
    url: path,
    headers: sessions.admin,
    payload: {
      max_assets: null,
      max_active_ingests: null,
      max_derived_bytes: 0,
    },
  });
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json().code).toBe("ENVIRONMENT_DERIVED_INVENTORY_PENDING");
});
it("API derived quota keeps admin, membership, CSRF and integer validation guards", async () => {
  const { app, sessions, path } = await apiSession();
  const payload = {
    max_assets: null,
    max_active_ingests: null,
    max_derived_bytes: 0,
  };
  for (const role of ["viewer", "outsider"]) {
    const response = await app.inject({
      method: "PUT",
      url: path,
      headers: sessions[role],
      payload,
    });
    expect([403, 404]).toContain(response.statusCode);
  }
  const noCsrf = { ...sessions.admin };
  delete noCsrf["x-csrf-token"];
  expect(
    (await app.inject({ method: "PUT", url: path, headers: noCsrf, payload }))
      .statusCode,
  ).toBe(403);
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(
      (
        await app.inject({
          method: "PUT",
          url: path,
          headers: sessions.admin,
          payload: { ...payload, max_derived_bytes: value },
        })
      ).statusCode,
    ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: path,
        headers: sessions.admin,
        payload,
      })
    ).statusCode,
  ).toBe(200);
});

it("API derived quota denies native track upload before S3 and rolls back track, session and events", async () => {
  const { app, authorization } = await apiSession();
  await limit(0);
  const response = await app.inject({
    method: "POST",
    url: `/v1/assets/${asset}/text-uploads`,
    headers: { authorization, "idempotency-key": randomUUID() },
    payload: {
      filename: "owned.vtt",
      sizeBytes: 10,
      contentType: "text/vtt",
      fingerprint: "a".repeat(64),
      text_type: "subtitles",
      language_code: "en",
      name: "Owned quota fixture",
    },
  });
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json().code).toBe("ENVIRONMENT_DERIVED_LIMIT");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM text_tracks WHERE asset_id=$1",
        [asset],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM uploads WHERE asset_id=$1",
        [asset],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM storage_write_intents WHERE asset_id=$1",
        [asset],
      )
    ).rows[0].n,
  ).toBe(0);
});

it.each([
  "encoding",
  "track",
  "static",
  "master",
  "image",
  "legacy",
  "legacy-uncertain",
] as const)(
  "reports a derived budget denial without re-encoding retries in the %s worker",
  async (family) => {
    const { createServer } = await import("node:http");
    const { S3Client } = await import("@aws-sdk/client-s3");
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const storage = await import("../packages/core/infrastructure/storage.js");
    const objects = new Map<string, Buffer>();
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://owned.invalid");
      res.setHeader("content-type", "application/xml");
      if (url.searchParams.get("list-type") === "2") {
        res.end(
          "<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>",
        );
        return;
      }
      if (req.method === "GET") {
        res.setHeader("content-type", "application/octet-stream");
        res.end("owned source");
        return;
      }
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        objects.set(url.pathname, Buffer.concat(chunks));
        res.end();
        return;
      }
      res.statusCode = 400;
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const client = new S3Client({
      endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      region: "us-east-1",
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
    });
    vi.spyOn(storage.s3, "send").mockImplementation(async (...args) => {
      const result = await Reflect.apply(client.send, client, args);
      if (
        family === "legacy-uncertain" &&
        args[0].constructor.name === "PutObjectCommand"
      )
        result.$metadata.attempts = 2;
      return result;
    });
    vi.spyOn(storage.s3Cleanup, "send").mockImplementation((...args) =>
      Reflect.apply(client.send, client, args),
    );
    const job = <T>(data: T) =>
      ({
        data,
        retryCount: 0,
        retryLimit: 3,
      }) as import("pg-boss").JobWithMetadata<T>;
    await limit(family === "legacy-uncertain" ? 5 : 0);
    let table = "assets",
      column = "id",
      id = asset,
      attemptTable: string | undefined;
    try {
      if (family === "encoding") {
        await pool.query("UPDATE assets SET status='processing' WHERE id=$1", [
          asset,
        ]);
        const media = await import("../packages/media/processing/encode.js");
        vi.spyOn(media, "encodeVideo").mockImplementation(
          async (_source, directory) => {
            await mkdir(directory, { recursive: true });
            await writeFile(join(directory, "segment.m4s"), "owned");
            return {
              directory,
              files: ["segment.m4s"],
              duration: 1,
              variants: [],
              hasAudio: false,
              audioChannels: 0,
            };
          },
        );
        await expect(
          (await import("../apps/worker/src/jobs/encoding.js")).processEncoding(
            job({ assetId: asset, generation: 1 }),
          ),
        ).resolves.toBeUndefined();
      } else if (family === "track") {
        table = "text_tracks";
        attemptTable = "track_attempts";
        id = randomUUID();
        await pool.query(
          "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name,source_text) VALUES($1,$2,'text','en','Quota worker','WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nOwned\n')",
          [id, asset],
        );
        await expect(
          (await import("../apps/worker/src/jobs/tracks.js")).processTrack(
            job({ trackId: id, generation: 1 }),
          ),
        ).resolves.toBeUndefined();
      } else if (family === "static") {
        table = "static_renditions";
        attemptTable = "static_attempts";
        id = randomUUID();
        await pool.query(
          "INSERT INTO static_renditions(id,asset_id,resolution,name) VALUES($1,$2,'highest','highest.mp4')",
          [id, asset],
        );
        await expect(
          (
            await import("../apps/worker/src/jobs/renditions.js")
          ).processRendition(
            job({ renditionId: id, generation: 1 }),
            async (_source, path) => {
              await writeFile(path, "owned");
              return {
                width: 10,
                height: 10,
                filesize: 5,
                bitrate: 1,
                resolutionTier: "1080p",
              };
            },
          ),
        ).resolves.toBeUndefined();
      } else if (family === "master") {
        table = "master_exports";
        attemptTable = "master_attempts";
        id = randomUUID();
        await pool.query(
          "INSERT INTO master_exports(id,asset_id,asset_generation) VALUES($1,$2,1)",
          [id, asset],
        );
        await expect(
          (await import("../apps/worker/src/jobs/master.js")).processMaster(
            job({ exportId: id, generation: 1 }),
            async (_source, path) => {
              await writeFile(path, "owned");
            },
          ),
        ).resolves.toBeUndefined();
      } else if (family === "image") {
        table = "image_cache";
        attemptTable = "image_attempts";
        id = randomUUID();
        await pool.query(
          `INSERT INTO image_cache(id,asset_id,generation,cache_key,options) VALUES($1,$2,1,'fixture','{"kind":"thumbnail","format":"png","duration":1}')`,
          [id, asset],
        );
        await expect(
          (await import("../apps/worker/src/jobs/images.js")).processImage(
            job({ imageId: id }),
            async (_source, path) => {
              await writeFile(path, "owned");
              return { width: 10, height: 10 };
            },
          ),
        ).resolves.toBeUndefined();
      } else {
        table = "legacy_mp4_exports";
        column = "asset_id";
        attemptTable = "legacy_mp4_attempts";
        await pool.query(
          "INSERT INTO legacy_mp4_exports(asset_id,mode,status,asset_generation) VALUES($1,'standard','preparing',1)",
          [asset],
        );
        await expect(
          (
            await import("../apps/worker/src/jobs/legacy-mp4.js")
          ).processLegacyMP4(
            job({ assetId: asset, generation: 1 }),
            async (_source, directory) => {
              await writeFile(join(directory, "high.mp4"), "owned");
              if (family === "legacy-uncertain")
                await writeFile(join(directory, "other.mp4"), "owned");
              return [
                {
                  name: "high.mp4",
                  ext: "mp4" as const,
                  bitrate: 1,
                  filesize: "5",
                },
                ...(family === "legacy-uncertain"
                  ? [
                      {
                        name: "other.mp4",
                        ext: "mp4" as const,
                        bitrate: 1,
                        filesize: "5",
                      },
                    ]
                  : []),
              ];
            },
          ),
        ).resolves.toBeUndefined();
      }
      expect(
        (
          await pool.query(
            `SELECT status,error_code FROM ${table} WHERE ${column}=$1`,
            [id],
          )
        ).rows[0],
      ).toMatchObject({
        status: "errored",
        error_code: "ENVIRONMENT_DERIVED_LIMIT",
      });
      if (attemptTable) {
        expect(
          (
            await pool.query(
              `SELECT writer_finished_at IS NOT NULL finished FROM ${attemptTable} WHERE starts_with(output_prefix,$1)`,
              [`assets/${asset}/`],
            )
          ).rows[0].finished,
        ).toBe(family !== "legacy-uncertain");
      }
      expect(objects.size).toBe(family === "legacy-uncertain" ? 1 : 0);
      expect(await usage()).toBe(family === "legacy-uncertain" ? "5" : "0");
    } finally {
      vi.restoreAllMocks();
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
it("denies new exposure when coverage is lost under an already finite quota", async () => {
  await limit(100);
  await pool.query(
    "UPDATE asset_storage_state SET baseline_at=NULL WHERE asset_id=$1",
    [asset],
  );
  await expect(beginAssetFileWrite(key(), 1)).rejects.toMatchObject({
    code: "P7505",
  });
});

it("requeues the same image after a quota increase using its existing bounded retry path", async () => {
  const { serveAssetImage } = await import(
    "../apps/api/src/modules/playback/image-response.js"
  );
  await pool.query("UPDATE assets SET duration=1 WHERE id=$1", [asset]);
  const ownedAsset = (
    await pool.query("SELECT * FROM assets WHERE id=$1", [asset])
  ).rows[0];
  const req = { raw: { aborted: true } } as import("fastify").FastifyRequest;
  const reply = {
    raw: { destroyed: false },
    header() {
      return this;
    },
  } as unknown as import("fastify").FastifyReply;
  const options = {
    asset: ownedAsset,
    kind: "thumbnail" as const,
    extension: "png",
    params: {},
    imageUrl: () => "",
    reauthorize: async () => ownedAsset,
  };
  await serveAssetImage(req, reply, options);
  await limit(0);
  await pool.query(
    "UPDATE image_cache SET status='errored',error_code='ENVIRONMENT_DERIVED_LIMIT',sent_at=now()-interval '6 minutes' WHERE asset_id=$1",
    [asset],
  );
  await limit(100);
  await expect(serveAssetImage(req, reply, options)).resolves.toBeUndefined();
  expect(
    (
      await pool.query(
        "SELECT status,error_code FROM image_cache WHERE asset_id=$1",
        [asset],
      )
    ).rows[0],
  ).toEqual({ status: "preparing", error_code: null });
});
it("locks storage state before touching a baseline-only cleanup batch", async () => {
  await observed(key(), 10);
  const scope = await beginAssetPrefixCleanup(`assets/${asset}/outputs/`);
  const blocker = await pool.connect(),
    probe = await pool.connect();
  let cleanup: Promise<{ ok: boolean; error?: unknown }> | undefined;
  let probeError: string | undefined;
  try {
    await blocker.query("BEGIN");
    const pid = (await blocker.query("SELECT pg_backend_pid() pid")).rows[0]
      .pid;
    await blocker.query(
      "SELECT 1 FROM asset_storage_state WHERE asset_id=$1 FOR UPDATE",
      [asset],
    );
    cleanup = finishAssetPrefixCleanup(scope).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    const deadline = Date.now() + 180;
    let waiting = false;
    do {
      waiting = (
        await pool.query(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))) waiting",
          [pid],
        )
      ).rows[0].waiting;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 2));
    } while (!waiting && Date.now() < deadline);
    expect(waiting).toBe(true);
    await probe.query("BEGIN");
    try {
      await probe.query(
        "SELECT 1 FROM storage_object_baselines WHERE asset_id=$1 FOR UPDATE NOWAIT",
        [asset],
      );
    } catch (error) {
      probeError = (error as { code: string }).code;
    }
  } finally {
    await probe.query("ROLLBACK");
    probe.release();
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  expect(await cleanup).toMatchObject({ ok: true });
  expect(probeError).toBeUndefined();
});
it("acknowledges a no-PUT quota exit in a shared audio presentation", async () => {
  const storage = await import("../packages/core/infrastructure/storage.js");
  const media = await import("../packages/media/audio/audio-presentation.js");
  const { ensureAudioPresentation } = await import(
    "../apps/worker/src/jobs/audio-presentation.js"
  );
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  vi.spyOn(storage.s3Cleanup, "send").mockImplementation(async (command) => {
    if (command instanceof ListObjectsV2Command)
      return { IsTruncated: false, Contents: [], KeyCount: 0 } as never;
    throw Error("Unexpected remote effect");
  });
  vi.spyOn(media, "splitAudioPresentation").mockImplementation(
    async (_source, _variants, directory) => {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "audio.m3u8"), "owned");
      return ["audio.m3u8"];
    },
  );
  await limit(0);
  const value = (await pool.query("SELECT * FROM assets WHERE id=$1", [asset]))
    .rows[0];
  try {
    await expect(
      ensureAudioPresentation(value, new AbortController().signal),
    ).rejects.toMatchObject({ code: "P7504" });
    expect(
      (
        await pool.query(
          "SELECT writer_finished_at IS NOT NULL finished FROM audio_presentation_attempts WHERE asset_id=$1",
          [asset],
        )
      ).rows[0].finished,
    ).toBe(true);
  } finally {
    vi.restoreAllMocks();
  }
});
it("retains declared exposure from native auxiliary sessions created before migration", async () => {
  expect(
    (
      await pool.query(
        "SELECT bytes,writer_finished_at,asset_id FROM storage_write_intents WHERE id=$1",
        [legacyUpload],
      )
    ).rows[0],
  ).toEqual({ bytes: "17", writer_finished_at: null, asset_id: legacyAsset });
  expect(await usage(legacyTenant)).toBe("17");
});
it("makes a newly unknown old baseline due on the existing scan without rescheduling it on rerun", async () => {
  expect(
    (
      await pool.query(
        "SELECT next_scan_at<=now() due FROM video_storage_usage WHERE asset_id=$1",
        [legacyAsset],
      )
    ).rows[0].due,
  ).toBe(true);
  await pool.query(
    "UPDATE video_storage_usage SET next_scan_at=now()+interval '1 hour' WHERE asset_id=$1",
    [legacyAsset],
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect(
    (
      await pool.query(
        "SELECT next_scan_at>now() future FROM video_storage_usage WHERE asset_id=$1",
        [legacyAsset],
      )
    ).rows[0].future,
  ).toBe(true);
});
it("reruns native backfill without readmitting a receipt already confirmed cleaned at a lowered quota", async () => {
  const track = randomUUID(),
    upload = randomUUID(),
    prefix = `assets/${asset}/tracks/${track}/uploads/${upload}/`;
  await pool.query(
    "INSERT INTO text_tracks(id,asset_id,track_type,language_code,name) VALUES($1,$2,'text','en','Cleaned native fixture')",
    [track, asset],
  );
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,size_bytes,track_id) VALUES($1,$2,$3,$4,'fixture',$5,17,$6)",
    [upload, tenant, asset, randomUUID(), prefix + "original", track],
  );
  await finishAssetFileWrite(upload);
  await finishAssetPrefixCleanup(await beginAssetPrefixCleanup(prefix));
  await limit(0);
  await expect(
    pool.query(await readFile("packages/core/schema.sql", "utf8")),
  ).resolves.toBeDefined();
  await pool.query("DELETE FROM storage_write_intents WHERE id=$1", [upload]);
  await expect(
    pool.query(await readFile("packages/core/schema.sql", "utf8")),
  ).resolves.toBeDefined();
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM storage_write_intents WHERE id=$1",
        [upload],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(await usage()).toBe("0");
});
it.each(["generation", "source"] as const)(
  "rejects an old baseline after its %s identity changes",
  async (field) => {
    const { baseline, scope } = await capture();
    if (field === "generation")
      await pool.query("UPDATE assets SET generation=2 WHERE id=$1", [asset]);
    else
      await pool.query("UPDATE assets SET source_key=$2 WHERE id=$1", [
        asset,
        `assets/${asset}/sources/2/changed/source`,
      ]);
    expect(
      await baseline.publishDerivedBaseline(scope, [
        { key: key(), bytes: "9" },
      ]),
    ).toBe(false);
    await expect(limit(100)).rejects.toMatchObject({ code: "P7505" });
  },
);
