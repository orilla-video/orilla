import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile, mkdtemp, rm, copyFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import { Orilla } from "../packages/sdk/src/index.js";
import { parseCsv } from "./helpers/parse-csv.js";
const fault = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/processing/encode.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/encode.js")>();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (fault.encode) throw new Error("transient encoder unavailable");
      return actual.encodeVideo(...args);
    },
  };
});
const tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  legacy = randomUUID(),
  owned: string[] = [];
const database = "ingest_usage_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false,
  origin: string,
  dir: string;
const auth = {
  authorization:
    "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
};
const get = (q = "") =>
  app.inject({ url: "/video/v1/usage" + q, headers: auth });
const csv = (q = "") =>
  app.inject({ url: "/video/v1/usage/export.csv" + q, headers: auth });
async function asset(status = "processing", bytes = "7", extra = "") {
  const id = randomUUID();
  owned.push(id);
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size${extra ? ",source_ingested_at" : ""}) VALUES($1,$2,$3,'Entrada de prueba','fixture.mp4',$4,$5,$6${extra ? ",now()" : ""})`,
    [id, tenant, randomUUID(), status, `assets/${id}/source`, bytes],
  );
  return id;
}
const receipt = async (id: string) =>
  (
    await pool.query("SELECT * FROM video_ingest_receipts WHERE asset_id=$1", [
      id,
    ])
  ).rows;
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
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  dir = await mkdtemp(join(tmpdir(), "orilla-ingest-usage-"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Ingest usage fixture'),($2,'Other ingest fixture')",
    [tenant, other],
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
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Histórico','fixture.mp4','ready','legacy/source',900)",
    [legacy, tenant, randomUUID()],
  );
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

it("exposes legacy assets without inventing an accepted input or duration", async () => {
  const r = await get("?asset_id=" + legacy);
  expect(r.statusCode).toBe(200);
  expect(r.json().data.ingest).toEqual({
    accepted_bytes: "0",
    accepted_sources: 0,
    known_duration_ms: null,
    known_duration_sources: 0,
    unknown_duration_sources: 0,
    assets_without_history: 1,
  });
});
it("records verified native completion once and rolls back the lifecycle if receipt persistence fails", async () => {
  const id = await asset("uploading"),
    upload = randomUUID();
  await pool.query(
    "INSERT INTO uploads(id,tenant_id,asset_id,idempotency_key,request_hash,object_key,status,size_bytes) VALUES($1,$2,$3,$5,'fixture',$4,'uploading',7)",
    [upload, tenant, id, `assets/${id}/source`, upload],
  );
  const { config } = await import("../packages/core/infrastructure/config.js"),
    { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { PutObjectCommand } = await import("@aws-sdk/client-s3");
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: `assets/${id}/source`,
      Body: Buffer.from("fixture"),
      Metadata: { upload },
    }),
  );
  await pool.query(
    "CREATE FUNCTION fail_ingest_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture unavailable'; END $$; CREATE TRIGGER fail_ingest_fixture BEFORE INSERT ON video_ingest_receipts FOR EACH ROW EXECUTE FUNCTION fail_ingest_fixture()",
  );
  const complete = () =>
    app.inject({
      method: "POST",
      url: `/v1/uploads/${upload}/complete`,
      headers: { authorization: "Bearer " + secret },
    });
  try {
    expect((await complete()).statusCode).toBe(500);
    expect(
      (await pool.query("SELECT status FROM assets WHERE id=$1", [id])).rows[0]
        .status,
    ).toBe("uploading");
    expect(
      (await pool.query("SELECT status FROM uploads WHERE id=$1", [upload]))
        .rows[0].status,
    ).toBe("uploading");
  } finally {
    await pool.query(
      "DROP TRIGGER fail_ingest_fixture ON video_ingest_receipts; DROP FUNCTION fail_ingest_fixture()",
    );
  }
  expect((await complete()).statusCode).toBe(202);
  expect((await complete()).statusCode).toBe(202);
  expect(await receipt(id)).toMatchObject([
    { accepted_bytes: "7", kind: "upload", duration_ms: null },
  ]);
});
it("records compatible direct upload after durable concatenation without counting retransmission twice", async () => {
  const { config } = await import("../packages/core/infrastructure/config.js");
  const created = await app.inject({
    method: "POST",
    url: "/video/v1/uploads",
    headers: auth,
    payload: { cors_origin: config.webOrigin },
  });
  expect(created.statusCode).toBe(201);
  const u = created.json().data,
    id = (
      await pool.query(
        "SELECT reserved_asset_id FROM direct_uploads WHERE id=$1",
        [u.id],
      )
    ).rows[0].reserved_asset_id;
  owned.push(id);
  const target = new URL(u.url),
    url = target.pathname + target.search;
  for (let i = 0; i < 2; i++) {
    const put = await app.inject({
      method: "PUT",
      url,
      headers: { "content-type": "video/mp4" },
      payload: Buffer.from("fixture"),
    });
    expect(put.statusCode).toBe(200);
  }
  expect(await receipt(id)).toMatchObject([
    { accepted_bytes: "7", kind: "upload", duration_ms: null },
  ]);
});
it("preserves initial acceptance, rejects stale/derived sources and fills source-probe duration once", async () => {
  const { recordPrimaryIngest, measurePrimaryIngest } = await import(
      "../packages/core/usage/usage-ingest.js"
    ),
    id = await asset("processing", "9007199254740993", "accepted");
  expect(await recordPrimaryIngest(pool, id, 1, "url_import")).toBe(true);
  const first = (await receipt(id))[0];
  await pool.query(
    "UPDATE assets SET source_size=1,title='Renamed' WHERE id=$1",
    [id],
  );
  expect(await recordPrimaryIngest(pool, id, 1, "url_import")).toBe(false);
  expect(await recordPrimaryIngest(pool, id, 2, "url_import")).toBe(false);
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [id]);
  expect(await measurePrimaryIngest(pool, id, 2, 1.25)).toBe(false);
  expect(await measurePrimaryIngest(pool, id, 1, 1.25)).toBe(true);
  expect(await measurePrimaryIngest(pool, id, 1, 9)).toBe(false);
  expect((await receipt(id))[0]).toMatchObject({
    accepted_bytes: "9007199254740993",
    accepted_at: first.accepted_at,
    title: "Entrada de prueba",
    duration_ms: "1250",
  });
  const derived = await asset("processing", "55", "accepted");
  await pool.query("UPDATE assets SET source_asset_id=$2 WHERE id=$1", [
    derived,
    legacy,
  ]);
  expect(await recordPrimaryIngest(pool, derived, 1, "url_import")).toBe(false);
});
it("keeps accepted cohorts and deleted attribution, exact sums and optional CSVv2 while v1 stays stable", async () => {
  const { recordPrimaryIngest } = await import(
      "../packages/core/usage/usage-ingest.js"
    ),
    id = await asset("processing", "9007199254740993", "accepted");
  await recordPrimaryIngest(pool, id, 1, "upload");
  await pool.query("DELETE FROM assets WHERE id=$1", [id]);
  const client = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const usage = await client.usage.retrieve({ assetId: id });
  expect(usage.data.ingest).toMatchObject({
    accepted_bytes: "9007199254740993",
    accepted_sources: 1,
    known_duration_ms: null,
    unknown_duration_sources: 1,
    assets_without_history: 0,
  });
  expect(usage.data.assets[0]).toMatchObject({
    status: "deleted",
    ingest: { accepted_bytes: "9007199254740993" },
  });
  const text = await client.usage.exportCSV({ assetId: id, schema: "v2" }),
    [header, summary] = parseCsv(text.replace(/^\uFEFF/, ""));
  expect(summary[header.indexOf("schema_version")]).toBe("orilla.usage.csv.v2");
  expect(summary[header.indexOf("ingest_accepted_bytes")]).toBe(
    "9007199254740993",
  );
  expect(summary[header.indexOf("ingest_unknown_duration_sources")]).toBe("1");
  const old = await csv("?asset_id=" + id);
  expect(old.statusCode).toBe(200);
  expect(parseCsv(old.body.replace(/^\uFEFF/, ""))[0]).toHaveLength(28);
  expect(old.body).toContain("orilla.usage.csv.v1");
  for (const q of ["?schema=v4", "?schema=v1&schema=v2"])
    expect((await csv(q)).statusCode).toBe(400);
  const start = Math.floor(Date.now() / 1000) - 60,
    end = start + 30;
  expect(
    (
      await get(`?asset_id=${id}&timeframe[]=${start}&timeframe[]=${end}`)
    ).json().data.ingest.accepted_sources,
  ).toBe(0);
});
it("preserves source acceptance across failed/retried real URL worker processing and fences superseded workers", async () => {
  const { config } = await import("../packages/core/infrastructure/config.js"),
    { runMediaProcess } = await import(
      "../packages/media/processing/process.js"
    ),
    { processEncoding } = await import("../apps/worker/src/index.js");
  const media = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24",
    "-t",
    "0.5",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-y",
    media,
  ]);
  // URL imports start with unknown size, as in createImportedAsset. The
  // source budget trigger would otherwise cap each download at seven bytes.
  const remoteAsset = () => asset("processing", "0");
  const id = await remoteAsset(),
    size = (await stat(media)).size;
  await pool.query(
    "UPDATE assets SET source_url='https://fixture.invalid/source',compat_settings='{\"max_resolution_tier\":\"480p\"}' WHERE id=$1",
    [id],
  );
  let downloads = 0;
  const ingest = async (_url: string, path: string) => {
    downloads++;
    await copyFile(media, path);
    return size;
  };
  const job = {
    data: { assetId: id, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as JobWithMetadata<{ assetId: string; generation: number }>;
  fault.encode = true;
  try {
    await expect(processEncoding(job, ingest)).rejects.toThrow(
      "transient encoder unavailable",
    );
    expect(await receipt(id)).toMatchObject([
      { accepted_bytes: String(size), duration_ms: null },
    ]);
  } finally {
    fault.encode = false;
  }
  await processEncoding(job, ingest);
  await processEncoding(job, ingest);
  expect(downloads).toBe(1);
  expect(await receipt(id)).toMatchObject([
    { accepted_bytes: String(size), kind: "url_import", duration_ms: "500" },
  ]);
  const failed = await remoteAsset();
  await pool.query(
    "UPDATE assets SET source_url='https://fixture.invalid/bad' WHERE id=$1",
    [failed],
  );
  await processEncoding(
    { ...job, data: { assetId: failed, generation: 1 }, retryCount: 2 },
    async (_url, path) => {
      await import("node:fs/promises").then((m) =>
        m.writeFile(path, "invalid-media"),
      );
      return 13;
    },
  );
  expect(await receipt(failed)).toMatchObject([
    { accepted_bytes: "13", duration_ms: null },
  ]);
  const stale = await remoteAsset();
  await pool.query(
    "UPDATE assets SET source_url='https://fixture.invalid/stale' WHERE id=$1",
    [stale],
  );
  await processEncoding(
    { ...job, data: { assetId: stale, generation: 1 } },
    async (_url, path) => {
      await copyFile(media, path);
      await pool.query(
        "UPDATE assets SET generation=2,status='deleting' WHERE id=$1",
        [stale],
      );
      return size;
    },
  );
  expect(await receipt(stale)).toHaveLength(0);
});
it("prunes at most1000 expired unlocked receipts and preserves recent history and other tenants", async () => {
  const { prunePrimaryIngest } = await import(
      "../packages/core/usage/usage-ingest.js"
    ),
    foreign = randomUUID();
  await pool.query(
    "INSERT INTO video_ingest_receipts(asset_id,tenant_id,generation,kind,title,accepted_bytes,accepted_at) VALUES($1,$2,1,'upload','Foreign',999,now())",
    [foreign, other],
  );
  expect((await get("?asset_id=" + foreign)).json()).toMatchObject({
    total_row_count: 0,
    data: { ingest: { accepted_sources: 0 } },
  });
  await pool.query(
    "INSERT INTO video_ingest_receipts(asset_id,tenant_id,generation,kind,title,accepted_bytes,accepted_at) SELECT gen_random_uuid(),$1,1,'upload','Old',1,now()-interval '91 days' FROM generate_series(1,1002)",
    [other],
  );
  const lock = await pool.connect();
  await lock.query("BEGIN");
  const locked = (
    await lock.query(
      "SELECT asset_id FROM video_ingest_receipts WHERE tenant_id=$1 ORDER BY asset_id LIMIT 1 FOR UPDATE",
      [other],
    )
  ).rows[0].asset_id;
  try {
    expect(await prunePrimaryIngest(pool)).toBe(1000);
    expect(
      (
        await pool.query(
          "SELECT asset_id FROM video_ingest_receipts WHERE asset_id=$1",
          [locked],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (await get("?asset_id=" + legacy)).json().data.ingest.accepted_sources,
    ).toBe(0);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  expect(await prunePrimaryIngest(pool)).toBe(2);
  await pool.query("DELETE FROM tenants WHERE id=$1", [other]);
  expect(
    (
      await pool.query(
        "SELECT * FROM video_ingest_receipts WHERE tenant_id=$1",
        [other],
      )
    ).rowCount,
  ).toBe(0);
});

it("keeps positive submillisecond inputs valid and never recreates expired acceptance", async () => {
  const { recordPrimaryIngest, measurePrimaryIngest } = await import(
      "../packages/core/usage/usage-ingest.js"
    ),
    id = await asset("processing", "1", "accepted");
  await recordPrimaryIngest(pool, id, 1, "upload");
  await pool.query("UPDATE assets SET status='ready' WHERE id=$1", [id]);
  expect(await measurePrimaryIngest(pool, id, 1, 0.0001)).toBe(true);
  expect((await receipt(id))[0].duration_ms).toBe("1");
  const expired = await asset("processing", "1", "accepted");
  await pool.query(
    "UPDATE assets SET source_ingested_at=now()-interval '91 days' WHERE id=$1",
    [expired],
  );
  expect(await recordPrimaryIngest(pool, expired, 1, "upload")).toBe(false);
});
it("retains internal-clip exclusion from history coverage after deleting the asset", async () => {
  const id = await asset("processing");
  await pool.query("UPDATE assets SET source_asset_id=$2 WHERE id=$1", [
    id,
    legacy,
  ]);
  expect(
    (await get("?asset_id=" + id)).json().data.ingest.assets_without_history,
  ).toBe(0);
  await pool.query("DELETE FROM assets WHERE id=$1", [id]);
  const result = (await get("?asset_id=" + id)).json();
  expect(result.data.ingest.assets_without_history).toBe(0);
  expect(result.data.assets[0].ingest).toMatchObject({
    accepted_sources: 0,
    assets_without_history: 0,
  });
});
