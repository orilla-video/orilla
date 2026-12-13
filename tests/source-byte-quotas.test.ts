import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";
const fixture = vi.hoisted(() => ({
  database: "sourcequota_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
}));
vi.mock("../packages/core/infrastructure/db.js", async () => {
  const { default: pg } = await import("pg");
  const { config } = await import("../packages/core/infrastructure/config.js");
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + fixture.database;
  const pool = new pg.Pool({ connectionString: url.href });
  return {
    pool,
    transaction: async (fn: (db: pg.PoolClient) => Promise<unknown>) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
});
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { buildApp } from "../apps/api/src/app.js";
import { s3, s3Cleanup } from "../packages/core/infrastructure/storage.js";
import { ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { processEncoding } from "../apps/worker/src/jobs/encoding.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
const admin = new pg.Pool({ connectionString: config.databaseUrl });
const app = await buildApp();
const legacyTenant = randomUUID();
let tenant: string, key: string;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
beforeEach(() => {
  vi.spyOn(s3Cleanup, "send").mockImplementation((...args) =>
    Reflect.apply(s3.send, s3, args),
  );
});
beforeAll(async () => {
  if (new URL(config.databaseUrl).hostname !== "127.0.0.1")
    throw Error("Loopback fixtures only");
  await admin.query(`CREATE DATABASE "${fixture.database}"`);
  const schema = await readFile("packages/core/schema.sql", "utf8");
  await pool.query(
    schema.slice(0, schema.indexOf("-- Primary-source admission budget.")),
  );
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Legacy source quota fixture')",
    [legacyTenant],
  );
  await asset(32, "ready", randomUUID(), legacyTenant);
  await asset(0, "processing", randomUUID(), legacyTenant);
  await pool.query(schema);
});
beforeEach(async () => {
  tenant = randomUUID();
  key = randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Source quota fixture')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    hash(key),
    tenant,
  ]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
  await admin.query(
    `DROP DATABASE IF EXISTS "${fixture.database}" WITH (FORCE)`,
  );
  await admin.end();
});
it("exposes an unlimited source budget and zero reservation by default", async () => {
  const response = await app.inject({
    url: "/v1/quotas",
    headers: { authorization: "Bearer " + key },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data.max_source_bytes).toBeNull();
  expect(response.json().data.source_bytes_reserved).toBe("0");
});

const apiHeaders = () => ({ authorization: "Bearer " + key });
async function limit(bytes: number | null) {
  await pool.query(
    "UPDATE environment_quotas SET max_source_bytes=$2 WHERE tenant_id=$1",
    [tenant, bytes],
  );
}
async function usage(owner = tenant) {
  return (
    await pool.query("SELECT environment_source_byte_usage($1)::text bytes", [
      owner,
    ])
  ).rows[0].bytes;
}
async function asset(
  size: number,
  status = "uploading",
  id = randomUUID(),
  owner = tenant,
) {
  return (
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Source quota fixture','fixture.mp4',$4,$5,$6) RETURNING *",
      [id, owner, randomUUID(), status, `unwritten/${id}`, size],
    )
  ).rows[0];
}
async function direct(total: number | null = null, expires = 3600) {
  return (
    await pool.query(
      "INSERT INTO direct_uploads(id,tenant_id,reserved_asset_id,token_hash,cors_origin,settings,timeout,expires_at,total) VALUES($1,$2,$3,'fixture','*','{}',3600,now()+$4::int*interval '1 second',$5) RETURNING *",
      [randomUUID(), tenant, randomUUID(), expires, total],
    )
  ).rows[0];
}
it("serializes simultaneous known-size admissions against one remaining budget", async () => {
  await limit(100);
  const results = await Promise.allSettled([asset(80), asset(80)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    (results.find((r) => r.status === "rejected") as PromiseRejectedResult)
      .reason.code,
  ).toBe("P7503");
  expect(await usage()).toBe("80");
});
it("shares byte credit between simultaneous native assets and unknown direct reservations", async () => {
  await limit(100);
  const results = await Promise.allSettled([asset(80), direct()]);
  expect(results.some((r) => r.status === "fulfilled")).toBe(true);
  expect(await usage()).toBe("100");
  const pending = (
    await pool.query(
      "SELECT source_reserved_bytes FROM direct_uploads WHERE tenant_id=$1",
      [tenant],
    )
  ).rows;
  expect(pending).toHaveLength(1);
});
it("rejects a native upload at zero budget before creating a session or object", async () => {
  await limit(0);
  const response = await app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { ...apiHeaders(), "idempotency-key": randomUUID() },
    payload: {
      filename: "fixture.mp4",
      sizeBytes: 1,
      contentType: "video/mp4",
      title: "Fixture",
    },
  });
  expect(response.statusCode).toBe(409);
  expect(response.json().code).toBe("ENVIRONMENT_SOURCE_LIMIT");
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM assets WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM uploads WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(0);
});
it("reserves unknown URL imports once and preserves replay and completion after limits drop", async () => {
  await limit(100);
  const idempotency = randomUUID();
  const request = () =>
    app.inject({
      method: "POST",
      url: "/v1/assets/import",
      headers: { ...apiHeaders(), "idempotency-key": idempotency },
      payload: { url: "https://example.test/video.mp4" },
    });
  const first = await request();
  expect(first.statusCode).toBe(201);
  expect(await usage()).toBe("100");
  await limit(0);
  const replay = await request();
  expect(replay.statusCode).toBe(201);
  expect(replay.json().id).toBe(first.json().id);
  await pool.query(
    "UPDATE assets SET source_size=40,source_ingested_at=now(),source_url=NULL WHERE id=$1",
    [first.json().id],
  );
  expect(await usage()).toBe("40");
  const denied = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: { ...apiHeaders(), "idempotency-key": randomUUID() },
    payload: { url: "https://example.test/another.m3u8" },
  });
  expect(denied.statusCode).toBe(409);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM job_outbox WHERE asset_id=$1",
        [first.json().id],
      )
    ).rows[0].n,
  ).toBe(1);
});
it("transfers direct-upload credit without double counting after an administrator lowers the budget", async () => {
  await limit(100);
  const pending = await direct();
  await limit(0);
  await pool.query("UPDATE direct_uploads SET total=50 WHERE id=$1", [
    pending.id,
  ]);
  await asset(50, "processing", pending.reserved_asset_id);
  expect(await usage()).toBe("50");
  await pool.query(
    "UPDATE direct_uploads SET status='asset_created',asset_id=reserved_asset_id WHERE id=$1",
    [pending.id],
  );
  expect(await usage()).toBe("50");
});
it("keeps source bytes through deletion cleanup and readmits failed unknown imports only with free budget", async () => {
  await limit(100);
  const unknown = await asset(0, "processing");
  await pool.query("UPDATE assets SET status='errored' WHERE id=$1", [
    unknown.id,
  ]);
  expect(await usage()).toBe("0");
  const retained = await asset(100, "ready");
  await expect(
    pool.query("UPDATE assets SET status='processing' WHERE id=$1", [
      unknown.id,
    ]),
  ).rejects.toMatchObject({ code: "P7503" });
  await pool.query("UPDATE assets SET status='deleting' WHERE id=$1", [
    retained.id,
  ]);
  expect(await usage()).toBe("100");
  await pool.query("UPDATE assets SET status='deleted' WHERE id=$1", [
    retained.id,
  ]);
  await pool.query("UPDATE assets SET status='processing' WHERE id=$1", [
    unknown.id,
  ]);
  expect(await usage()).toBe("100");
});
it("releases cancelled/expired direct credit and checks renewed expired reservations again", async () => {
  await limit(100);
  const cancelled = await direct(40);
  const expired = await direct(40, -1);
  await direct(60);
  expect(await usage()).toBe("100");
  await pool.query("UPDATE direct_uploads SET status='cancelled' WHERE id=$1", [
    cancelled.id,
  ]);
  await asset(40);
  expect(await usage()).toBe("100");
  await expect(
    pool.query(
      "UPDATE direct_uploads SET expires_at=now()+interval '1 hour' WHERE id=$1",
      [expired.id],
    ),
  ).rejects.toMatchObject({ code: "P7503" });
});
it("reserves canonical-source growth atomically and shrinks only when size becomes authoritative", async () => {
  await limit(100);
  const source = await asset(40, "processing");
  await pool.query(
    "UPDATE assets SET source_reserved_bytes=GREATEST(source_reserved_bytes,80) WHERE id=$1",
    [source.id],
  );
  expect(await usage()).toBe("80");
  await pool.query("UPDATE assets SET source_size=70 WHERE id=$1", [source.id]);
  expect(await usage()).toBe("70");
  await limit(60);
  await expect(
    pool.query("UPDATE assets SET source_reserved_bytes=120 WHERE id=$1", [
      source.id,
    ]),
  ).rejects.toMatchObject({ code: "P7503" });
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [source.id]);
  expect(await usage()).toBe("70");
});
it.each([40, 70])(
  "preserves canonical growth credit until authoritative completion at %s bytes",
  async (finalSize) => {
    await limit(100);
    const source = await asset(40, "processing");
    await pool.query("UPDATE assets SET source_reserved_bytes=80 WHERE id=$1", [
      source.id,
    ]);
    await pool.query(
      "UPDATE assets SET source_reserved_bytes=GREATEST(source_reserved_bytes,70) WHERE id=$1",
      [source.id],
    );
    expect(await usage()).toBe("80");
    await pool.query("UPDATE assets SET status='processing' WHERE id=$1", [
      source.id,
    ]);
    expect(await usage()).toBe("80");
    await limit(0);
    await pool.query(
      "UPDATE assets SET source_size=$2,status='ready' WHERE id=$1",
      [source.id, finalSize],
    );
    expect(await usage()).toBe(String(finalSize));
  },
);
it("isolates byte reservations between environments", async () => {
  await limit(1);
  await asset(1);
  const other = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Other source quota fixture')",
    [other],
  );
  await asset(123, "ready", randomUUID(), other);
  expect(await usage()).toBe("1");
  expect(await usage(other)).toBe("123");
});

