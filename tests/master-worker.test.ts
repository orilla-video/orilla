import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import type { JobWithMetadata } from "pg-boss";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  uploadFile,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import { requestMaster } from "../packages/core/assets/master.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { reconcileUploads } from "../apps/api/src/modules/uploads/outbox.js";
import { buildApp } from "../apps/api/src/app.js";
const faults = vi.hoisted(() => ({ cleanupPrefix: "", terminalEvent: false }));
vi.mock("../packages/core/infrastructure/storage.js", async (original) => {
  const actual =
    await original<
      typeof import("../packages/core/infrastructure/storage.js")
    >();
  return {
    ...actual,
    deletePrefix: (prefix: string) => {
      if (prefix === faults.cleanupPrefix)
        throw new Error("Storage unavailable");
      return actual.deletePrefix(prefix);
    },
  };
});
vi.mock("../packages/core/assets/master.js", async (original) => {
  const actual =
    await original<typeof import("../packages/core/assets/master.js")>();
  return {
    ...actual,
    masterEvent: (...args: Parameters<typeof actual.masterEvent>) => {
      if (faults.terminalEvent && args[2] === "video.asset.master.errored")
        throw new Error("Event transaction fault");
      return actual.masterEvent(...args);
    },
  };
});
const tenant = randomUUID(),
  ids: string[] = [],
  app = await buildApp();
