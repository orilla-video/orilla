import { beforeEach, afterEach, afterAll, it, expect, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { config } from "../packages/core/infrastructure/config.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { invalidateViewExportDays } from "../apps/api/src/modules/analytics/export-state.js";
import { parseCsv } from "./helpers/parse-csv.js";
import { renderDataViewExport } from "../apps/worker/src/jobs/data-exports.js";

let tenant: string, key: string;
const date = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
  time = Date.parse(date + "T12:00:00Z");
async function state() {
  return (
    await pool.query(
      "SELECT *,export_date::text AS day FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2",
      [tenant, date],
    )
  ).rows[0];
}
async function files() {
  return (
    await pool.query(
      "SELECT * FROM data_view_export_files WHERE tenant_id=$1 ORDER BY created_at,id",
      [tenant],
    )
  ).rows;
}
async function job() {
  const day = await state();
  return { exportId: day.id, generation: day.requested_generation as string };
}
async function object(file: { object_key: string }) {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: config.bucket, Key: file.object_key }),
  );
  return {
    response,
    bytes: Buffer.from(await response.Body!.transformToByteArray()),
  };
}
async function seed() {
  const sdkId = randomUUID();
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: key,
        view_id: sdkId,
        view_sequence_number: 1,
        viewer_time: time,
        event: "play",
        video_id: "worker-video",
        video_title: "Worker, diario",
      },
      {
        env_key: key,
        view_id: sdkId,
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
    "UPDATE data_views SET finalized_at=now(),correction_deadline_at=now()+interval '1 hour' WHERE tenant_id=$1",
    [tenant],
  );
  return sdkId;
}
async function correction(sdkId: string) {
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: key,
        view_id: sdkId,
        view_sequence_number: 3,
        viewer_time: time + 3000,
        event: "viewend",
        view_watch_time: 3000,
        view_playing_time_ms_cumulative: 2900,
      },
    ],
  });
}
function holdFirstPut() {
  let entered!: () => void,
    release!: () => void,
    held = false;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r)),
    original = s3.send.bind(s3);
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const c = command as {
      constructor: { name: string };
      input: { Key?: string };
    };
    if (
      !held &&
      c.constructor.name === "PutObjectCommand" &&
      c.input.Key?.startsWith("data-view-exports/" + tenant + "/")
    ) {
      held = true;
      entered();
      await gate;
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  return { started, release, spy };
}
async function reach(started: Promise<void>, pending: Promise<void>) {
  await Promise.race([
    started,
    pending.then(() => {
      throw Error("Worker did not reach the real upload boundary");
    }),
  ]);
}
beforeEach(async () => {
  tenant = randomUUID();
  key = "worker-export-" + randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data view export worker fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name,created_at) VALUES($1,$2,$3,'Worker',now()-interval '7 days')",
    [randomUUID(), tenant, key],
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await deletePrefix("data-view-exports/" + tenant + "/");
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM data_view_export_files WHERE tenant_id=$1", [
    tenant,
  ]);
});
afterAll(() => pool.end());

