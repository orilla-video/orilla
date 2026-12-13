import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import {
  createServer,
  request as requestHttp,
  type RequestOptions,
} from "node:http";
import { readFile, mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Mux from "@mux/ts";
const faults = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/processing/encode.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/encode.js")>();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (faults.encode) throw Error("HLS downstream unavailable");
      return actual.encodeVideo(...args);
    },
  };
});
const database = "hls_worker_" + randomUUID().replaceAll("-", ""),
  tenant = randomUUID(),
  token = randomUUID(),
  secret = randomUUID(),
  previous = process.env.DATABASE_URL,
  owned: string[] = [];
let admin: Pool,
  pool: Pool,
  created = false,
  dir: string,
  app: Awaited<ReturnType<typeof import("../apps/api/src/app.js").buildApp>>,
  mux: Mux,
  ingest: typeof import("../packages/media/processing/ingest.js").downloadSource,
  port: number,
  networkBytes = 0,
  fail = false;
const bodies = new Map<string, Buffer | string>(),
  hits: string[] = [];
const server = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  hits.push(path);
  if (fail) {
    res.writeHead(503);
    res.end();
    return;
  }
  const body = bodies.get(path);
  if (body === undefined) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.end(body);
});
const source = "http://public.example/source/index.m3u8?secret=private";
const job = (id: string, retryCount = 0) =>
  ({ data: { assetId: id, generation: 1 }, retryCount, retryLimit: 2 }) as any;
const row = async (id: string) =>
  (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0];
const receipt = async (id: string) =>
  (
    await pool.query("SELECT * FROM video_ingest_receipts WHERE asset_id=$1", [
      id,
    ])
  ).rows;
