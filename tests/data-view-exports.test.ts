import { beforeEach, afterEach, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { SignJWT, decodeJwt } from "jose";
import { DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { buildApp } from "../apps/api/src/app.js";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { digest } from "../apps/api/src/modules/identity/session.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { invalidateViewExportDays } from "../apps/api/src/modules/analytics/export-state.js";
import { renderDataViewExport } from "../apps/worker/src/jobs/data-exports.js";
import { parseCsv } from "./helpers/parse-csv.js";

const app = await buildApp(),
  date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
let tenant: string,
  foreign: string,
  token: string,
  secret: string,
  key: string,
  org: string | undefined,
  user: string | undefined;
const basic = (id: string, password: string) => ({
  authorization: "Basic " + Buffer.from(id + ":" + password).toString("base64"),
});
const headers = () => basic(token, secret);
const list = (query = "", native = false) =>
  app.inject({
    url: (native ? "/v1/data" : "/data/v1") + "/exports/views" + query,
    headers: native ? { authorization: "Bearer " + secret } : headers(),
  });
const get = (path: string) =>
  app.inject({
    url:
      new URL(path, config.publicUrl).pathname +
      new URL(path, config.publicUrl).search,
  });
async function access(env = tenant, scopes = ["data:read"]) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [id, digest(secret), env, scopes],
  );
  return id;
}
async function day(day = date) {
  return (
    await pool.query(
      "SELECT * FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2",
      [tenant, day],
    )
  ).rows[0];
}
async function file(id: string) {
  return (
    await pool.query("SELECT * FROM data_view_export_files WHERE id=$1", [id])
  ).rows[0];
}
async function publish(dayDate = date, withView = true) {
  if (withView) {
    const time = Date.parse(dayDate + "T12:00:00Z"),
      id = randomUUID();
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events: [
        {
          env_key: key,
          view_id: id,
          view_sequence_number: 1,
          viewer_time: time,
          event: "play",
          video_id: "export-api-video",
          video_title: "API, diario",
          viewer_user_id: "private-viewer",
        },
        {
          env_key: key,
          view_id: id,
          view_sequence_number: 2,
          viewer_time: time + 2000,
          event: "viewend",
          view_watch_time: 2000,
          view_playing_time_ms_cumulative: 1900,
          view_time_to_first_frame: 100,
        },
      ],
    });
    await pool.query(
      "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
      [tenant],
    );
  } else
    await transaction((db) =>
      invalidateViewExportDays(db, [{ tenantId: tenant, date: dayDate }]),
    );
  const d = await day(dayDate);
  await renderDataViewExport({
    exportId: d.id,
    generation: d.requested_generation,
  });
  return file((await day(dayDate)).published_file_id);
}
async function path() {
  const response = await list();
  expect(response.statusCode).toBe(200);
  return response.json().data[0].files[0].path as string;
}
async function signed(
  id: string,
  env = tenant,
  expiry = Math.floor(Date.now() / 1000) + 900,
  audience = "orilla-data-view-export",
) {
  return new SignJWT({ fileId: id, tenantId: env })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(new TextEncoder().encode(config.signingSecret));
}
beforeEach(async () => {
  tenant = randomUUID();
  foreign = randomUUID();
  secret = randomUUID();
  key = randomUUID();
  for (const id of [tenant, foreign])
    await pool.query(
      "INSERT INTO tenants(id,name) VALUES($1,'Data view export API fixture')",
      [id],
    );
  token = await access();
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    digest(secret),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name,created_at) VALUES($1,$2,$3,'API exports',now()-interval '7 days')",
    [randomUUID(), tenant, key],
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await deletePrefix("data-view-exports/" + tenant + "/");
  await pool.query("DELETE FROM api_keys WHERE tenant_id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, foreign],
  ]);
  await pool.query(
    "DELETE FROM data_view_export_files WHERE tenant_id=ANY($1::uuid[])",
    [[tenant, foreign]],
  );
  if (org) await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  if (user) await pool.query("DELETE FROM dashboard_users WHERE id=$1", [user]);
  org = undefined;
  user = undefined;
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

