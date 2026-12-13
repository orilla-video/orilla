import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import pg from "pg";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

const fixture = vi.hoisted(() => ({
  name: "privatedelivery_" + globalThis.crypto.randomUUID().replaceAll("-", ""),
  created: false,
}));
vi.mock("../packages/core/infrastructure/config.js", async (original) => {
  const actual =
    await original<
      typeof import("../packages/core/infrastructure/config.js")
    >();
  const url = new URL(actual.config.databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.search ||
    url.hash
  )
    throw Error("Owned loopback database fixtures only.");
  url.pathname = "/" + fixture.name;
  return {
    ...actual,
    config: {
      ...actual.config,
      databaseUrl: url.href,
      signingSecret: "a".repeat(64),
      s3Endpoint: "http://127.0.0.1:1",
      s3PublicEndpoint: "http://127.0.0.1:1",
      s3AccessKey: "fixture",
      s3SecretKey: "fixture",
      bucket: "fixture",
      smtp: null,
    },
  };
});
import { config } from "../packages/core/infrastructure/config.js";
import { pool } from "../packages/core/infrastructure/db.js";
import { s3 } from "../packages/core/infrastructure/storage.js";
import { stopDeliveryReceipts } from "../packages/core/usage/usage.js";
import { createDownloadSigner } from "../packages/core/assets/downloads.js";
import { createMasterGrant } from "../packages/core/assets/master.js";
import { buildApp } from "../apps/api/src/app.js";

type Kind = "download" | "master";
let app: Awaited<ReturnType<typeof buildApp>>,
  admin: pg.Pool,
  base: string,
  tenant: string;
const bytes = Buffer.from("private-delivery-fixture-0123456789");
let afterHead = async () => {},
  afterGet = async () => {};
const sources: Readable[] = [];
beforeAll(async () => {
  const url = new URL(config.databaseUrl);
  url.pathname = "/postgres";
  admin = new pg.Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  fixture.created = true;
  await pool.query(await readFile("packages/core/schema.sql", "utf8"));
  app = await buildApp();
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
  tenant = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Private delivery fixture')",
    [tenant],
  );
  afterHead = afterGet = async () => {};
  sources.length = 0;
  vi.spyOn(s3, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      await afterHead();
      return { ContentLength: bytes.length };
    }
    if (command instanceof GetObjectCommand) {
      const range = command.input.Range?.match(/^bytes=(\d+)-(\d+)$/);
      const body = Readable.from([
        range ? bytes.subarray(Number(range[1]), Number(range[2]) + 1) : bytes,
      ]);
      sources.push(body);
      await afterGet();
      return { Body: body };
    }
    throw Error("Unexpected storage operation in private delivery fixture.");
  }) as typeof s3.send);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await app?.close();
  await stopDeliveryReceipts();
  await pool.end();
  if (fixture.created)
    await admin.query(`DROP DATABASE "${fixture.name}" WITH (FORCE)`);
  await admin?.end();
});
async function target(kind: Kind) {
  const assetId = randomUUID(),
    childId = randomUUID(),
    prefix = `fixture/${kind}/${childId}`;
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration) VALUES($1,$2,$3,'Private file','fixture.mp4','ready','fixture/source',1,1)",
    [assetId, tenant, randomUUID()],
  );
  if (kind === "download") {
    await pool.query(
      "INSERT INTO static_renditions(id,asset_id,resolution,name,status,output_prefix,filesize) VALUES($1,$2,'720p','720p.mp4','ready',$3,$4)",
      [childId, assetId, prefix, bytes.length],
    );
    const grant = await createDownloadSigner(config.signingSecret).sign({
      assetId,
      tenantId: tenant,
      generation: 1,
      renditionId: childId,
      renditionGeneration: 1,
    });
    return {
      kind,
      assetId,
      childId,
      prefix,
      url: `${base}/downloads/${assetId}/${childId}?token=${encodeURIComponent(grant.token)}`,
    };
  }
  await pool.query(
    "INSERT INTO master_exports(id,asset_id,asset_generation,status,output_prefix,expires_at) VALUES($1,$2,1,'ready',$3,now()+interval '1 hour')",
    [childId, assetId, prefix],
  );
  const token = await createMasterGrant(
    {
      assetId,
      tenantId: tenant,
      generation: 1,
      exportId: childId,
      exportGeneration: 1,
    },
    Math.floor(Date.now() / 1000) + 900,
  );
  return {
    kind,
    assetId,
    childId,
    prefix,
    url: `${base}/masters/${assetId}/${childId}/master.mp4?token=${encodeURIComponent(token)}`,
  };
}
async function revoke(t: Awaited<ReturnType<typeof target>>) {
  await pool.query(
    `UPDATE ${t.kind === "download" ? "static_renditions" : "master_exports"} SET status='deleting',generation=generation+1 WHERE id=$1`,
    [t.childId],
  );
}
async function receiptCount() {
  return Number(
    (await pool.query("SELECT count(*) FROM video_delivery_receipts")).rows[0]
      .count,
  );
}

