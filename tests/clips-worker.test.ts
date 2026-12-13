import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobWithMetadata } from "pg-boss";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { pool } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import {
  s3,
  uploadFile,
  downloadObject,
  deletePrefix,
} from "../packages/core/infrastructure/storage.js";
import { runMediaProcess } from "../packages/media/processing/encode.js";
import { createClippedAsset } from "../apps/api/src/modules/assets/clip-service.js";
import { processEncoding, processCleanup } from "../apps/worker/src/index.js";
import { processMaster } from "../apps/worker/src/jobs/master.js";
import { processRendition } from "../apps/worker/src/jobs/renditions.js";
const faults = vi.hoisted(() => ({
  encode: false,
  trimHook: undefined as undefined | (() => Promise<void>),
}));
vi.mock("../packages/media/processing/encode.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/encode.js")>();
  return {
    ...actual,
    encodeVideo: (...args: Parameters<typeof actual.encodeVideo>) => {
      if (faults.encode) throw new Error("Transient encoder unavailable");
      return actual.encodeVideo(...args);
    },
  };
});
vi.mock("../packages/media/processing/clips.js", async (original) => {
  const actual =
    await original<typeof import("../packages/media/processing/clips.js")>();
  return {
    ...actual,
    trimVideo: async (...args: Parameters<typeof actual.trimVideo>) => {
      await faults.trimHook?.();
      return actual.trimVideo(...args);
    },
  };
});
const tenant = randomUUID();
let dir: string;
const job = (id: string, retryCount = 0, generation = 1) =>
  ({
    data: { assetId: id, generation },
    retryCount,
    retryLimit: 2,
  }) as JobWithMetadata<{ assetId: string; generation: number }>;
const row = async (id: string) =>
  (await pool.query("SELECT * FROM assets WHERE id=$1", [id])).rows[0];