it("requires Data read credentials and rejects ingest keys, Video scopes and write-only access", async () => {
  expect((await app.inject("/data/v1/exports/views")).statusCode).toBe(401);
  expect(
    (
      await app.inject({
        url: "/data/v1/exports/views",
        headers: { authorization: "Bearer " + key },
      })
    ).statusCode,
  ).toBe(401);
  for (const scopes of [["video:read"], ["data:write"]])
    expect(
      (
        await app.inject({
          url: "/data/v1/exports/views",
          headers: basic(await access(tenant, scopes), secret),
        })
      ).statusCode,
    ).toBe(403);
  expect((await list()).statusCode).toBe(200);
  expect((await list("", true)).statusCode).toBe(200);
});

it("allows a native dashboard viewer to discover downloads without write privileges", async () => {
  org = randomUUID();
  user = randomUUID();
  const session = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Data export API fixture')",
    [org],
  );
  await pool.query(
    "INSERT INTO environments(id,organization_id,name) VALUES($1,$2,'Data export API')",
    [tenant, org],
  );
  await pool.query(
    "INSERT INTO dashboard_users(id,email,name,password_hash) VALUES($1,$2,'Reader','unused')",
    [user, "exports-" + randomUUID() + "@example.test"],
  );
  await pool.query(
    "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
    [org, user],
  );
  await pool.query(
    "INSERT INTO dashboard_sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [digest(session), user, digest("unused")],
  );
  await publish();
  const response = await app.inject({
    url: "/v1/data/exports/views",
    headers: {
      cookie: "orilla_session=" + session,
      "x-environment-id": tenant,
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data[0].files).toHaveLength(1);
  expect((await get(response.json().data[0].files[0].path)).statusCode).toBe(
    200,
  );
});

it("reports an honest empty catalog and rejects unsupported or repeated query options", async () => {
  const empty = await list();
  expect(empty.json()).toMatchObject({
    data: [],
    total_row_count: 0,
    timeframe: [],
  });
  expect(empty.headers["cache-control"]).toBe("no-store");
  for (const query of [
    "?limit=1",
    "?export_date=2026-02-30",
    "?filters[]=video_id:any",
    "?timeframe[]=1&timeframe[]=2",
    "?token=x&token=y",
  ])
    expect((await list(query)).statusCode).toBe(400);
});

it("advertises the implemented owned export schema and limits without claiming streaming export support", async () => {
  const response = await app.inject({
    url: "/data/v1/capabilities",
    headers: headers(),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data.unsupported).not.toContain("exports");
  expect(response.json().data.exports).toMatchObject({
    schema_id: "orilla.data.views.v1",
    compression: "gzip",
    generation_days: 7,
    retention_days_after_generation: 7,
    download_grant_seconds: 900,
    max_rows: 100000,
    max_uncompressed_bytes: 134217728,
    max_compressed_bytes: 67108864,
    streaming: false,
  });
});

it("lists complete gzip revisions by descending UTC day with metadata and no object endpoint or credentials", async () => {
  const latest = await publish(),
    olderDate = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  await publish(olderDate, false);
  await transaction((db) =>
    invalidateViewExportDays(db, [
      { tenantId: tenant, date: new Date().toISOString().slice(0, 10) },
    ]),
  );
  const response = await list(),
    body = response.json();
  expect(response.statusCode).toBe(200);
  expect(body.data.map((d: { export_date: string }) => d.export_date)).toEqual([
    date,
    olderDate,
  ]);
  expect(body.total_row_count).toBe(2);
  expect(body.timeframe).toEqual([
    Date.parse(olderDate + "T00:00:00Z") / 1000,
    Date.parse(date + "T00:00:00Z") / 1000 + 86400,
  ]);
  const f = body.data[0].files[0];
  expect(f).toMatchObject({
    type: "csv",
    version: 1,
    schema_id: "orilla.data.views.v1",
    revision_id: latest.id,
    row_count: 1,
    sha256: latest.sha256,
    compressed_bytes: Number(latest.compressed_bytes),
    generation: "1",
  });
  expect(body.meta.scope).toBe("environment");
  expect(body.meta.timezone).toBe("UTC");
  expect(body.meta.schema.columns).toHaveLength(55);
  const url = new URL(f.path);
  expect(url.origin).toBe(new URL(config.publicUrl).origin);
  expect(url.pathname).toBe("/data-export/" + latest.id + ".csv.gz");
  const claims = decodeJwt(url.searchParams.get("token")!);
  expect(claims).toMatchObject({
    fileId: latest.id,
    tenantId: tenant,
    aud: "orilla-data-view-export",
  });
  expect(claims.exp! - claims.iat!).toBe(900);
  for (const hidden of [secret, key, latest.object_key, config.s3Endpoint])
    expect(response.body).not.toContain(hidden);
  expect((await list("", true)).json().data[0].files[0].revision_id).toBe(
    latest.id,
  );
});

it("streams the actual compressed file as an attachment, without transparent HTTP decompression", async () => {
  const latest = await publish(),
    response = await get(await path());
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toBe("application/gzip");
  expect(response.headers["content-encoding"]).toBeUndefined();
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-disposition"]).toBe(
    `attachment; filename="orilla-video-views-${date}-${latest.id}.csv.gz"`,
  );
  expect(Number(response.headers["content-length"])).toBe(
    response.rawPayload.length,
  );
  expect(createHash("sha256").update(response.rawPayload).digest("hex")).toBe(
    latest.sha256,
  );
  const [h, r] = parseCsv(gunzipSync(response.rawPayload).toString());
  expect(Object.fromEntries(h.map((k, i) => [k, r[i]]))).toMatchObject({
    environment_id: tenant,
    video_id: "export-api-video",
    video_title: "API, diario",
    view_playing_time: "1900",
  });
  expect(gunzipSync(response.rawPayload).toString()).not.toContain(
    "private-viewer",
  );
});

it("downloads a header-only UTC day and preserves full retention for a late-generated older partition", async () => {
  const latest = await publish(date, false);
  expect(
    parseCsv(gunzipSync((await get(await path())).rawPayload).toString()),
  ).toHaveLength(1);
  const oldDate = new Date(Date.now() - 8 * 86400000)
    .toISOString()
    .slice(0, 10);
  await pool.query("UPDATE data_view_exports SET export_date=$2 WHERE id=$1", [
    latest.export_id,
    oldDate,
  ]);
  await pool.query(
    "UPDATE data_view_export_files SET export_date=$2 WHERE id=$1",
    [latest.id, oldDate],
  );
  expect((await list()).json().data[0].export_date).toBe(oldDate);
  expect((await get(await path())).statusCode).toBe(200);
});

it("isolates environment catalogs and denies a correctly signed foreign-environment grant", async () => {
  const latest = await publish(),
    other = await access(foreign);
  expect(
    (
      await app.inject({
        url: "/data/v1/exports/views",
        headers: basic(other, secret),
      })
    ).json().data,
  ).toEqual([]);
  expect(
    (
      await get(
        "/data-export/" +
          latest.id +
          ".csv.gz?token=" +
          (await signed(latest.id, foreign)),
      )
    ).statusCode,
  ).toBe(404);
});

it("rejects missing, expired, tampered, wrong-audience and wrong-file grants even when API credentials are supplied", async () => {
  const latest = await publish(),
    valid = await path(),
    url = new URL(valid),
    jwt = url.searchParams.get("token")!;
  const invalids = [
    url.pathname,
    url.pathname + "?token=" + jwt.slice(0, -8) + "aaaaaaaa",
    url.pathname +
      "?token=" +
      (await signed(latest.id, tenant, Math.floor(Date.now() / 1000) - 1)),
    url.pathname +
      "?token=" +
      (await signed(latest.id, tenant, undefined, "media")),
    "/data-export/" + randomUUID() + ".csv.gz?token=" + jwt,
  ];
  for (const candidate of invalids) {
    const response = await app.inject({ url: candidate, headers: headers() });
    expect(response.statusCode).toBe(401);
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  for (const suffix of ["&token=again", "&download=1"])
    expect((await get(valid + suffix)).statusCode).toBe(400);
  expect(
    (await get("/data-export/not-a-uuid.csv.gz?token=" + jwt)).statusCode,
  ).toBe(404);
});

it("keeps the previous good download during a pending/error replacement, then honors its issued grant until retirement", async () => {
  const old = await publish(),
    oldPath = await path();
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  let body = (await list()).json();
  expect(body.data[0].files[0].revision_id).toBe(old.id);
  expect(body.meta.days[0].status).toBe("pending");
  await pool.query(
    "UPDATE data_view_exports SET status='errored',error_code='EXPORT_FAILED' WHERE id=$1",
    [old.export_id],
  );
  body = (await list()).json();
  expect(body.meta.days[0].error_code).toBe("EXPORT_FAILED");
  expect((await get(oldPath)).statusCode).toBe(200);
  const next = await day();
  await renderDataViewExport({
    exportId: next.id,
    generation: next.requested_generation,
  });
  expect((await list()).json().data[0].files[0].revision_id).not.toBe(old.id);
  expect((await get(oldPath)).statusCode).toBe(200);
  await pool.query(
    "UPDATE data_view_export_files SET retire_at=now()-interval '1 second' WHERE id=$1",
    [old.id],
  );
  expect((await get(oldPath)).statusCode).toBe(404);
});

it("does not advertise writing artifacts or expired files and enforces file expiry independently of a valid grant", async () => {
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  let body = (await list()).json();
  expect(body.data).toEqual([]);
  expect(body.meta.days[0].status).toBe("pending");
  const latest = await publish(date, false),
    link = await path();
  await pool.query(
    "UPDATE data_view_export_files SET expires_at=now()-interval '1 second' WHERE id=$1",
    [latest.id],
  );
  expect((await list()).json().data).toEqual([]);
  expect((await get(link)).statusCode).toBe(404);
});

it("revokes downloads immediately on tenant deletion while orphan object metadata remains for cleanup", async () => {
  const latest = await publish(),
    link = await path();
  await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  expect((await get(link)).statusCode).toBe(404);
  expect((await file(latest.id)).export_id).toBeNull();
});

it("reports missing storage explicitly and retries a storage outage through a fresh request", async () => {
  const latest = await publish(),
    link = await path(),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (command instanceof GetObjectCommand)
      throw Error("Synthetic storage outage");
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  try {
    const unavailable = await get(link);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().code).toBe("EXPORT_STORAGE_UNAVAILABLE");
  } finally {
    spy.mockRestore();
  }
  expect((await get(link)).statusCode).toBe(200);
  await s3.send(
    new DeleteObjectCommand({ Bucket: config.bucket, Key: latest.object_key }),
  );
  const missing = await get(link);
  expect(missing.statusCode).toBe(404);
  expect(missing.json().code).toBe("EXPORT_FILE_UNAVAILABLE");
});

it("supports the deprecated flat export envelope without weakening authorization or strict queries", async () => {
  await publish();
  const response = await app.inject({
    url: "/data/v1/exports",
    headers: headers(),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data).toEqual([
    expect.stringContaining("/data-export/"),
  ]);
  expect(response.json().total_row_count).toBe(1);
  expect(response.headers.deprecation).toBe("true");
  expect((await app.inject("/data/v1/exports")).statusCode).toBe(401);
  expect(
    (await app.inject({ url: "/data/v1/exports?limit=1", headers: headers() }))
      .statusCode,
  ).toBe(400);
});

it.each(["tenant deletion", "file expiry"])(
  "rechecks %s after waiting for the actual storage response",
  async (change) => {
    const latest = await publish(),
      link = await path(),
      original = s3.send.bind(s3);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => (entered = r)),
      gate = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(s3, "send").mockImplementation((async (
      command: unknown,
      ...args: unknown[]
    ) => {
      const result = await (
        original as (...args: unknown[]) => Promise<unknown>
      )(command, ...args);
      if (command instanceof GetObjectCommand) {
        entered();
        await gate;
      }
      return result;
    }) as typeof s3.send);
    const request = Promise.resolve(get(link));
    try {
      await Promise.race([
        started,
        request.then(() => {
          throw Error("Download did not reach storage");
        }),
      ]);
      if (change === "tenant deletion") {
        await pool.query("DELETE FROM api_keys WHERE tenant_id=$1", [tenant]);
        await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
      } else
        await pool.query(
          "UPDATE data_view_export_files SET expires_at=now()-interval '1 second' WHERE id=$1",
          [latest.id],
        );
      release();
      expect((await request).statusCode).toBe(404);
    } finally {
      release();
      await request.catch(() => {});
      spy.mockRestore();
    }
  },
);

it("rejects object length inconsistent with the immutable published manifest", async () => {
  const latest = await publish(),
    link = await path();
  await pool.query(
    "UPDATE data_view_export_files SET compressed_bytes=compressed_bytes+1 WHERE id=$1",
    [latest.id],
  );
  const response = await get(link);
  expect(response.statusCode).toBe(502);
  expect(response.json().code).toBe("EXPORT_FILE_INTEGRITY");
});
