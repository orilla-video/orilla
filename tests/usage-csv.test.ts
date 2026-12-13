import { beforeAll, afterAll, it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Orilla, OrillaAPIError } from "../packages/sdk/src/index.js";
import { parseCsv } from "./helpers/parse-csv.js";
const tenant = randomUUID(),
  foreign = randomUUID(),
  token = randomUUID(),
  denied = randomUUID(),
  secret = randomUUID(),
  ids = Array.from({ length: 30 }, () => randomUUID()).sort();
const database = "usage_csv_" + randomUUID().replaceAll("-", ""),
  previous = process.env.DATABASE_URL;
let admin: Pool,
  pool: Pool,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  created = false,
  origin: string;
const auth = {
    authorization:
      "Basic " + Buffer.from(token + ":" + secret).toString("base64"),
  },
  hash = (s: string) => createHash("sha256").update(s).digest("hex");
const get = (query = "", native = false) =>
  app.inject({
    url:
      (native ? "/v1/usage/export.csv" : "/video/v1/usage/export.csv") + query,
    headers: native ? { authorization: "Bearer " + secret } : auth,
  });
function records(text: string) {
  const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""));
  return rows.map((row) =>
    Object.fromEntries(header.map((key, i) => [key, row[i]])),
  );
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
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage CSV fixture'),($2,'Foreign CSV fixture')",
    [tenant, foreign],
  );
  for (const [id, scopes] of [
    [token, ["video:read"]],
    [denied, ["data:read"]],
  ] as const)
    await pool.query(
      "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
      [id, hash(secret), tenant, [...scopes]],
    );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    hash(secret),
    tenant,
  ]);
  for (const [id, i] of ids.map((id, i) => [id, i] as const))
    await pool.query(
      "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,$4,'fixture.mp4','ready','fixture/source',1)",
      [
        id,
        tenant,
        randomUUID(),
        i === 0
          ? '=HYPERLINK("malicious"),\r\nVídeo ñ'
          : i === 1
            ? "Cero medido"
            : "Video " + i,
      ],
    );
  await pool.query(
    "UPDATE video_storage_usage SET bytes=CASE WHEN asset_id=$1 THEN 9007199254740993 ELSE 0 END,status='complete',measured_generation=1,measured_started_at=now(),measured_finished_at=now() WHERE asset_id=ANY($2::uuid[])",
    [ids[0], ids.slice(0, 2)],
  );
  await pool.query("DELETE FROM assets WHERE id=$1", [ids[2]]);
  await pool.query(
    "INSERT INTO video_delivery_receipts(id,tenant_id,asset_id,generation,kind,asset_snapshot,expected_bytes,observed_bytes,confirmed_bytes,outcome,reason,finished_at,media_duration_ms) VALUES($1,$2,$3,1,'segment','{}',17,17,17,'complete',NULL,now(),1250)",
    [randomUUID(), tenant, ids[0]],
  );
});
afterAll(async () => {
  try {
    await app?.close();
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
  } finally {
    await admin?.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

it("exports every matching asset plus summary with exact bytes, unknown coverage and safe Unicode titles", async () => {
  const r = await get("?timeframe[]=7:days");
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toContain("text/csv");
  expect(r.headers["content-disposition"]).toContain(
    'attachment; filename="orilla-consumo.csv"',
  );
  expect(r.headers["cache-control"]).toBe("private, no-store");
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.rawPayload.subarray(0, 3).toString("hex")).toBe("efbbbf");
  const rows = records(r.body);
  expect(rows).toHaveLength(31);
  expect(rows[0]).toMatchObject({
    record_type: "summary",
    schema_version: "orilla.usage.csv.v1",
    environment_id: tenant,
    asset_id: "",
    storage_observed_bytes: "9007199254740993",
    storage_measured_assets: "2",
    storage_unknown_assets: "28",
    delivery_confirmed_bytes: "17",
    delivery_known_duration_ms: "1250",
    measurement_policy: "server-response-flush",
    storage_policy: "last-paged-observation",
    private_mux_billing_parity: "false",
  });
  expect(rows.slice(1).map((row) => row.asset_id)).toEqual(ids);
  expect(rows[1]).toMatchObject({
    title: '\'=HYPERLINK("malicious"),\r\nVídeo ñ',
    storage_observed_bytes: "9007199254740993",
    storage_measured_assets: "",
  });
  expect(rows[2].storage_observed_bytes).toBe("0");
  expect(rows[3]).toMatchObject({
    asset_status: "deleted",
    storage_observed_bytes: "",
    delivery_known_duration_ms: "",
  });
  expect(Number.isNaN(Date.parse(rows[0].generated_at))).toBe(false);
  const json = await app.inject({
    url: "/video/v1/usage?limit=1&page=2",
    headers: auth,
  });
  expect(json.json().data.assets).toHaveLength(1);
  expect(json.json().total_row_count).toBe(30);
});
it("uses actual owned SDK HTTP text transport with precise asset/timeframe scope and typed errors", async () => {
  const client = new Orilla({
    baseURL: origin,
    tokenId: token,
    tokenSecret: secret,
  });
  const rows = records(
    await client.usage.exportCSV({ assetId: ids[0], timeframe: ["24:hours"] }),
  );
  expect(rows).toHaveLength(2);
  expect(rows[1].delivery_confirmed_bytes).toBe("17");
  const reader = new Orilla({
    baseURL: origin,
    tokenId: denied,
    tokenSecret: secret,
  });
  await expect(reader.usage.exportCSV()).rejects.toMatchObject({
    name: "OrillaAPIError",
    status: 403,
  });
  expect(OrillaAPIError).toBeDefined();
  const controller = new AbortController();
  controller.abort();
  await expect(
    client.usage.exportCSV({}, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
});
it("exports empty scope as header and summary and isolates native/Basic credentials", async () => {
  const r = await get("?asset_id=" + randomUUID(), true);
  expect(r.statusCode).toBe(200);
  expect(records(r.body)).toMatchObject([
    {
      record_type: "summary",
      storage_observed_bytes: "",
      storage_unknown_assets: "0",
      delivery_confirmed_bytes: "0",
    },
  ]);
  expect((await app.inject("/v1/usage/export.csv")).statusCode).toBe(401);
  await pool.query("UPDATE api_keys SET tenant_id=$2 WHERE key_hash=$1", [
    hash(secret),
    foreign,
  ]);
  try {
    const empty = await get("", true);
    expect(empty.statusCode).toBe(200);
    expect(records(empty.body)).toHaveLength(1);
  } finally {
    await pool.query("UPDATE api_keys SET tenant_id=$2 WHERE key_hash=$1", [
      hash(secret),
      tenant,
    ]);
  }
});
it("rejects pagination, invalid and duplicate query inputs instead of silently exporting a subset", async () => {
  for (const q of [
    "?page=1",
    "?limit=25",
    "?asset_id=invalid",
    "?asset_id=" + ids[0] + "&asset_id=" + ids[1],
    "?timeframe[]=91:days",
    "?timeframe[]=1&timeframe[]=2",
    "?unknown=1",
  ]) {
    const r = await get(q);
    expect(r.statusCode, q).toBe(400);
    expect(r.headers["content-disposition"]).toBeUndefined();
  }
});
it("rejects too many assets and oversized UTF8 atomically before attachment", async () => {
  const bulk = randomUUID();
  await pool.query(
    "INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title) SELECT gen_random_uuid(),$1,1,'Bulk CSV fixture' FROM generate_series(1,10001)",
    [tenant],
  );
  try {
    const r = await get();
    expect(r.statusCode).toBe(413);
    expect(r.headers["content-disposition"]).toBeUndefined();
  } finally {
    await pool.query(
      "DELETE FROM video_storage_usage WHERE tenant_id=$1 AND title='Bulk CSV fixture'",
      [tenant],
    );
  }
  await pool.query(
    "INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title) VALUES($1,$2,1,repeat('ñ',11000000))",
    [bulk, tenant],
  );
  try {
    const r = await get("?asset_id=" + bulk);
    expect(r.statusCode).toBe(413);
    expect(r.headers["content-disposition"]).toBeUndefined();
  } finally {
    await pool.query("DELETE FROM video_storage_usage WHERE asset_id=$1", [
      bulk,
    ]);
  }
});
it("returns a JSON timeout error without starting a CSV when the snapshot is blocked", async () => {
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query(
    "LOCK TABLE video_storage_usage IN ACCESS EXCLUSIVE MODE",
  );
  try {
    const r = await get();
    expect(r.statusCode).toBe(503);
    expect(r.headers["content-type"]).toContain("application/json");
    expect(r.headers["content-disposition"]).toBeUndefined();
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
});

it("reads CRLF records while preserving line breaks inside quoted fields", () => {
  expect(parseCsv('"a","b"\r\n"x\r\ny","z"\r\n')).toEqual([
    ["a", "b"],
    ["x\r\ny", "z"],
  ]);
});
it("documents text/csv media for generated clients instead of a JSON string response", () => {
  const schema = app.swagger() as {
    paths: Record<
      string,
      {
        get: {
          responses: Record<string, { content: Record<string, unknown> }>;
        };
      }
    >;
  };
  for (const path of ["/v1/usage/export.csv", "/video/v1/usage/export.csv"])
    expect(
      Object.keys(schema.paths[path].get.responses["200"].content),
    ).toEqual(["text/csv"]);
});
it("neutralizes full-width spreadsheet formula prefixes without losing the literal title", async () => {
  try {
    for (const title of ["＝1+1", "＋1+1", "－1+1", "＠SUM(A1:A2)"]) {
      await pool.query(
        "UPDATE video_storage_usage SET title=$2 WHERE asset_id=$1",
        [ids[1], title],
      );
      const response = await get("?asset_id=" + ids[1]);
      expect(response.statusCode).toBe(200);
      expect(records(response.body)[1].title).toBe("'" + title);
    }
  } finally {
    await pool.query(
      "UPDATE video_storage_usage SET title='Cero medido' WHERE asset_id=$1",
      [ids[1]],
    );
  }
});