let dir: string, source: string, silent: string;
const job = (exportId: string, generation = 1, retryCount = 0) =>
  ({
    data: { exportId, generation },
    retryCount,
    retryLimit: 2,
  }) as JobWithMetadata<{ exportId: string; generation: number }>;
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Master worker",
  ]);
  dir = await mkdtemp(join(tmpdir(), "master-worker-"));
  source = join(dir, "source.mp4");
  silent = join(dir, "silent.mp4");
  for (const [path, audio] of [
    [source, true],
    [silent, false],
  ] as const)
    await runMediaProcess(config.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=60",
      ...(audio
        ? ["-f", "lavfi", "-i", "sine=frequency=600:sample_rate=48000"]
        : []),
      "-t",
      "0.8",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      ...(audio ? ["-c:a", "aac"] : ["-an"]),
      path,
    ]);
});
afterAll(async () => {
  faults.cleanupPrefix = "";
  faults.terminalEvent = false;
  await app.close();
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE id=ANY($1::uuid[])", [ids]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
async function make(input = source) {
  const id = randomUUID();
  ids.push(id);
  await pool.query(
    "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed,variants) VALUES($1,$2,$3,'Master worker','source.mp4','ready',$4,1,true,$5)",
    [
      id,
      tenant,
      randomUUID(),
      `assets/${id}/source`,
      JSON.stringify([
        { width: 320, height: 180, bandwidth: 400000, frameRate: 60 },
      ]),
    ],
  );
  await uploadFile(`assets/${id}/source`, input);
  const exportId = await set(id, "temporary");
  return { id, exportId: exportId! };
}
async function set(id: string, access: "temporary" | "none") {
  return transaction(async (db) => {
    await db.query("SELECT id FROM assets WHERE id=$1 FOR UPDATE", [id]);
    return requestMaster(db, id, access);
  });
}
async function row(id: string) {
  return (await pool.query("SELECT * FROM master_exports WHERE id=$1", [id]))
    .rows[0];
}
async function objects(id: string) {
  return (
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${id}/masters/`,
        }),
      )
    ).Contents ?? []
  );
}
it("expired access is scheduled for physical cleanup without another API request", async () => {
  const { id, exportId } = await make();
  await pool.query(
    "UPDATE master_exports SET status='ready',expires_at=now()-interval '1 second' WHERE id=$1",
    [exportId],
  );
  await reconcileUploads();
  expect((await row(exportId)).status).toBe("deleting");
  expect(
    (
      await pool.query(
        "SELECT id FROM master_outbox WHERE export_id=$1 AND kind='master-cleanup'",
        [exportId],
      )
    ).rowCount,
  ).toBe(1);
});
it("real master export respects stored geometry/cadence, contains primary audio, and emits a fixed24h URL once", async () => {
  const { processMaster } = await import("../apps/worker/src/jobs/master.js");
  for (const [input, types] of [
    [source, ["video", "audio"]],
    [silent, ["video"]],
  ] as const) {
    const { id, exportId } = await make(input);
    await processMaster(job(exportId));
    const result = await row(exportId);
    expect(result.status).toBe("ready");
    const url = new URL(result.url),
      response = await app.inject(url.pathname + url.search);
    expect(response.statusCode).toBe(200);
    const output = join(dir, exportId + ".mp4");
    await writeFile(output, response.rawPayload);
    const probe = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-of",
        "json",
        output,
      ]),
    );
    expect(
      probe.streams.map((s: { codec_type: string }) => s.codec_type),
    ).toEqual(types);
    expect(probe.streams[0]).toMatchObject({
      width: 320,
      height: 180,
      avg_frame_rate: "60/1",
    });
    expect(Number(probe.format.duration)).toBeGreaterThan(0.7);
    const { decodeJwt } = await import("jose");
    const claims = decodeJwt(url.searchParams.get("token")!);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(86400);
    await processMaster(job(exportId));
    expect((await row(exportId)).url).toBe(result.url);
    const events = (
      await pool.query(
        "SELECT payload FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.master.ready' AND payload->'object'->>'id'=$2",
        [tenant, id],
      )
    ).rows;
    expect(events).toHaveLength(1);
    expect(events[0].payload.data.master.url).toBe(result.url);
  }
});
it("disable and re-enable during encoding fences the old publication without deleting the replacement", async () => {
  const { processMaster, processMasterCleanup } = await import(
    "../apps/worker/src/jobs/master.js"
  );
  const { encodeMaster } = await import(
    "../packages/media/processing/master.js"
  );
  const { id, exportId } = await make();
  let began!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      began = r;
    }),
    held = new Promise<void>((r) => {
      release = r;
    });
  const old = processMaster(job(exportId), async (...args) => {
    began();
    await held;
    return encodeMaster(...args);
  });
  await started;
  await set(id, "none");
  const replacement = (await set(id, "temporary"))!;
  expect(replacement).not.toBe(exportId);
  release();
  await old;
  expect((await row(exportId)).status).toBe("deleting");
  await processMaster(job(replacement));
  await processMasterCleanup(job(exportId, 2));
  expect((await row(replacement)).status).toBe("ready");
  expect((await objects(id)).every((o) => o.Key!.includes(replacement))).toBe(
    true,
  );
});
it("expiry deletes actual export bytes and a new grant never revives the old URL", async () => {
  const { processMaster, processMasterCleanup } = await import(
    "../apps/worker/src/jobs/master.js"
  );
  const { id, exportId } = await make();
  await processMaster(job(exportId));
  const old = new URL((await row(exportId)).url);
  await pool.query(
    "UPDATE master_exports SET expires_at=now()-interval '1 second' WHERE id=$1",
    [exportId],
  );
  expect((await app.inject(old.pathname + old.search)).statusCode).toBe(404);
  await reconcileUploads();
  await processMasterCleanup(job(exportId, 2));
  expect(await objects(id)).toHaveLength(0);
  const replacement = (await set(id, "temporary"))!;
  await processMaster(job(replacement));
  expect((await app.inject(old.pathname + old.search)).statusCode).toBe(404);
});
it("terminal error event rollback is requeued, and failed cleanup retains its durable attempt", async () => {
  const { processMaster } = await import("../apps/worker/src/jobs/master.js");
  const { id, exportId } = await make();
  faults.terminalEvent = true;
  await expect(
    processMaster(job(exportId, 1, 2), async () => {
      throw new Error("Encoder failed");
    }),
  ).rejects.toThrow("Event transaction fault");
  faults.terminalEvent = false;
  expect((await row(exportId)).status).toBe("preparing");
  await pool.query(
    "UPDATE master_outbox SET sent_at=now()-interval '6 minutes' WHERE export_id=$1",
    [exportId],
  );
  await reconcileUploads();
  expect(
    (
      await pool.query("SELECT sent_at FROM master_outbox WHERE export_id=$1", [
        exportId,
      ])
    ).rows[0].sent_at,
  ).toBeNull();
  const abandoned = `assets/${id}/masters/${exportId}/1/abandoned`,
    token = randomUUID();
  await uploadFile(abandoned + "/master.mp4", source);
  await pool.query(
    "INSERT INTO master_attempts(token,export_id,output_prefix,next_cleanup_at) VALUES($1,$2,$3,now()-interval '1 second')",
    [token, exportId, abandoned],
  );
  faults.cleanupPrefix = abandoned + "/";
  await reconcileUploads();
  expect(
    (
      await pool.query("SELECT token FROM master_attempts WHERE token=$1", [
        token,
      ])
    ).rowCount,
  ).toBe(1);
  faults.cleanupPrefix = "";
  await pool.query(
    "UPDATE master_attempts SET next_cleanup_at=now()-interval '1 second' WHERE token=$1",
    [token],
  );
  await reconcileUploads();
  expect((await objects(id)).some((o) => o.Key!.includes("abandoned"))).toBe(
    false,
  );
  await processMaster(job(exportId));
  expect((await row(exportId)).status).toBe("ready");
});
it("source failure changes a waiting master to errored and emits the lifecycle event", async () => {
  const { id, exportId } = await make();
  await pool.query("UPDATE assets SET status='errored' WHERE id=$1", [id]);
  await reconcileUploads();
  expect((await row(exportId)).status).toBe("errored");
  expect(
    (
      await pool.query(
        "SELECT id FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.master.errored' AND payload->'object'->>'id'=$2",
        [tenant, id],
      )
    ).rowCount,
  ).toBe(1);
});
it("terminal source errors do not starve expiry housekeeping for later assets", async () => {
  const { id, exportId } = await make();
  await pool.query(
    "UPDATE master_exports SET status='ready',expires_at=now()-interval '1 second' WHERE id=$1",
    [exportId],
  );
  await transaction(async (db) => {
    for (let i = 0; i < 55; i++) {
      const old =
        "00000000-0000-0000-" +
        i.toString(16).padStart(4, "0") +
        "-" +
        randomUUID().replaceAll("-", "").slice(0, 12);
      ids.push(old);
      await db.query(
        "INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,mux_managed) VALUES($1,$2,$3,'Old failed master','none','errored',$4,1,true)",
        [old, tenant, randomUUID(), `assets/${old}/source`],
      );
      await db.query(
        "INSERT INTO master_exports(id,asset_id,asset_generation,status) VALUES($1,$2,1,'errored')",
        [randomUUID(), old],
      );
    }
  });
  const recover = await make();
  await pool.query(
    "UPDATE master_outbox SET sent_at=now()-interval '6 minutes' WHERE export_id=$1",
    [recover.exportId],
  );
  await reconcileUploads();
  expect((await row(exportId)).status).toBe("deleting");
  expect(
    (
      await pool.query("SELECT sent_at FROM master_outbox WHERE export_id=$1", [
        recover.exportId,
      ])
    ).rows[0].sent_at,
  ).toBeNull();
});
it("parent deletion waits for an active master lease and prevents late publication", async () => {
  const { processMaster } = await import("../apps/worker/src/jobs/master.js");
  const { processCleanup } = await import("../apps/worker/src/index.js");
  const { encodeMaster } = await import(
    "../packages/media/processing/master.js"
  );
  const { id, exportId } = await make();
  let began!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      began = r;
    }),
    held = new Promise<void>((r) => {
      release = r;
    });
  const pending = processMaster(job(exportId), async (...args) => {
    began();
    await held;
    return encodeMaster(...args);
  });
  await started;
  await pool.query(
    "UPDATE assets SET status='deleting',generation=2 WHERE id=$1",
    [id],
  );
  const cleanup = {
    data: { assetId: id, generation: 2 },
    retryCount: 0,
    retryLimit: 60,
  } as JobWithMetadata<{ assetId: string; generation: number }>;
  try {
    await expect(processCleanup(cleanup)).rejects.toThrow(
      "Master cancellation",
    );
  } finally {
    release();
    await pending;
  }
  await processCleanup(cleanup);
  expect((await row(exportId)).status).toBe("deleted");
  expect(await objects(id)).toHaveLength(0);
  expect(
    (
      await pool.query(
        "SELECT id FROM webhook_events WHERE tenant_id=$1 AND type='video.asset.master.ready' AND payload->'object'->>'id'=$2",
        [tenant, id],
      )
    ).rowCount,
  ).toBe(0);
});
