import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
const fixture = vi.hoisted(() => ({
  name: "writeintents_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
  created: false,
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
    transaction: async <T>(fn: (client: pg.PoolClient) => Promise<T>) => {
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
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { pruneMediaHistory } from "../packages/core/assets/media-history.js";
let ledger: typeof import("../packages/core/infrastructure/storage-write-intents.js");
let admin: pg.Pool, tenant: string, asset: string, prefix: string;
let storage: typeof import("../packages/core/infrastructure/storage.js");
let directory: string, client: S3Client;
let mode = "normal",
  putRequests = 0,
  pendingAtPut = 0;
const objects = new Map<string, Buffer>();
let held: { response: ServerResponse; key: string; bytes: Buffer } | undefined;
let arrived: Promise<void>, arrivedResolve: () => void;
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://fixture.invalid");
  if (request.method === "PUT") {
    putRequests++;
    const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const bytes = Buffer.concat(parts);
    pendingAtPut = Number(
      (
        await pool.query(
          "SELECT count(*) FROM storage_write_intents WHERE object_key=$1 AND writer_finished_at IS NULL",
          [key],
        )
      ).rows[0].count,
    );
    if (mode === "hold-put") {
      held = { response, key, bytes };
      arrivedResolve();
      return;
    }
    objects.set(key, bytes);
    if (mode === "put-error") {
      response.writeHead(500);
      response.end("<Error><Code>InternalError</Code></Error>");
      return;
    }
    response.setHeader("ETag", '"owned"');
    response.end();
    return;
  }
  if (url.searchParams.get("list-type") === "2") {
    if (mode === "list-error") {
      response.writeHead(503);
      response.end();
      return;
    }
    const prefix = url.searchParams.get("prefix") ?? "";
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix));
    response.setHeader("content-type", "application/xml");
    response.end(
      `<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>${keys.length}</KeyCount>${keys.map((key) => `<Contents><Key>${key}</Key><Size>${objects.get(key)!.length}</Size></Contents>`).join("")}</ListBucketResult>`,
    );
    return;
  }
  if (request.method === "POST" && url.searchParams.has("delete")) {
    let body = "";
    for await (const part of request) body += part;
    for (const match of body.matchAll(/<Key>(.*?)<\/Key>/g))
      objects.delete(match[1]);
    response.setHeader("content-type", "application/xml");
    response.end("<DeleteResult/>");
    return;
  }
  response.writeHead(400);
  response.end();
});
function releaseHeld() {
  if (held) {
    const value = held;
    held = undefined;
    objects.set(value.key, value.bytes);
    value.response.setHeader("ETag", '"owned"');
    value.response.end();
  }
}

beforeAll(async () => {
  const url = new URL(config.databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.search || url.hash)
    throw Error("Owned loopback fixtures only");
  admin = new pg.Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  fixture.created = true;
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  const module = "../packages/core/infrastructure/storage-write-intents.js";
  ledger = await import(module);
  storage = await import("../packages/core/infrastructure/storage.js");
  directory = await mkdtemp(join(tmpdir(), "orilla-write-intents-"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  client = new S3Client({
    endpoint: `http://127.0.0.1:${port}`,
    region: "us-east-1",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "owned", secretAccessKey: "owned" },
  });
});
beforeEach(async () => {
  mode = "normal";
  putRequests = pendingAtPut = 0;
  objects.clear();
  arrived = new Promise((resolve) => {
    arrivedResolve = resolve;
  });
  vi.spyOn(storage.s3, "send").mockImplementation((...args) =>
    Reflect.apply(client.send, client, args),
  );
  vi.spyOn(storage.s3Cleanup, "send").mockImplementation((...args) =>
    Reflect.apply(client.send, client, args),
  );
  // Owner removal deliberately retains orphan write receipts.
  if (
    (await pool.query("SELECT to_regclass('storage_write_intents') AS receipt"))
      .rows[0].receipt
  )
    await pool.query("TRUNCATE storage_write_intents");
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  asset = randomUUID();
  prefix = `assets/${asset}/output/`;
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Write intent fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size) VALUES($1,$2,$3,'Fixture','fixture.mp4','ready',$4,1)",
    [asset, tenant, randomUUID(), `assets/${asset}/source`],
  );
});
afterEach(() => {
  releaseHeld();
  vi.restoreAllMocks();
});
afterAll(async () => {
  client?.destroy();
  storage?.s3.destroy();
  storage?.s3Observation.destroy();
  storage?.s3Cleanup.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
  await pool.end();
  if (fixture.created)
    await admin.query(`DROP DATABASE "${fixture.name}" WITH (FORCE)`);
  await admin?.end();
});
async function rows() {
  return (
    await pool.query(
      "SELECT * FROM storage_write_intents ORDER BY created_at,id",
    )
  ).rows;
}