afterEach(() => vi.restoreAllMocks());
async function compat() {
  const id = randomUUID(),
    secret = randomBytes(24).toString("hex");
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [id, hashSecret(secret), tenant, ["video:read", "video:write"]],
  );
  return {
    authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
  };
}
async function session(role = "admin") {
  let org = (
    await pool.query("SELECT organization_id FROM environments WHERE id=$1", [
      tenant,
    ])
  ).rows[0]?.organization_id;
  if (!org) {
    org = randomUUID();
    await pool.query(
      "INSERT INTO organizations(id,name) VALUES($1,'Source quota fixture')",
      [org],
    );
    await pool.query(
      "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Fixture')",
      [tenant, org],
    );
  }
  const user = randomUUID(),
    token = randomBytes(32).toString("base64url"),
    csrf = randomUUID();
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Source quota fixture','unused')",
    [user, user + "@example.test"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,$3)",
    [org, user, role],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [hash(token), user, hash(csrf)],
  );
  return {
    cookie: "orilla_session=" + token,
    "x-csrf-token": csrf,
    origin: config.webOrigin,
  };
}
it.each([false, true])(
  "rejects direct source growth before S3 writes (unknown total: %s)",
  async (unknown) => {
    const bytes = 256 * 1024;
    await limit(bytes - 1);
    const created = await app.inject({
      method: "POST",
      url: "/video/v1/uploads",
      headers: await compat(),
      payload: { cors_origin: "*" },
    });
    expect(created.statusCode).toBe(201);
    const endpoint = new URL(created.json().data.url);
    const send = vi
      .spyOn(s3, "send")
      .mockRejectedValue(
        new Error("No object calls allowed in rejected source fixture"),
      );
    const response = await app.inject({
      method: "PUT",
      url: endpoint.pathname + endpoint.search,
      headers: {
        "content-type": "application/octet-stream",
        ...(unknown ? { "content-range": `bytes 0-${bytes - 1}/*` } : {}),
      },
      payload: Buffer.alloc(bytes),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.type).toBe("ENVIRONMENT_SOURCE_LIMIT");
    expect(send).not.toHaveBeenCalled();
    const row = (
      await pool.query(
        "SELECT received,total FROM direct_uploads WHERE id=$1",
        [created.json().data.id],
      )
    ).rows[0];
    expect(row).toEqual({ received: "0", total: null });
  },
);
it("bounds an actual worker import by its allocation and releases failed unknown source credit", async () => {
  await limit(100);
  const source = await asset(0, "processing");
  await pool.query(
    "UPDATE assets SET source_url='https://example.test/fixture.mp4' WHERE id=$1",
    [source.id],
  );
  const send = vi
    .spyOn(s3, "send")
    .mockImplementation(async (command: unknown) => {
      if (command instanceof ListObjectsV2Command)
        return { Contents: [], IsTruncated: false } as never;
      throw Error("Worker attempted to publish bytes after a rejected source");
    });
  const ingest = vi.fn(
    async (_address: string, path: string, options?: { maxBytes?: number }) => {
      expect(options?.maxBytes).toBe(100);
      await writeFile(path, Buffer.alloc(101));
      return 101;
    },
  );
  await processEncoding(
    {
      data: { assetId: source.id, generation: 1 },
      retryCount: 0,
      retryLimit: 0,
    } as never,
    ingest,
  );
  const saved = (
    await pool.query(
      "SELECT status,error_code,source_reserved_bytes,processing_token FROM assets WHERE id=$1",
      [source.id],
    )
  ).rows[0];
  expect(saved).toEqual({
    status: "errored",
    error_code: "ENVIRONMENT_SOURCE_LIMIT",
    source_reserved_bytes: "0",
    processing_token: null,
  });
  expect(ingest).toHaveBeenCalledTimes(1);
  expect(
    send.mock.calls.every(
      ([command]) => command instanceof ListObjectsV2Command,
    ),
  ).toBe(true);
});
it("charges independent clips and replays their admission after limits drop", async () => {
  const parent = await asset(32, "ready");
  await pool.query("UPDATE assets SET duration=10 WHERE id=$1", [parent.id]);
  const request = {
    method: "POST" as const,
    url: `/v1/assets/${parent.id}/clips`,
    headers: { ...apiHeaders(), "idempotency-key": randomUUID() },
    payload: { title: "Independent clip", start_time: 1, end_time: 3 },
  };
  await limit(32);
  const denied = await app.inject(request);
  expect(denied.statusCode).toBe(409);
  expect(denied.json().code).toBe("ENVIRONMENT_SOURCE_LIMIT");
  await limit(100);
  const admitted = await app.inject(request);
  expect(admitted.statusCode).toBe(201);
  const id = admitted.json().id;
  expect(await usage()).toBe("100");
  await limit(0);
  const replay = await app.inject(request);
  expect(replay.statusCode).toBe(201);
  expect(replay.json().id).toBe(id);
  await pool.query("UPDATE assets SET source_size=16 WHERE id=$1", [id]);
  expect(await usage()).toBe("48");
});
it("rejects a compatible direct reservation at zero budget", async () => {
  await limit(0);
  const response = await app.inject({
    method: "POST",
    url: "/video/v1/uploads",
    headers: await compat(),
    payload: { cors_origin: "*" },
  });
  expect(response.statusCode).toBe(409);
  expect(response.json().error.type).toBe("ENVIRONMENT_SOURCE_LIMIT");
  expect(
    (
      await pool.query("SELECT id FROM direct_uploads WHERE tenant_id=$1", [
        tenant,
      ])
    ).rowCount,
  ).toBe(0);
});
it("accepts an admitted chunk after limits drop without waiting for the environment quota lock", async () => {
  const bytes = 256 * 1024;
  await limit(bytes + 100);
  const created = await app.inject({
    method: "POST",
    url: "/video/v1/uploads",
    headers: await compat(),
    payload: { cors_origin: "*" },
  });
  expect(created.statusCode).toBe(201);
  const endpoint = new URL(created.json().data.url);
  await limit(0);
  const send = vi
    .spyOn(s3, "send")
    .mockImplementation(async (command: unknown) => {
      if (command instanceof PutObjectCommand)
        return { ETag: "fixture" } as never;
      throw Error("Unexpected object operation in admitted-chunk fixture");
    });
  const lock = await pool.connect();
  let request: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await lock.query("BEGIN");
    await lock.query(
      "SELECT 1 FROM environment_quotas WHERE tenant_id=$1 FOR UPDATE",
      [tenant],
    );
    request = Promise.resolve(
      app.inject({
        method: "PUT",
        url: endpoint.pathname + endpoint.search,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `bytes 0-${bytes - 1}/*`,
          "x-orilla-upload-protocol": "range-v1",
        },
        payload: Buffer.alloc(bytes),
      }),
    );
    const response = (await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Within-credit chunk waited for quota lock")),
          1500,
        );
      }),
    ])) as Awaited<ReturnType<typeof app.inject>>;
    expect(response.statusCode).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    clearTimeout(timer);
    await lock.query("ROLLBACK");
    lock.release();
    await request;
  }
  const saved = (
    await pool.query(
      "SELECT received,source_reserved_bytes FROM direct_uploads WHERE id=$1",
      [created.json().data.id],
    )
  ).rows[0];
  expect(saved).toEqual({
    received: String(bytes),
    source_reserved_bytes: String(bytes + 100),
  });
});
it("administrators set exact byte limits and old two-field updates preserve them", async () => {
  const headers = await session();
  const url = `/dashboard/environments/${tenant}/quotas`;
  const response = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: {
      max_assets: 10,
      max_active_ingests: 2,
      max_source_bytes: Number.MAX_SAFE_INTEGER,
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data.max_source_bytes).toBe(
    String(Number.MAX_SAFE_INTEGER),
  );
  const legacy = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: { max_assets: 11, max_active_ingests: 3 },
  });
  expect(legacy.statusCode).toBe(200);
  expect(legacy.json().data.max_source_bytes).toBe(
    String(Number.MAX_SAFE_INTEGER),
  );
  const clear = await app.inject({
    method: "PUT",
    url,
    headers,
    payload: { max_assets: 11, max_active_ingests: 3, max_source_bytes: null },
  });
  expect(clear.statusCode).toBe(200);
  expect(clear.json().data.max_source_bytes).toBeNull();
});
it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
  "rejects invalid source limit %s",
  async (value) => {
    const response = await app.inject({
      method: "PUT",
      url: `/dashboard/environments/${tenant}/quotas`,
      headers: await session(),
      payload: {
        max_assets: null,
        max_active_ingests: null,
        max_source_bytes: value,
      },
    });
    expect(response.statusCode).toBe(400);
  },
);
it("viewers can read the source budget and cannot change it", async () => {
  await limit(123);
  const headers = await session("viewer");
  const url = `/dashboard/environments/${tenant}/quotas`;
  const read = await app.inject({ url, headers });
  expect(read.statusCode).toBe(200);
  expect(read.json().data.max_source_bytes).toBe("123");
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers,
        payload: {
          max_assets: null,
          max_active_ingests: null,
          max_source_bytes: 0,
        },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await pool.query(
        "SELECT max_source_bytes FROM environment_quotas WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].max_source_bytes,
  ).toBe("123");
});
it("backfills legacy sources without limits and preserves configured budgets/reservations on migration rerun", async () => {
  expect(await usage(legacyTenant)).toBe(String(32 + 5 * 1024 ** 3));
  await limit(100);
  await asset(32);
  await direct(16);
  const schema = await readFile("packages/core/schema.sql", "utf8");
  await pool.query(schema);
  expect(await usage()).toBe("48");
  expect(
    (
      await pool.query(
        "SELECT max_source_bytes FROM environment_quotas WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].max_source_bytes,
  ).toBe("100");
});
