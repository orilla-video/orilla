import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import pg from "pg";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { meterDelivery } from "../packages/core/usage/delivery-meter.js";

const database = "usage_receipt_fixture_" + randomUUID().replaceAll("-", "");
let db: pg.Pool,
  created = false;
let tenant: string, other: string, asset: string;
beforeAll(async () => {
  await pool.query(`CREATE DATABASE "${database}"`);
  created = true;
  const url = new URL(config.databaseUrl);
  url.pathname = "/" + database;
  db = new pg.Pool({ connectionString: url.href, max: 3 });
  await db.query(await readFile("packages/core/schema.sql", "utf8"));
});
beforeEach(async () => {
  tenant = randomUUID();
  other = randomUUID();
  asset = randomUUID();
  await db.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Usage fixture'),($2,'Other fixture')",
    [tenant, other],
  );
  await db.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,source_url) VALUES($1,$2,$3,'Receipt title','fixture.mp4','ready','fixture/source',50,2,'https://example.test/source?token=must-not-copy')",
    [asset, tenant, randomUUID()],
  );
});
afterAll(async () => {
  await db?.end();
  if (created) await pool.query(`DROP DATABASE "${database}" WITH (FORCE)`);
  await pool.end();
});
const complete = {
  outcome: "complete" as const,
  expectedBytes: 50,
  observedBytes: 50,
  confirmedBytes: 50,
  reason: null,
};

it("creates a pending receipt before delivery without copying capabilities", async () => {
  const { beginDeliveryReceipt } = await import(
    "../packages/core/usage/usage.js"
  );
  const id = await beginDeliveryReceipt(
    { tenantId: tenant, assetId: asset, generation: 1 },
    { kind: "segment", expectedBytes: 50, durationMs: 2000, tier: "720p" },
    db,
  );
  const row = (
    await db.query("SELECT * FROM video_delivery_receipts WHERE id=$1", [id])
  ).rows[0];
  expect(row).toMatchObject({
    tenant_id: tenant,
    asset_id: asset,
    generation: 1,
    outcome: "pending",
    expected_bytes: "50",
    observed_bytes: null,
    confirmed_bytes: null,
    finished_at: null,
  });
  expect(row.asset_snapshot.title).toBe("Receipt title");
  expect(JSON.stringify(row)).not.toContain("must-not-copy");
});

it("keeps completion idempotent and retains attribution after the asset row disappears", async () => {
  const { beginDeliveryReceipt, finishDeliveryReceipt } = await import(
    "../packages/core/usage/usage.js"
  );
  const id = (await beginDeliveryReceipt(
    { tenantId: tenant, assetId: asset, generation: 1 },
    { kind: "download", expectedBytes: 50, durationMs: 2000, tier: "720p" },
    db,
  ))!;
  expect(await finishDeliveryReceipt(id, complete, db)).toBe(true);
  expect(
    await finishDeliveryReceipt(
      id,
      {
        ...complete,
        outcome: "incomplete",
        confirmedBytes: null,
        reason: "client_close",
      },
      db,
    ),
  ).toBe(false);
  await db.query("DELETE FROM assets WHERE id=$1", [asset]);
  const row = (
    await db.query("SELECT * FROM video_delivery_receipts WHERE id=$1", [id])
  ).rows[0];
  expect(row).toMatchObject({
    tenant_id: tenant,
    asset_id: asset,
    outcome: "complete",
    observed_bytes: "50",
    confirmed_bytes: "50",
  });
  expect(row.asset_snapshot.title).toBe("Receipt title");
});