async function parent() {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO assets(id,tenant_id,playback_id,title,filename,status,source_key,source_size,duration,mux_managed) VALUES($1,$2,$3,'Source','source.mp4','ready',$4,100,3,true)`,
    [id, tenant, randomUUID(), `assets/${id}/source`],
  );
  await uploadFile(`assets/${id}/source`, join(dir, "source.mp4"));
  return id;
}
async function clip(id: string) {
  return createClippedAsset(
    tenant,
    `mux://assets/${id}`,
    { start_time: 1.2, end_time: 1.9 },
    {
      playback_policies: ["public"],
      static_renditions: [{ resolution: "highest" }],
      master_access: "temporary",
    },
  );
}
async function markDeleted(id: string) {
  await pool.query(
    "UPDATE assets SET status='deleting',generation=generation+1 WHERE id=$1",
    [id],
  );
}
beforeAll(async () => {
  await pool.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
    tenant,
    "Clip worker tests",
  ]);
  dir = await mkdtemp(join(tmpdir(), "clips-worker-"));
  await runMediaProcess(config.ffmpeg, [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    "-c:a",
    "aac",
    join(dir, "source.mp4"),
  ]);
});
afterAll(async () => {
  faults.encode = false;
  faults.trimHook = undefined;
  const ids = (
    await pool.query("SELECT id FROM assets WHERE tenant_id=$1", [tenant])
  ).rows.map((r) => r.id);
  for (const id of ids) await deletePrefix(`assets/${id}/`);
  for (const table of ["job_outbox", "asset_events"])
    await pool.query(`DELETE FROM ${table} WHERE asset_id=ANY($1::uuid[])`, [
      ids,
    ]);
  await pool.query("DELETE FROM assets WHERE tenant_id=$1", [tenant]);
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await rm(dir, { recursive: true, force: true });
  await pool.end();
});
it("defers source cleanup until a child has its own source, then keeps HLS and MP4/master independent", async () => {
  const source = await parent(),
    child = await clip(source);
  await markDeleted(source);
  await expect(processCleanup(job(source, 0, 2))).rejects.toThrow(
    "Clip source",
  );
  await processEncoding(job(child.id));
  const ready = await row(child.id);
  expect(ready.status).toBe("ready");
  expect(Number(ready.duration)).toBeCloseTo(0.7, 1);
  expect(ready.source_key).toContain(`assets/${child.id}/sources/`);
  expect(ready.source_ingested_at).not.toBeNull();
  await processCleanup(job(source, 0, 2));
  expect((await row(source)).status).toBe("deleted");
  expect(
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${source}/`,
        }),
      )
    ).KeyCount,
  ).toBe(0);
  const master = (
    await pool.query("SELECT id FROM master_exports WHERE asset_id=$1", [
      child.id,
    ])
  ).rows[0].id;
  await processMaster({
    data: { exportId: master, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as Parameters<typeof processMaster>[0]);
  const rendition = (
    await pool.query("SELECT id FROM static_renditions WHERE asset_id=$1", [
      child.id,
    ])
  ).rows[0].id;
  await processRendition({
    data: { renditionId: rendition, generation: 1 },
    retryCount: 0,
    retryLimit: 2,
  } as Parameters<typeof processRendition>[0]);
  for (const [table, id, name] of [
    ["master_exports", master, "master.mp4"],
    ["static_renditions", rendition, "highest.mp4"],
  ]) {
    const derived = (
      await pool.query(`SELECT * FROM ${table} WHERE id=$1`, [id])
    ).rows[0];
    expect(derived.status).toBe("ready");
    const out = join(dir, id + ".mp4");
    await downloadObject(derived.output_prefix + "/" + name, out);
    const info = JSON.parse(
      await runMediaProcess(config.ffprobe, [
        "-v",
        "error",
        "-show_format",
        "-show_streams",
        "-of",
        "json",
        out,
      ]),
    );
    expect(Number(info.format.duration)).toBeCloseTo(0.7, 1);
    expect(
      info.streams.map((s: { codec_type: string }) => s.codec_type),
    ).toEqual(["video", "audio"]);
  }
  await processEncoding(job(child.id));
  expect((await row(child.id)).source_key).toBe(ready.source_key);
  expect(
    (
      await pool.query(
        "SELECT id FROM asset_events WHERE asset_id=$1 AND type='ready'",
        [child.id],
      )
    ).rowCount,
  ).toBe(1);
});
it("retries from the retained trimmed source even after original storage is deleted", async () => {
  const source = await parent(),
    child = await clip(source);
  faults.encode = true;
  try {
    await expect(processEncoding(job(child.id))).rejects.toThrow(
      "Transient encoder unavailable",
    );
  } finally {
    faults.encode = false;
  }
  const saved = await row(child.id);
  expect(saved.source_ingested_at).not.toBeNull();
  await markDeleted(source);
  await processCleanup(job(source, 0, 2));
  await processEncoding(job(child.id, 1));
  expect((await row(child.id)).status).toBe("ready");
  expect((await row(child.id)).source_key).toBe(saved.source_key);
  expect(Number((await row(child.id)).duration)).toBeCloseTo(0.7, 1);
});
it("cancels a child during materialization without publishing bytes or blocking source deletion forever", async () => {
  const source = await parent(),
    child = await clip(source);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    observed = new Promise<void>((r) => {
      entered = r;
    });
  faults.trimHook = async () => {
    entered();
    await gate;
  };
  const processing = processEncoding(job(child.id));
  void processing.catch(() => {});
  try {
    await Promise.race([
      observed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Trim not reached")), 4000),
      ),
    ]);
    await markDeleted(child.id);
    await expect(processCleanup(job(child.id, 0, 2))).rejects.toThrow(
      "Encoding cancellation",
    );
  } finally {
    release();
    faults.trimHook = undefined;
    await processing;
  }
  await processCleanup(job(child.id, 0, 2));
  expect((await row(child.id)).status).toBe("deleted");
  expect(
    (
      await pool.query(
        "SELECT id FROM asset_events WHERE asset_id=$1 AND type='ready'",
        [child.id],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: `assets/${child.id}/`,
        }),
      )
    ).KeyCount,
  ).toBe(0);
  await markDeleted(source);
  await processCleanup(job(source, 0, 2));
  expect((await row(source)).status).toBe("deleted");
});
it("recovers a final pre-materialization transaction rollback so source deletion cannot remain pinned", async () => {
  const { reconcileUploads } = await import(
    "../apps/api/src/modules/uploads/outbox.js"
  );
  const { InvalidMediaError } = await import(
    "../packages/media/processing/encode.js"
  );
  const source = await parent(),
    child = await clip(source),
    name = "clip_event_fault_" + tenant.replaceAll("-", "");
  await pool.query(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Clip event transaction fault'; END $$`,
  );
  await pool.query(
    `CREATE TRIGGER ${name} BEFORE INSERT ON asset_events FOR EACH ROW WHEN(NEW.asset_id='${child.id}'::uuid AND NEW.type='errored') EXECUTE FUNCTION ${name}()`,
  );
  faults.trimHook = async () => {
    throw new InvalidMediaError("Fault before saving trimmed source");
  };
  try {
    await expect(processEncoding(job(child.id, 2))).rejects.toThrow(
      "Clip event transaction fault",
    );
  } finally {
    faults.trimHook = undefined;
    await pool.query(`DROP TRIGGER ${name} ON asset_events`);
    await pool.query(`DROP FUNCTION ${name}()`);
  }
  const failed = await row(child.id);
  expect(failed.status).toBe("processing");
  expect(failed.processing_token).toBeNull();
  expect(failed.source_ingested_at).toBeNull();
  await markDeleted(source);
  await expect(processCleanup(job(source, 0, 2))).rejects.toThrow(
    "Clip source",
  );
  await pool.query(
    "UPDATE job_outbox SET sent_at=now()-interval '6 minutes' WHERE kind='encode' AND asset_id=$1",
    [child.id],
  );
  await reconcileUploads();
  expect(
    (
      await pool.query(
        "SELECT sent_at FROM job_outbox WHERE kind='encode' AND asset_id=$1",
        [child.id],
      )
    ).rows[0].sent_at,
  ).toBeNull();
  await processEncoding(job(child.id));
  expect((await row(child.id)).status).toBe("ready");
  await processCleanup(job(source, 0, 2));
  expect((await row(source)).status).toBe("deleted");
});