const create = async (url = source) => {
  const a = await mux.video.assets.create({
    inputs: [{ url }],
    playback_policies: ["public"],
    max_resolution_tier: "1080p",
  });
  owned.push(a.id);
  return a.id;
};
const processAsset = async (id: string, download = ingest, retry = 0) => {
  await (
    await import("../apps/worker/src/index.js")
  ).processEncoding(job(id, retry), download);
};
beforeAll(async () => {
  const runtime = JSON.parse(await readFile(".local/runtime.json", "utf8"));
  admin = new Pool({
    connectionString: previous ?? runtime.DATABASE_URL,
    max: 1,
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  const uri = new URL(previous ?? runtime.DATABASE_URL);
  uri.pathname = "/" + database;
  process.env.DATABASE_URL = uri.href;
  ({ pool } = await import("../packages/core/infrastructure/db.js"));
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'HLS worker tests')",
    [tenant],
  );
  await pool.query("INSERT INTO api_keys(key_hash,tenant_id) VALUES($1,$2)", [
    createHash("sha256").update(secret).digest("hex"),
    tenant,
  ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [
      token,
      createHash("sha256").update(secret).digest("hex"),
      tenant,
      ["video:read", "video:write"],
    ],
  );
  app = await (await import("../apps/api/src/app.js")).buildApp();
  const baseURL = await app.listen({ host: "127.0.0.1", port: 0 });
  mux = new Mux({
    baseURL,
    tokenId: token,
    tokenSecret: secret,
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "hls-worker-"));
  const { config } = await import("../packages/core/infrastructure/config.js"),
    { runMediaProcess } = await import(
      "../packages/media/processing/encode.js"
    );
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-g",
    "24",
    "-threads",
    "1",
    "-c:a",
    "aac",
    "-hls_time",
    "1",
    "-hls_playlist_type",
    "vod",
    join(dir, "index.m3u8"),
  ]);
  for (const name of await readdir(dir)) {
    const b = await readFile(join(dir, name));
    bodies.set("/source/" + name, b);
    networkBytes += b.length;
  }
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as any).port;
  const { createSourceDownloader } = await import(
    "../packages/media/processing/ingest.js"
  );
  ingest = createSourceDownloader({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    open: (url, options, cb) =>
      requestHttp(
        new URL(url.pathname + url.search, `http://127.0.0.1:${port}`),
        { ...options, lookup: undefined } as RequestOptions,
        cb,
      ),
  });
});
afterAll(async () => {
  try {
    await app?.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    if (pool) {
      const { deletePrefix } = await import(
        "../packages/core/infrastructure/storage.js"
      );
      for (const id of owned) await deletePrefix(`assets/${id}/`);
      await pool.end();
    }
    if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  } finally {
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
it("creates HLS via native import and publishes actual HLS/retained source with one network-byte receipt", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/v1/assets/import",
    headers: {
      authorization: "Bearer " + secret,
      "idempotency-key": randomUUID(),
    },
    payload: { url: source, title: "Finite HLS" },
  });
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json().id;
  owned.push(id);
  await processAsset(id);
  const a = await row(id);
  expect(a.status).toBe("ready");
  expect(a.source_url).toBeNull();
  expect(a.output_files).toContain("master.m3u8");
  expect(JSON.stringify(await mux.video.assets.retrieve(id))).not.toContain(
    "secret=private",
  );
  const { downloadObject } = await import(
      "../packages/core/infrastructure/storage.js"
    ),
    { probeSource } = await import("../packages/media/processing/encode.js");
  const retained = join(dir, "retained");
  await downloadObject(a.source_key, retained);
  expect((await probeSource(retained)).hasAudio).toBe(true);
  expect(Number(a.source_size)).toBe((await stat(retained)).size);
  expect(await receipt(id)).toMatchObject([
    { accepted_bytes: String(networkBytes), kind: "url_import" },
  ]);
  expect(Number(a.source_size)).not.toBe(networkBytes);
});
it("reuses the accepted remux after a downstream failure without fetching manifests again or duplicating usage", async () => {
  const id = await create();
  hits.length = 0;
  faults.encode = true;
  try {
    await expect(processAsset(id)).rejects.toThrow(
      "HLS downstream unavailable",
    );
  } finally {
    faults.encode = false;
  }
  const count = hits.length;
  expect(count).toBeGreaterThan(1);
  expect(await receipt(id)).toMatchObject([
    { accepted_bytes: String(networkBytes), duration_ms: null },
  ]);
  await processAsset(id, ingest, 1);
  await processAsset(id);
  expect(hits).toHaveLength(count);
  expect((await row(id)).status).toBe("ready");
  expect(await receipt(id)).toHaveLength(1);
  expect(Number((await receipt(id))[0].duration_ms)).toBeGreaterThan(1900);
});
it("does not accept a stale attempt after fetching its HLS segments", async () => {
  const id = await create();
  const stale: typeof ingest = async (url, path, options) => {
    const size = await ingest(url, path, options);
    if (url.endsWith(".ts"))
      await pool.query(
        "UPDATE assets SET status='deleting',generation=2 WHERE id=$1",
        [id],
      );
    return size;
  };
  await processAsset(id, stale);
  expect((await row(id)).source_ingested_at).toBeNull();
  expect(await receipt(id)).toHaveLength(0);
  const { s3 } = await import("../packages/core/infrastructure/storage.js"),
    { config } = await import("../packages/core/infrastructure/config.js"),
    { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  expect(
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${id}/`,
        }),
      )
    ).Contents ?? [],
  ).toHaveLength(0);
});
it("retries transient HTTP failures and rejects unfinished or blocked HLS without accepting a source", async () => {
  const id = await create();
  fail = true;
  try {
    await expect(processAsset(id)).rejects.toMatchObject({
      code: "SOURCE_HTTP_ERROR",
      permanent: false,
    });
  } finally {
    fail = false;
  }
  expect(await receipt(id)).toHaveLength(0);
  await processAsset(id, ingest, 1);
  expect((await row(id)).status).toBe("ready");
  for (const [type, body, code] of [
    [
      "live",
      "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nx.ts\n",
      "SOURCE_HLS_UNSUPPORTED",
    ],
    [
      "blocked",
      "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1/internal\n#EXT-X-ENDLIST\n",
      "SOURCE_ADDRESS_BLOCKED",
    ],
  ]) {
    bodies.set("/" + type, body);
    const a = await create("http://public.example/" + type);
    await processAsset(a);
    expect(await row(a)).toMatchObject({
      status: "errored",
      error_code: code,
      source_ingested_at: null,
    });
    expect(await receipt(a)).toHaveLength(0);
  }
});