it("refuses stale generations, other tenants and assets that no longer accept delivery", async () => {
  const { beginDeliveryReceipt } = await import(
    "../packages/core/usage/usage.js"
  );
  const details = {
    kind: "segment" as const,
    expectedBytes: 50,
    durationMs: null,
    tier: null,
  };
  expect(
    await beginDeliveryReceipt(
      { tenantId: other, assetId: asset, generation: 1 },
      details,
      db,
    ),
  ).toBeNull();
  expect(
    await beginDeliveryReceipt(
      { tenantId: tenant, assetId: asset, generation: 2 },
      details,
      db,
    ),
  ).toBeNull();
  await db.query("UPDATE assets SET status='deleting' WHERE id=$1", [asset]);
  expect(
    await beginDeliveryReceipt(
      { tenantId: tenant, assetId: asset, generation: 1 },
      details,
      db,
    ),
  ).toBeNull();
  expect(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM video_delivery_receipts WHERE asset_id=$1",
        [asset],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("preserves the body and durable pending state when the actual completion write fails", async () => {
  const { beginDeliveryReceipt, finishDeliveryReceipt } = await import(
    "../packages/core/usage/usage.js"
  );
  const id = (await beginDeliveryReceipt(
    { tenantId: tenant, assetId: asset, generation: 1 },
    { kind: "segment", expectedBytes: 50, durationMs: 2000, tier: "720p" },
    db,
  ))!;
  await db.query(
    "CREATE FUNCTION reject_receipt_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled completion failure'; END $$; CREATE TRIGGER reject_receipt_completion BEFORE UPDATE ON video_delivery_receipts FOR EACH ROW EXECUTE FUNCTION reject_receipt_completion()",
  );
  let settled!: Promise<"recorded" | "pending">;
  const server = createServer((_req, response) => {
    response.writeHead(200, { "content-length": 50 });
    const meter = meterDelivery(
      response,
      Readable.from([Buffer.alloc(50, 7)]),
      50,
      (observation) =>
        finishDeliveryReceipt(id, observation, db).then(() => {}),
    );
    settled = meter.settled;
    meter.body.on("error", () => response.destroy());
    meter.body.pipe(response);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    );
    expect(
      Buffer.from(await response.arrayBuffer()).equals(Buffer.alloc(50, 7)),
    ).toBe(true);
    expect(await settled).toBe("pending");
    const row = (
      await db.query(
        "SELECT outcome,confirmed_bytes FROM video_delivery_receipts WHERE id=$1",
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ outcome: "pending", confirmed_bytes: null });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await db.query(
      "DROP TRIGGER reject_receipt_completion ON video_delivery_receipts; DROP FUNCTION reject_receipt_completion()",
    );
  }
  expect(await finishDeliveryReceipt(id, complete, db)).toBe(true);
});

it("handles a source failure while the durable receipt INSERT is still waiting", async () => {
  const { default: Fastify } = await import("fastify");
  const { sendMeteredMedia } = await import(
    "../apps/api/src/modules/playback/delivery-response.js"
  );
  const app = Fastify();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await db.query(
    "CREATE FUNCTION slow_receipt_begin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.08); RETURN NEW; END $$; CREATE TRIGGER slow_receipt_begin BEFORE INSERT ON video_delivery_receipts FOR EACH ROW EXECUTE FUNCTION slow_receipt_begin()",
  );
  const value = (await db.query("SELECT * FROM assets WHERE id=$1", [asset]))
    .rows[0];
  app.setErrorHandler((error, _req, reply) =>
    reply
      .code((error as { statusCode?: number }).statusCode ?? 500)
      .send({ error: "source failed" }),
  );
  app.get("/", async (req, reply) => {
    const source = new Readable({ read() {} });
    timer = setTimeout(
      () => source.destroy(new Error("controlled preparation failure")),
      10,
    );
    reply.header("Content-Length", 8).type("video/mp4");
    return sendMeteredMedia(req, reply, value, source, 8, "segment", {
      database: db,
    });
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(origin, { signal: AbortSignal.timeout(2000) });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "source failed" });
    expect(
      (
        await db.query(
          "SELECT outcome,reason,confirmed_bytes FROM video_delivery_receipts WHERE asset_id=$1",
          [asset],
        )
      ).rows,
    ).toEqual([
      { outcome: "incomplete", reason: "source_error", confirmed_bytes: null },
    ]);
  } finally {
    clearTimeout(timer);
    app.server.closeAllConnections();
    await app.close();
    await db.query(
      "DROP TRIGGER slow_receipt_begin ON video_delivery_receipts; DROP FUNCTION slow_receipt_begin()",
    );
  }
});

it("prunes only receipts outside ninety days and skips a locked old receipt", async () => {
  const { beginDeliveryReceipt, pruneDeliveryReceipts } = await import(
    "../packages/core/usage/usage.js"
  );
  const identity = { tenantId: tenant, assetId: asset, generation: 1 },
    measurement = {
      kind: "segment" as const,
      expectedBytes: 8,
      durationMs: null,
      tier: null,
    };
  const old = (await beginDeliveryReceipt(identity, measurement, db))!,
    otherOld = (await beginDeliveryReceipt(identity, measurement, db))!;
  const fresh = (await beginDeliveryReceipt(identity, measurement, db))!;
  await db.query(
    "UPDATE video_delivery_receipts SET started_at=now()-interval '91 days' WHERE id=ANY($1::uuid[])",
    [[old, otherOld]],
  );
  const lock = await db.connect();
  try {
    await lock.query("BEGIN");
    await lock.query(
      "SELECT id FROM video_delivery_receipts WHERE id=$1 FOR UPDATE",
      [old],
    );
    expect(await pruneDeliveryReceipts(db)).toBe(1);
    await lock.query("COMMIT");
    expect(await pruneDeliveryReceipts(db)).toBe(1);
    const ids = (
      await db.query(
        "SELECT id FROM video_delivery_receipts WHERE asset_id=$1",
        [asset],
      )
    ).rows.map((row) => row.id);
    expect(ids).toEqual([fresh]);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
});

it("rechecks authorization after receipt preparation and excludes a rejected response", async () => {
  const { default: Fastify } = await import("fastify");
  const { sendMeteredMedia } = await import(
    "../apps/api/src/modules/playback/delivery-response.js"
  );
  const app = Fastify(),
    value = (await db.query("SELECT * FROM assets WHERE id=$1", [asset]))
      .rows[0];
  let checks = 0;
  app.setErrorHandler((error, _req, reply) =>
    reply
      .code((error as { statusCode?: number }).statusCode ?? 500)
      .send({ error: "authorization failed" }),
  );
  app.get("/", (req, reply) => {
    reply.header("Content-Length", 8).type("video/mp4");
    return sendMeteredMedia(req, reply, value, Buffer.alloc(8), 8, "segment", {
      database: db,
      authorize: async () => {
        if (++checks === 2)
          throw Object.assign(new Error("controlled revocation"), {
            statusCode: 401,
          });
      },
    });
  });
  try {
    const response = await app.inject("/");
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authorization failed" });
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS n FROM video_delivery_receipts WHERE asset_id=$1",
          [asset],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await app.close();
  }
});

it("retains a durable pending receipt after the serving process is killed mid-body", async () => {
  const fixtureUrl = new URL(config.databaseUrl);
  fixtureUrl.pathname = "/" + database;
  const code = `
  import Fastify from 'fastify';
  import {Readable} from 'node:stream';
  import {pool} from './packages/core/infrastructure/db.ts';
  import {sendMeteredMedia} from './apps/api/src/modules/playback/delivery-response.ts';
  const asset=(await pool.query('SELECT * FROM assets WHERE id=$1',[process.env.USAGE_CRASH_ASSET])).rows[0];
  const app=Fastify();
  app.get('/',(req,reply)=>{reply.header('Content-Length',16).type('video/mp4');
   return sendMeteredMedia(req,reply,asset,Readable.from((async function*(){yield Buffer.alloc(8,7);await new Promise(()=>{});})()),16,'segment');});
  process.stdout.write(await app.listen({host:'127.0.0.1',port:0})+'\\n');
 `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", code],
    {
      env: {
        ...process.env,
        DATABASE_URL: fixtureUrl.href,
        USAGE_CRASH_ASSET: asset,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr!.resume();
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error("Crash fixture startup timeout")),
        5000,
      );
      child.stdout!.on("data", (chunk) => {
        output += chunk.toString();
        const line = output.trim();
        if (/^http:\/\/127\.0\.0\.1:\d+$/.test(line)) {
          clearTimeout(timer);
          resolve(line);
        } else if (output.length > 4096) {
          clearTimeout(timer);
          reject(new Error("Unexpected crash fixture output"));
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Crash fixture exited before startup"));
      });
    });
    const response = await fetch(origin, { signal: AbortSignal.timeout(5000) });
    reader = response.body!.getReader();
    expect((await reader.read()).value?.length).toBe(8);
    child.kill("SIGKILL");
    await exited;
    expect(
      (
        await db.query(
          "SELECT outcome,confirmed_bytes FROM video_delivery_receipts WHERE asset_id=$1",
          [asset],
        )
      ).rows,
    ).toEqual([{ outcome: "pending", confirmed_bytes: null }]);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await reader?.cancel().catch(() => {});
  }
});