it.each(
  (["download", "master"] as const).flatMap((kind) =>
    [
      { label: "full", method: "GET", range: undefined, status: 200 },
      { label: "metadata", method: "HEAD", range: undefined, status: 200 },
      { label: "suffix", method: "GET", range: "bytes=-4", status: 206 },
      { label: "invalid", method: "GET", range: "bytes=999-", status: 416 },
    ].map((request) => ({ kind, ...request })),
  ),
)(
  "preserves original private $kind representation for $label requests",
  async ({ kind, method, range, status }) => {
    const t = await target(kind);
    const response = await fetch(t.url, {
      method,
      headers: {
        "accept-encoding": "gzip, br",
        ...(range ? { range } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    const body = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).toContain("no-transform");
    expect(response.headers.get("content-encoding")).toBeNull();
    if (method === "HEAD") {
      expect(body.length).toBe(0);
      expect(response.headers.get("content-length")).toBe(String(bytes.length));
    } else if (status === 416) {
      expect(body.length).toBe(0);
      expect(response.headers.get("content-range")).toBe(
        `bytes */${bytes.length}`,
      );
    } else if (status === 206) {
      expect(body).toEqual(Buffer.from("6789"));
      expect(response.headers.get("content-length")).toBe("4");
      expect(response.headers.get("content-range")).toBe("bytes 31-34/35");
    } else expect(body).toEqual(bytes);
  },
);

it.each(["download", "master"] as const)(
  "rejects private %s revoked while its storage metadata is pending",
  async (kind) => {
    const t = await target(kind);
    afterHead = () => revoke(t);
    const response = await fetch(t.url, { signal: AbortSignal.timeout(5000) });
    await response.arrayBuffer();
    expect(response.status).toBe(404);
    expect(sources).toHaveLength(0);
    expect(await receiptCount()).toBe(0);
  },
);

async function denied(response: Response, status = 404, pending = false) {
  const body = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(status);
  expect(body.equals(bytes)).toBe(false);
  expect(response.headers.get("content-disposition")).toBeNull();
  expect(response.headers.get("content-range")).toBeNull();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(sources.every((source) => source.destroyed)).toBe(true);
  if (!pending) expect(await receiptCount()).toBe(0);
}
async function duringReceipt(
  t: Awaited<ReturnType<typeof target>>,
  change: () => Promise<void>,
) {
  const lock = randomInt(1, 1_000_000_000),
    name = "private_wait_" + randomUUID().replaceAll("-", "");
  const blocker = await pool.connect();
  let request: Promise<Response> | undefined, response: Response | undefined;
  try {
    await blocker.query("SELECT pg_advisory_lock($1::bigint)", [lock]);
    await pool.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_advisory_xact_lock(${lock}::bigint); RETURN NEW; END$$`,
    );
    await pool.query(
      `CREATE TRIGGER ${name} BEFORE INSERT ON video_delivery_receipts FOR EACH ROW EXECUTE FUNCTION ${name}()`,
    );
    request = fetch(t.url, {
      headers: { range: "bytes=1-8" },
      signal: AbortSignal.timeout(5000),
    });
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=$1 AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting",
              [lock],
            )
          ).rows[0].waiting,
        { timeout: 600, interval: 5 },
      )
      .toBe(true);
    await change();
    await blocker.query("SELECT pg_advisory_unlock($1::bigint)", [lock]);
    response = await request;
    return response;
  } finally {
    await blocker.query("SELECT pg_advisory_unlock_all()");
    blocker.release();
    if (request && !response)
      await request.then((r) => r.arrayBuffer()).catch(() => {});
    await pool.query(
      `DROP TRIGGER IF EXISTS ${name} ON video_delivery_receipts`,
    );
    await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}
for (const kind of ["download", "master"] as const) {
  const table = kind === "download" ? "static_renditions" : "master_exports";
  it(`${kind} retains healthy whole/range/HEAD delivery and exact receipt bytes`, async () => {
    const t = await target(kind);
    const whole = await fetch(t.url);
    expect(whole.status).toBe(200);
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
    const range = await fetch(t.url, { headers: { range: "bytes=1-8" } });
    expect(range.status).toBe(206);
    expect(
      Buffer.from(await range.arrayBuffer()).equals(bytes.subarray(1, 9)),
    ).toBe(true);
    const head = await fetch(t.url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    await expect
      .poll(async () =>
        (
          await pool.query(
            "SELECT confirmed_bytes FROM video_delivery_receipts WHERE outcome='complete' ORDER BY expected_bytes",
          )
        ).rows.map((r) => r.confirmed_bytes),
      )
      .toEqual(["8", String(bytes.length)]);
    expect(await receiptCount()).toBe(2);
    expect(sources).toHaveLength(2);
  });
  it(`${kind} rejects HEAD revoked during metadata without object reads or receipts`, async () => {
    const t = await target(kind);
    afterHead = () => revoke(t);
    const response = await fetch(t.url, { method: "HEAD" });
    await denied(response);
    expect(sources).toHaveLength(0);
  });
  it(`${kind} destroys an opened source if revoked during object acquisition`, async () => {
    const t = await target(kind);
    afterGet = () => revoke(t);
    await denied(await fetch(t.url, { headers: { range: "bytes=1-8" } }));
    expect(sources).toHaveLength(1);
  });
  it(`${kind} discards its pending receipt when revoked during durable receipt insertion`, async () => {
    const t = await target(kind);
    await denied(await duringReceipt(t, () => revoke(t)));
    expect(sources).toHaveLength(1);
  });
  it(`${kind} rejects HEAD after parent generation changes during metadata`, async () => {
    const t = await target(kind);
    afterHead = async () => {
      await pool.query(
        "UPDATE assets SET generation=generation+1 WHERE id=$1",
        [t.assetId],
      );
    };
    await denied(await fetch(t.url, { method: "HEAD" }));
    expect(sources).toHaveLength(0);
  });
  it(`${kind} rejects a changed resource generation while its source opens`, async () => {
    const t = await target(kind);
    afterGet = async () => {
      await pool.query(
        `UPDATE ${table} SET generation=generation+1 WHERE id=$1`,
        [t.childId],
      );
    };
    await denied(await fetch(t.url));
    expect(sources).toHaveLength(1);
  });
  it(`${kind} rejects a changed published prefix even if generation stays the same`, async () => {
    const t = await target(kind);
    afterGet = async () => {
      await pool.query(
        `UPDATE ${table} SET output_prefix=output_prefix||'/replacement' WHERE id=$1`,
        [t.childId],
      );
    };
    await denied(await fetch(t.url));
  });
  for (const boundary of ["metadata", "object", "receipt"] as const) {
    it(`${kind} rechecks JWT expiry after ${boundary} wait`, async () => {
      const t = await target(kind);
      const expire = async () => {
        const future = Date.now() + 901000;
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(future);
      };
      if (boundary === "metadata") afterHead = expire;
      if (boundary === "object") afterGet = expire;
      const response =
        boundary === "receipt"
          ? await duringReceipt(t, expire)
          : await fetch(t.url);
      await denied(response, 401);
    });
  }
}
it("download rejects a changed published filename without changing its generation", async () => {
  const t = await target("download");
  afterGet = async () => {
    await pool.query(
      "UPDATE static_renditions SET name='replacement.mp4' WHERE id=$1",
      [t.childId],
    );
  };
  await denied(await fetch(t.url));
});
it.each(["metadata", "object", "receipt"] as const)(
  "master rechecks resource expiry after %s wait",
  async (boundary) => {
    const t = await target("master");
    const expire = async () => {
      await pool.query(
        "UPDATE master_exports SET expires_at=now()-interval '1 second' WHERE id=$1",
        [t.childId],
      );
    };
    if (boundary === "metadata") afterHead = expire;
    if (boundary === "object") afterGet = expire;
    await denied(
      boundary === "receipt"
        ? await duringReceipt(t, expire)
        : await fetch(t.url),
    );
  },
);
it("failed rejection cleanup retains pending coverage without confirming bytes or sending media", async () => {
  const t = await target("download");
  // Revoke inside the real INSERT transaction without holding the writer past
  // its production deadline; this case exercises failed discard, not lock waits.
  await pool.query(`CREATE FUNCTION revoke_private_delivery() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN UPDATE static_renditions SET status='deleting',generation=generation+1 WHERE id='${t.childId}'::uuid; RETURN NEW; END$$;
    CREATE TRIGGER revoke_private_delivery AFTER INSERT ON video_delivery_receipts FOR EACH ROW EXECUTE FUNCTION revoke_private_delivery();
    CREATE FUNCTION refuse_private_discard() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'Owned receipt deletion failure'; END$$;
    CREATE TRIGGER refuse_private_discard BEFORE DELETE ON video_delivery_receipts FOR EACH ROW EXECUTE FUNCTION refuse_private_discard()`);
  try {
    const response = await fetch(t.url, { headers: { range: "bytes=1-8" } });
    await denied(response, 404, true);
    expect(
      (
        await pool.query(
          "SELECT outcome,confirmed_bytes,finished_at FROM video_delivery_receipts",
        )
      ).rows,
    ).toEqual([
      { outcome: "pending", confirmed_bytes: null, finished_at: null },
    ]);
  } finally {
    await pool.query(
      "DROP TRIGGER refuse_private_discard ON video_delivery_receipts; DROP FUNCTION refuse_private_discard(); DROP TRIGGER revoke_private_delivery ON video_delivery_receipts; DROP FUNCTION revoke_private_delivery()",
    );
  }
});