it("publishes actual gzip bytes with their checksum/count and makes a duplicate completed delivery a no-op", async () => {
  await seed();
  const input = await job();
  await renderDataViewExport(input);
  const day = await state(),
    [file] = await files(),
    { response, bytes } = await object(file);
  expect(day).toMatchObject({
    status: "ready",
    published_file_id: file.id,
    completed_generation: "1",
    processing_token: null,
  });
  expect(file).toMatchObject({
    status: "published",
    schema_id: "orilla.data.views.v1",
    row_count: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(response.ContentType).toBe("application/gzip");
  expect(response.ContentEncoding).toBeUndefined();
  expect(Number(file.compressed_bytes)).toBe(bytes.length);
  const [header, values] = parseCsv(gunzipSync(bytes).toString());
  expect(
    Object.fromEntries(header.map((key, i) => [key, values[i]])),
  ).toMatchObject({
    video_id: "worker-video",
    video_title: "Worker, diario",
    view_playing_time: "1900",
  });
  await renderDataViewExport(input);
  expect(await files()).toHaveLength(1);
  expect((await state()).published_file_id).toBe(file.id);
});

it("publishes a header-only day and refuses a current UTC day or obsolete queued generation", async () => {
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  await renderDataViewExport(await job());
  const [file] = await files();
  expect(file.row_count).toBe(0);
  expect(
    parseCsv(gunzipSync((await object(file)).bytes).toString()),
  ).toHaveLength(1);
  await transaction((db) =>
    invalidateViewExportDays(db, [
      { tenantId: tenant, date: new Date().toISOString().slice(0, 10) },
    ]),
  );
  const current = (
    await pool.query(
      "SELECT id,requested_generation FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2",
      [tenant, new Date().toISOString().slice(0, 10)],
    )
  ).rows[0];
  await renderDataViewExport({
    exportId: current.id,
    generation: current.requested_generation,
  });
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  await renderDataViewExport({ exportId: (await state()).id, generation: "1" });
  expect(await files()).toHaveLength(1);
});

it("keeps an old good artifact readable during replacement and publishes the captured revision while a newer correction remains pending", async () => {
  const sdkId = await seed();
  await renderDataViewExport(await job());
  const [old] = await files(),
    oldBytes = (await object(old)).bytes;
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  const held = holdFirstPut(),
    pending = renderDataViewExport(await job());
  try {
    await reach(held.started, pending);
    expect((await state()).published_file_id).toBe(old.id);
    expect((await object(old)).bytes).toEqual(oldBytes);
    await correction(sdkId);
    held.release();
    await pending;
  } finally {
    held.release();
    await pending.catch(() => {});
    held.spy.mockRestore();
  }
  const middle = await state(),
    all = await files(),
    replaced = all.find((file) => file.id === old.id)!;
  expect(middle).toMatchObject({
    status: "pending",
    completed_generation: "2",
    requested_generation: "3",
    processing_token: null,
  });
  expect(middle.published_file_id).not.toBe(old.id);
  expect(replaced.status).toBe("obsolete");
  expect(replaced.retire_at.getTime()).toBeGreaterThan(Date.now() + 14 * 60000);
  expect((await object(old)).bytes).toEqual(oldBytes);
  await renderDataViewExport(await job());
  expect((await state()).status).toBe("ready");
  const current = (await files()).find(
    (file) => file.id === middle.published_file_id,
  )!;
  const finalDay = await state(),
    latest = (await files()).find(
      (file) => file.id === finalDay.published_file_id,
    )!;
  const read = async (file: typeof latest) => {
    const [h, r] = parseCsv(gunzipSync((await object(file)).bytes).toString());
    return Object.fromEntries(h.map((k, i) => [k, r[i]]));
  };
  expect((await read(current)).view_playing_time).toBe("1900");
  expect((await read(latest)).view_playing_time).toBe("2900");
});

it("fences a suspended old upload after another worker takes its expired lease and publishes a replacement", async () => {
  await seed();
  const input = await job(),
    held = holdFirstPut(),
    first = renderDataViewExport(input);
  try {
    await reach(held.started, first);
    const old = (await files())[0];
    await pool.query(
      "UPDATE data_view_exports SET processing_started_at=now()-interval '6 minutes' WHERE id=$1",
      [input.exportId],
    );
    await renderDataViewExport(input);
    const good = (await state()).published_file_id;
    expect(good).not.toBe(old.id);
    held.release();
    await first;
    expect((await state()).published_file_id).toBe(good);
    expect((await files()).find((file) => file.id === old.id)).toMatchObject({
      status: "obsolete",
    });
    expect(
      (await object((await files()).find((file) => file.id === good)!)).bytes
        .length,
    ).toBeGreaterThan(0);
  } finally {
    held.release();
    await first.catch(() => {});
    held.spy.mockRestore();
  }
});

it("tracks an uploaded object after a lost S3 response and retains the previous good revision for a later retry", async () => {
  await seed();
  await renderDataViewExport(await job());
  const [old] = await files();
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date }]),
  );
  const original = s3.send.bind(s3);
  let failed = false;
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    const result = await (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
    if (!failed && command instanceof PutObjectCommand) {
      failed = true;
      throw Error("Synthetic lost upload response");
    }
    return result;
  }) as typeof s3.send);
  try {
    await expect(renderDataViewExport(await job())).rejects.toThrow(
      "Synthetic lost upload response",
    );
  } finally {
    spy.mockRestore();
  }
  const day = await state(),
    attempts = await files(),
    failedFile = attempts.find((file) => file.id !== old.id)!;
  expect(day).toMatchObject({
    status: "errored",
    published_file_id: old.id,
    processing_token: null,
    error_code: "EXPORT_FAILED",
  });
  expect(failedFile.status).toBe("obsolete");
  expect((await object(failedFile)).bytes.length).toBeGreaterThan(0);
  expect((await object(old)).bytes.length).toBeGreaterThan(0);
  await pool.query(
    "UPDATE data_view_exports SET next_attempt_at=now() WHERE id=$1",
    [day.id],
  );
  await renderDataViewExport(await job());
  expect((await state()).status).toBe("ready");
});

it("keeps a deleted tenant upload represented by a durable orphan attempt and never publishes it", async () => {
  await seed();
  const held = holdFirstPut(),
    pending = renderDataViewExport(await job());
  try {
    await reach(held.started, pending);
    await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
    held.release();
    await pending;
    const [file] = await files();
    expect(file).toMatchObject({
      export_id: null,
      status: "obsolete",
      tenant_id: tenant,
    });
    expect(await state()).toBeUndefined();
    expect((await object(file)).bytes.length).toBeGreaterThan(0);
  } finally {
    held.release();
    await pending.catch(() => {});
    held.spy.mockRestore();
  }
});

it("does not advertise a truncated resource-limited artifact and allows a later corrected configuration to retry", async () => {
  await seed();
  const previous = config.dataExportMaxUncompressedBytes;
  config.dataExportMaxUncompressedBytes = 1;
  try {
    await expect(renderDataViewExport(await job())).rejects.toMatchObject({
      code: "EXPORT_TOO_LARGE",
    });
  } finally {
    config.dataExportMaxUncompressedBytes = previous;
  }
  expect(await state()).toMatchObject({
    status: "errored",
    published_file_id: null,
    error_code: "EXPORT_TOO_LARGE",
    processing_token: null,
  });
  expect((await files())[0].status).toBe("obsolete");
  await pool.query(
    "UPDATE data_view_exports SET next_attempt_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  await renderDataViewExport(await job());
  expect((await state()).status).toBe("ready");
});
