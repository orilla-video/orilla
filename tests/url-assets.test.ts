import { Client } from "pg";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { JobWithMetadata } from "pg-boss";
import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import Mux from "@mux/ts";
import { buildApp } from "../apps/api/src/app.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { hashSecret } from "../apps/api/src/modules/compatibility/auth.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import {
  createSourceDownloader,
  SourceError,
} from "../packages/media/processing/ingest.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
const faults = vi.hoisted(() => ({ encode: false }));
vi.mock("../packages/media/processing/encode.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../packages/media/processing/encode.js")
    >();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (faults.encode) throw new Error("Temporary encoder unavailable");
      return actual.encodeVideo(...args);
    },
  };
});
const tenant = randomUUID(),
  other = randomUUID(),
  token = randomUUID(),
  secret = randomBytes(32).toString("hex");
const app = await buildApp();
let sdk: Mux, dir: string, bytes: Buffer, port: number;
const ids: string[] = [];
let downloads = 0;
const server = createServer((_req, res) => {
  downloads++;
  res.writeHead(200, { "Content-Type": "video/mp4" });
  res.end(bytes);
});
const downloader = createSourceDownloader({
  resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  open: (url, options, cb) =>
    httpRequest(
      new URL(url.pathname, `http://127.0.0.1:${port}`),
      { ...options, lookup: undefined },
      cb,
    ),
});
const job = (id: string, retryCount = 0, generation = 1) =>
  ({
    data: { assetId: id, generation },
    retryCount,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
const auth = {
  authorization:
    "Basic " + Buffer.from(`${token}:${secret}`).toString("base64"),
};
beforeAll(async () => {
  for (const id of [tenant, other])
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
      id,
      "URL ingest test",
    ]);
  await pool.query(
    "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes) VALUES($1,$2,$3,$4)",
    [token, hashSecret(secret), tenant, ["video:read", "video:write"]],
  );
  sdk = new Mux({
    tokenId: token,
    tokenSecret: secret,
    baseURL: await app.listen({ host: "127.0.0.1", port: 0 }),
    maxRetries: 0,
  });
  dir = await mkdtemp(join(tmpdir(), "url-assets-"));
  const path = join(dir, "source.mp4");
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=30",
    "-t",
    "0.5",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    path,
  ]);
  bytes = await readFile(path);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
    [tenant, other],
  ]);
  await app.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
  await pool.end();
});
async function create() {
  const a = await sdk.video.assets.create({
    inputs: [
      {
        url: "https://public.example/video.mp4?signature=private-source-secret",
      },
    ],
    playback_policies: ["public"],
    meta: { title: "URL fixture" },
    passthrough: "import-123",
  });
  ids.push(a.id);
  return a;
}
it("creates via official SDK with an atomic job, event and policies without leaking source credentials", async () => {
  const a = await create();
  expect(a.status).toBe("preparing");
  expect(a.meta?.title).toBe("URL fixture");
  expect(a.playback_ids).toHaveLength(1);
  expect(JSON.stringify(a)).not.toContain("private-source-secret");
  const jobs = await pool.query("SELECT * FROM job_outbox WHERE asset_id=$1", [
    a.id,
  ]);
  expect(jobs.rowCount).toBe(1);
  expect(jobs.rows[0].kind).toBe("encode");
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE payload->'object'->>'id'=$1",
    [a.id],
  );
  expect(events.rowCount).toBe(1);
  expect(JSON.stringify(events.rows)).not.toContain("private-source-secret");
  await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
    token,
    other,
  ]);
  try {
    await expect(sdk.video.assets.retrieve(a.id)).rejects.toMatchObject({
      status: 404,
    });
  } finally {
    await pool.query("UPDATE access_tokens SET tenant_id=$2 WHERE id=$1", [
      token,
      tenant,
    ]);
  }
  const before = downloads;
  await processEncoding(job(a.id), downloader);
  expect(downloads).toBe(before + 1);
  const ready = await sdk.video.assets.retrieve(a.id);
  expect(ready.status).toBe("ready");
  expect(ready.duration).toBeGreaterThan(0);
  const row = (await pool.query("SELECT * FROM assets WHERE id=$1", [a.id]))
    .rows[0];
  expect(row.source_url).toBeNull();
  expect(Number(row.source_size)).toBe(bytes.length);
  const source = await s3.send(
    new GetObjectCommand({ Bucket: config.bucket, Key: row.source_key }),
  );
  expect(Buffer.from(await source.Body!.transformToByteArray())).toEqual(bytes);
  const stream = await app.inject(`/stream/${ready.playback_ids![0].id}.m3u8`);
  expect(stream.statusCode).toBe(200);
  expect(stream.body).toContain("#EXTM3U");
  await processEncoding(job(a.id), downloader);
  expect(downloads).toBe(before + 1);
  expect(
    (
      await pool.query(
        "SELECT * FROM asset_events WHERE asset_id=$1 AND type='ready'",
        [a.id],
      )
    ).rowCount,
  ).toBe(1);
});
it("rejects invalid sources, ambiguous inputs and unsupported track transformations without creating assets", async () => {
  for (const body of [
    { inputs: [{ url: "http://127.0.0.1/v" }] },
    { inputs: [] },
    {
      inputs: [
        { url: "https://example.com/v" },
        { url: "https://example.com/a" },
      ],
    },
    { inputs: [{ url: "https://example.com/v", start_time: 2 }] },
    {
      inputs: [{ url: "https://example.com/v" }],
      input: [{ url: "https://example.com/v" }],
    },
  ])
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/video/v1/assets",
          headers: auth,
          payload: body,
        })
      ).statusCode,
    ).toBe(400);
  const response = await app.inject({
    method: "POST",
    url: "/video/v1/assets",
    headers: auth,
    payload: { input: [{ url: "https://example.com/legacy.mp4" }] },
  });
  expect(response.statusCode).toBe(201);
  ids.push(response.json().data.id);
  expect(response.json().data.playback_ids).toEqual([]);
});
it("retains a durable downloaded source across encoder failure and retry without fetching the URL again", async () => {
  const a = await create(),
    before = downloads;
  faults.encode = true;
  try {
    await expect(processEncoding(job(a.id), downloader)).rejects.toThrow(
      "Temporary encoder",
    );
  } finally {
    faults.encode = false;
  }
  const row = (await pool.query("SELECT * FROM assets WHERE id=$1", [a.id]))
    .rows[0];
  expect(row.status).toBe("processing");
  expect(row.processing_token).toBeNull();
  expect(row.source_ingested_at).not.toBeNull();
  await processEncoding(job(a.id, 1), async () => {
    throw new Error("Must reuse stored source");
  });
  expect((await sdk.video.assets.retrieve(a.id)).status).toBe("ready");
  expect(downloads).toBe(before + 1);
});
it("keeps a source that committed before its acknowledgment was lost and reuses it on retry", async () => {
  const a = await create();
  const original = Client.prototype.query as (...args: any[]) => any,
    armed = new WeakSet<Client>();
  let failed = false;
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: Client,
    ...args: any[]
  ) {
    const result = Reflect.apply(original, this, args),
      sql = args[0];
    if (result && typeof result.then === "function")
      return result.then((value: any) => {
        if (
          typeof sql === "string" &&
          sql.startsWith("UPDATE assets SET source_key=") &&
          args[1]?.[0] === a.id
        )
          armed.add(this);
        if (sql === "COMMIT" && armed.has(this) && !failed) {
          failed = true;
          throw new Error("Source acknowledgment lost");
        }
        return value;
      });
    return result;
  } as any);
  try {
    await expect(processEncoding(job(a.id), downloader)).rejects.toThrow(
      "Source acknowledgment lost",
    );
  } finally {
    spy.mockRestore();
  }
  expect(
    (
      await pool.query(
        "SELECT accepted_bytes,duration_ms FROM video_ingest_receipts WHERE asset_id=$1",
        [a.id],
      )
    ).rows,
  ).toEqual([{ accepted_bytes: String(bytes.length), duration_ms: null }]);
  await processEncoding(job(a.id, 1), async () => {
    throw new Error("Must reuse stored source");
  });
  expect((await sdk.video.assets.retrieve(a.id)).status).toBe("ready");
  expect(failed).toBe(true);
});
it("retries transient ingest errors and publishes one terminal event for permanent errors", async () => {
  const a = await create();
  await expect(
    processEncoding(job(a.id), async () => {
      throw new SourceError("SOURCE_HTTP_ERROR", false);
    }),
  ).rejects.toMatchObject({ code: "SOURCE_HTTP_ERROR" });
  expect((await sdk.video.assets.retrieve(a.id)).status).toBe("preparing");
  await processEncoding(job(a.id, 1), async () => {
    throw new SourceError("SOURCE_ADDRESS_BLOCKED");
  });
  const failed = await sdk.video.assets.retrieve(a.id);
  expect(failed.status).toBe("errored");
  expect(failed.errors?.messages).toEqual(["SOURCE_ADDRESS_BLOCKED"]);
  await processEncoding(job(a.id, 2), downloader);
  expect(
    (
      await pool.query(
        "SELECT * FROM asset_events WHERE asset_id=$1 AND type='errored'",
        [a.id],
      )
    ).rowCount,
  ).toBe(1);
});
it("fences deletion during ingest, aborts the download and removes all asset objects", async () => {
  const a = await create();
  let started!: () => void;
  const beginning = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = processEncoding(job(a.id), async (_url, _path, options) => {
    started();
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener(
        "abort",
        () => reject(new Error("cancelled")),
        { once: true },
      ),
    );
  });
  await beginning;
  await sdk.video.assets.delete(a.id);
  await expect(running).resolves.toBeUndefined();
  await processCleanup(job(a.id, 0, 2));
  expect(
    (await pool.query("SELECT status FROM assets WHERE id=$1", [a.id])).rows[0]
      .status,
  ).toBe("deleted");
  await processEncoding(job(a.id), downloader);
  expect(
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${a.id}/`,
        }),
      )
    ).Contents ?? [],
  ).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT * FROM asset_events WHERE asset_id=$1 AND type='ready'",
        [a.id],
      )
    ).rowCount,
  ).toBe(0);
});

it("updates compatible metadata using the SDK, snapshots events, and preserves unrelated fields without re-encoding", async () => {
  const a = await create();
  await sdk.video.assets.update(a.id, {
    meta: { title: "Renamed", external_id: "catalogue-1" },
    passthrough: "tag",
  });
  const b = await sdk.video.assets.update(a.id, {
    meta: { creator_id: "author-1" },
  });
  expect(b.meta).toEqual({
    title: "Renamed",
    external_id: "catalogue-1",
    creator_id: "author-1",
  });
  const before = (
    await pool.query("SELECT generation,title FROM assets WHERE id=$1", [a.id])
  ).rows[0];
  expect(before).toEqual({ generation: 1, title: "Renamed" });
  const cleared = await sdk.video.assets.update(a.id, { passthrough: "" });
  expect(cleared.passthrough).toBe("");
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `/video/v1/assets/${a.id}`,
        headers: auth,
        payload: { thumbnail_time: 2 },
      })
    ).statusCode,
  ).toBe(400);
  const events = await pool.query(
    "SELECT payload FROM webhook_events WHERE payload->'object'->>'id'=$1 AND type='video.asset.updated' ORDER BY created_at,id",
    [a.id],
  );
  expect(events.rowCount).toBe(3);
  expect(events.rows[0].payload.data.meta).toEqual({
    title: "Renamed",
    external_id: "catalogue-1",
  });
  expect(
    (
      await pool.query(
        "SELECT * FROM job_outbox WHERE asset_id=$1 AND kind='encode'",
        [a.id],
      )
    ).rowCount,
  ).toBe(1);
  await sdk.video.assets.delete(a.id);
  await expect(
    sdk.video.assets.update(a.id, { meta: { title: "No" } }),
  ).rejects.toMatchObject({ status: 404 });
});