it("commits each exact-key write size independently before any remote write", async () => {
  const first = await ledger.beginAssetFileWrite(prefix + "image.jpg", 7);
  const second = await ledger.beginAssetFileWrite(prefix + "image.jpg", 11);
  expect(first).not.toBe(second);
  expect(
    (await rows()).map((r) => [
      r.asset_id,
      r.tenant_id,
      r.object_key,
      r.bytes,
      r.writer_finished_at,
      r.cleaned_at,
    ]),
  ).toEqual([
    [asset, tenant, prefix + "image.jpg", "7", null, null],
    [asset, tenant, prefix + "image.jpg", "11", null, null],
  ]);
});
it("leaves keys outside the asset UUID namespace untracked", async () => {
  expect(
    await ledger.beginAssetFileWrite("owned/result.mp4", 1),
  ).toBeUndefined();
  expect(await ledger.beginAssetPrefixCleanup("owned/")).toBeUndefined();
  expect(await rows()).toHaveLength(0);
});
it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity])(
  "rejects invalid declared byte size %s before reserving",
  async (size) => {
    await expect(
      ledger.beginAssetFileWrite(prefix + "file", size),
    ).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
  },
);
it("refuses a missing asset owner before allowing a remote write", async () => {
  await expect(
    ledger.beginAssetFileWrite(`assets/${randomUUID()}/file`, 1),
  ).rejects.toThrow("Storage write owner unavailable");
});
it("releases only writers acknowledged before the cleanup boundary", async () => {
  const before = await ledger.beginAssetFileWrite(prefix + "first", 3);
  await ledger.finishAssetFileWrite(before!);
  const pending = await ledger.beginAssetFileWrite(prefix + "pending", 5);
  const scope = await ledger.beginAssetPrefixCleanup(prefix);
  await ledger.finishAssetFileWrite(pending!);
  await pool.query(
    "UPDATE storage_write_intents SET writer_finished_at=clock_timestamp()-interval '1 year' WHERE id=$1",
    [pending],
  );
  const later = await ledger.beginAssetFileWrite(prefix + "later", 7);
  await ledger.finishAssetFileWrite(later!);
  const unknown = await ledger.beginAssetFileWrite(prefix + "unknown", 9);
  const neighbor = await ledger.beginAssetFileWrite(
    prefix.slice(0, -1) + "-neighbor/keep",
    11,
  );
  await ledger.finishAssetFileWrite(neighbor!);
  await ledger.finishAssetPrefixCleanup(scope!);
  const current = new Map((await rows()).map((r) => [r.id, r]));
  expect(current.get(before)!.cleaned_at).toBeInstanceOf(Date);
  for (const id of [pending, later, unknown, neighbor])
    expect(current.get(id)!.cleaned_at).toBeNull();
  await ledger.finishAssetPrefixCleanup(
    (await ledger.beginAssetPrefixCleanup(prefix))!,
  );
  const next = new Map((await rows()).map((r) => [r.id, r]));
  for (const id of [before, pending, later])
    expect(next.get(id)!.cleaned_at).toBeInstanceOf(Date);
  for (const id of [unknown, neighbor])
    expect(next.get(id)!.cleaned_at).toBeNull();
});
it("retains receipts when their asset and environment disappear", async () => {
  await ledger.beginAssetFileWrite(prefix + "unknown", 13);
  await pool.query("DELETE FROM assets WHERE id=$1", [asset]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  expect(await rows()).toMatchObject([
    {
      asset_id: asset,
      tenant_id: null,
      bytes: "13",
      writer_finished_at: null,
      cleaned_at: null,
    },
  ]);
});
it("preserves a bounded retry when an eligible receipt is locked", async () => {
  const id = await ledger.beginAssetFileWrite(prefix + "locked", 1);
  await ledger.finishAssetFileWrite(id!);
  const scope = await ledger.beginAssetPrefixCleanup(prefix);
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query(
      "SELECT id FROM storage_write_intents WHERE id=$1 FOR UPDATE",
      [id],
    );
    await expect(ledger.finishAssetPrefixCleanup(scope!)).rejects.toThrow();
    expect((await rows())[0].cleaned_at).toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await ledger.finishAssetPrefixCleanup(scope!);
  expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
});
it("uses independent bounded batches and preserves remaining cleanup work", async () => {
  await pool.query(
    "INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,writer_finished_at,writer_finished_order) SELECT gen_random_uuid(),$1,$2,$3||n,1,clock_timestamp(),nextval('storage_write_order') FROM generate_series(1,10001) n",
    [asset, tenant, prefix],
  );
  const scope = await ledger.beginAssetPrefixCleanup(prefix);
  await expect(ledger.finishAssetPrefixCleanup(scope!)).rejects.toThrow(
    "Storage accounting cleanup incomplete",
  );
  expect(
    (
      await pool.query(
        "SELECT count(*) FROM storage_write_intents WHERE cleaned_at IS NOT NULL",
      )
    ).rows[0].count,
  ).toBe("10000");
  await ledger.finishAssetPrefixCleanup(scope!);
  expect(
    (
      await pool.query(
        "SELECT count(*) FROM storage_write_intents WHERE cleaned_at IS NULL",
      )
    ).rows[0].count,
  ).toBe("0");
});
it("retirement requires both old confirmations and preserves the independent row budget", async () => {
  const now = Date.now(),
    old = new Date(now - 91 * 86400000),
    cutoff = new Date(now - 90 * 86400000);
  await pool.query(
    "INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,created_at,writer_finished_at,cleaned_at,writer_finished_order) SELECT gen_random_uuid(),$1,$2,$3||n,1,$4,$4,$4,nextval('storage_write_order') FROM generate_series(1,3) n",
    [asset, tenant, prefix, old],
  );
  await pool.query(
    "INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,created_at,writer_finished_at,cleaned_at,writer_finished_order) VALUES(gen_random_uuid(),$1,$2,$3,1,$4,NULL,NULL,NULL),(gen_random_uuid(),$1,$2,$5,1,$4,$6,$6,nextval('storage_write_order'))",
    [asset, tenant, prefix + "unknown", old, prefix + "boundary", cutoff],
  );
  const disabled = await transaction((db) =>
    pruneMediaHistory(db, { now, retentionDays: 0, limit: 2 }),
  );
  expect(disabled).toMatchObject({ storage_write_intents: 0 });
  const result = await transaction((db) =>
    pruneMediaHistory(db, { now, limit: 2 }),
  );
  expect(result).toMatchObject({ storage_write_intents: 2 });
  expect(await rows()).toHaveLength(3);
  await transaction((db) => pruneMediaHistory(db, { now, limit: 2 }));
  expect((await rows()).map((r) => r.object_key).sort()).toEqual([
    prefix + "boundary",
    prefix + "unknown",
  ]);
});

it("completes exactly ten full accounting batches without an unnecessary retry", async () => {
  await pool.query(
    "INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes,writer_finished_at,writer_finished_order) SELECT gen_random_uuid(),$1,$2,$3||n,1,clock_timestamp(),nextval('storage_write_order') FROM generate_series(1,10000) n",
    [asset, tenant, prefix],
  );
  await expect(
    ledger.finishAssetPrefixCleanup(
      (await ledger.beginAssetPrefixCleanup(prefix))!,
    ),
  ).resolves.toBeUndefined();
  expect(
    (
      await pool.query(
        "SELECT count(*) FROM storage_write_intents WHERE cleaned_at IS NULL",
      )
    ).rows[0].count,
  ).toBe("0");
});

async function file() {
  const path = join(directory, randomUUID() + ".mp4");
  await writeFile(path, "owned file bytes");
  return path;
}
it("transport: commits byte intent before actual PUT and releases after later prefix deletion", async () => {
  expect(await storage.uploadFile(prefix + "result.mp4", await file())).toBe(
    true,
  );
  expect(pendingAtPut).toBe(1);
  expect(await rows()).toMatchObject([
    { bytes: "16", writer_finished_at: expect.any(Date), cleaned_at: null },
  ]);
  await storage.deletePrefix(prefix);
  expect(objects.size).toBe(0);
  expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
});
it("transport: an intent commit failure emits no PUT", async () => {
  await pool.query(
    "CREATE FUNCTION reject_write_intent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned intent refusal'; END $$; CREATE TRIGGER reject_write_intent BEFORE INSERT ON storage_write_intents FOR EACH ROW EXECUTE FUNCTION reject_write_intent()",
  );
  try {
    await expect(
      storage.uploadFile(prefix + "result.mp4", await file()),
    ).rejects.toThrow("Owned intent refusal");
    expect(putRequests).toBe(0);
    expect(objects.size).toBe(0);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_write_intent ON storage_write_intents; DROP FUNCTION reject_write_intent()",
    );
  }
});
it("transport: an uncertain remote write remains reserved after an empty cleanup", async () => {
  mode = "put-error";
  // The SDK logs its expected refusal to retry a streaming body.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(
    storage.uploadFile(prefix + "uncertain.mp4", await file()),
  ).rejects.toThrow();
  expect(putRequests).toBe(1);
  expect(await rows()).toMatchObject([
    { writer_finished_at: null, cleaned_at: null },
  ]);
  mode = "normal";
  await storage.deletePrefix(prefix);
  expect(objects.size).toBe(0);
  expect(await rows()).toMatchObject([
    { writer_finished_at: null, cleaned_at: null },
  ]);
});
it("transport: a later PUT acknowledgement cannot certify an earlier empty cleanup", async () => {
  mode = "hold-put";
  const writing = storage.uploadFile(prefix + "late.mp4", await file());
  try {
    await Promise.race([
      arrived,
      writing.then(() => {
        throw Error("PUT did not wait");
      }),
    ]);
    await storage.deletePrefix(prefix);
    expect((await rows())[0].cleaned_at).toBeNull();
    releaseHeld();
    expect(await writing).toBe(true);
    expect(objects.has(prefix + "late.mp4")).toBe(true);
    expect(await rows()).toMatchObject([
      { writer_finished_at: expect.any(Date), cleaned_at: null },
    ]);
    await storage.deletePrefix(prefix);
    expect(objects.size).toBe(0);
    expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
  } finally {
    releaseHeld();
    await writing.catch(() => {});
  }
});
it("transport: cancellation after intent commit confirms no remote write and emits no PUT", async () => {
  const controller = new AbortController();
  const begin = ledger.beginAssetFileWrite;
  vi.spyOn(ledger, "beginAssetFileWrite").mockImplementation(
    async (...args) => {
      const id = await begin(...args);
      controller.abort();
      return id;
    },
  );
  await expect(
    storage.uploadFile(
      prefix + "cancelled.mp4",
      await file(),
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(putRequests).toBe(0);
  expect(await rows()).toMatchObject([
    { writer_finished_at: expect.any(Date), cleaned_at: null },
  ]);
  await storage.deletePrefix(prefix);
  expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
});
it("transport: failed prefix observations do not release acknowledged file credit", async () => {
  await storage.uploadFile(prefix + "result.mp4", await file());
  mode = "list-error";
  await expect(storage.deletePrefix(prefix)).rejects.toThrow();
  expect((await rows())[0].cleaned_at).toBeNull();
  mode = "normal";
  await storage.deletePrefix(prefix);
  expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
});
it("transport: ambiguous successful retry receipts keep byte intent pending", async () => {
  vi.mocked(storage.s3.send).mockImplementation(async (...args) => {
    const result = await Reflect.apply(client.send, client, args);
    return { ...result, $metadata: { ...result.$metadata, attempts: 2 } };
  });
  expect(await storage.uploadFile(prefix + "retry.mp4", await file())).toBe(
    false,
  );
  expect(await rows()).toMatchObject([
    { writer_finished_at: null, cleaned_at: null },
  ]);
  await storage.deletePrefix(prefix);
  expect((await rows())[0].cleaned_at).toBeNull();
});

it("transport: a failed acknowledgement commit keeps a remotely stored file uncertain", async () => {
  await pool.query(
    "CREATE FUNCTION reject_write_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned acknowledgement refusal'; END $$; CREATE TRIGGER reject_write_ack BEFORE UPDATE OF writer_finished_at ON storage_write_intents FOR EACH ROW EXECUTE FUNCTION reject_write_ack()",
  );
  try {
    await expect(
      storage.uploadFile(prefix + "lost-ack.mp4", await file()),
    ).rejects.toThrow("Owned acknowledgement refusal");
    expect(objects.has(prefix + "lost-ack.mp4")).toBe(true);
    expect(await rows()).toMatchObject([
      { writer_finished_at: null, cleaned_at: null },
    ]);
    await storage.deletePrefix(prefix);
    expect(objects.size).toBe(0);
    expect(await rows()).toMatchObject([
      { writer_finished_at: null, cleaned_at: null },
    ]);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_write_ack ON storage_write_intents; DROP FUNCTION reject_write_ack()",
    );
  }
});
it("transport: cleanup commits no release for locked receipts and succeeds on a later retry", async () => {
  await storage.uploadFile(prefix + "locked.mp4", await file());
  const id = (await rows())[0].id;
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query(
      "SELECT id FROM storage_write_intents WHERE id=$1 FOR UPDATE",
      [id],
    );
    await expect(storage.deletePrefix(prefix)).rejects.toThrow(
      "Storage accounting cleanup incomplete",
    );
    expect(objects.size).toBe(0);
    expect((await rows())[0].cleaned_at).toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await storage.deletePrefix(prefix);
  expect((await rows())[0].cleaned_at).toBeInstanceOf(Date);
});
it("migration preserves receipts, sequence ordering and existing environment limits", async () => {
  const id = await ledger.beginAssetFileWrite(prefix + "existing", 17);
  await ledger.finishAssetFileWrite(id);
  const before = (await rows())[0];
  await pool.query(
    "UPDATE environment_quotas SET max_assets=20,max_active_ingests=1,max_source_bytes=10737418240 WHERE tenant_id=$1",
    [tenant],
  );
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  expect((await rows())[0]).toEqual(before);
  expect(
    (
      await pool.query(
        "SELECT max_assets,max_active_ingests,max_source_bytes FROM environment_quotas WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0],
  ).toEqual({
    max_assets: 20,
    max_active_ingests: 1,
    max_source_bytes: "10737418240",
  });
  const scope = await ledger.beginAssetPrefixCleanup(prefix);
  expect(BigInt(scope!.fence)).toBeGreaterThan(
    BigInt(before.writer_finished_order),
  );
});
