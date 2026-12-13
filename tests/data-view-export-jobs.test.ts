import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  it,
  expect,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import {
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { pool, transaction } from "../packages/core/infrastructure/db.js";
import { boss, startQueue } from "../packages/core/infrastructure/queue.js";
import { config } from "../packages/core/infrastructure/config.js";
import { ingestData } from "../apps/api/src/modules/analytics/ingest.js";
import { s3, deletePrefix } from "../packages/core/infrastructure/storage.js";
import {
  DATA_VIEW_EXPORT_QUEUE,
  type DataViewExportJob,
} from "../packages/core/data-view-exports.js";
import { invalidateViewExportDays } from "../apps/api/src/modules/analytics/export-state.js";
import { renderDataViewExport } from "../apps/worker/src/jobs/data-exports.js";
import {
  seedDataViewExports,
  dispatchDataViewExports,
  recoverDataViewExports,
  cleanupDataViewExportFile,
  reconcileDataViewExports,
} from "../apps/api/src/modules/analytics/export-jobs.js";

let tenant: string, key: string;
const jobIds = new Set<string>();
const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const state = async () =>
  (
    await pool.query(
      "SELECT * FROM data_view_exports WHERE tenant_id=$1 AND export_date=$2",
      [tenant, day],
    )
  ).rows[0];
async function pending() {
  await transaction((db) =>
    invalidateViewExportDays(db, [{ tenantId: tenant, date: day }]),
  );
  const row = await state();
  return { exportId: row.id, generation: row.requested_generation as string };
}
async function published() {
  await renderDataViewExport(await pending());
  return (
    await pool.query(
      "SELECT * FROM data_view_export_files WHERE tenant_id=$1",
      [tenant],
    )
  ).rows[0];
}
const read = async (key: string) => {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: config.bucket, Key: key }),
  );
  return Buffer.from(await response.Body!.transformToByteArray());
};
beforeAll(() => startQueue());
beforeEach(async () => {
  tenant = randomUUID();
  key = randomUUID();
  await pool.query(
    "INSERT INTO tenants(id,name) VALUES($1,'Data view export jobs fixture')",
    [tenant],
  );
  await pool.query(
    "INSERT INTO data_collection_keys(id,tenant_id,collection_key,name,created_at) VALUES($1,$2,$3,'Jobs',now()-interval '8 days')",
    [randomUUID(), tenant, key],
  );
  const original = boss.send.bind(boss);
  vi.spyOn(boss, "send").mockImplementation((async (...args: unknown[]) => {
    const id = await (
      original as (...args: unknown[]) => Promise<string | null>
    )(...args);
    if (args[0] === DATA_VIEW_EXPORT_QUEUE && id) jobIds.add(id);
    return id;
  }) as typeof boss.send);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of jobIds) await boss.deleteJob(DATA_VIEW_EXPORT_QUEUE, id);
  jobIds.clear();
  await deletePrefix("data-view-exports/" + tenant + "/");
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  await pool.query("DELETE FROM data_view_export_files WHERE tenant_id=$1", [
    tenant,
  ]);
});
afterAll(async () => {
  await boss.stop();
  await pool.end();
});

it("seeds the seven complete UTC activation days in bounded idempotent batches without inventing a current-day file", async () => {
  expect(await seedDataViewExports({ tenantId: tenant, limit: 2 })).toBe(2);
  expect(await seedDataViewExports({ tenantId: tenant, limit: 25 })).toBe(5);
  expect(await seedDataViewExports({ tenantId: tenant, limit: 25 })).toBe(0);
  const rows = (
    await pool.query(
      "SELECT export_date::text AS date FROM data_view_exports WHERE tenant_id=$1 ORDER BY export_date",
      [tenant],
    )
  ).rows;
  expect(rows).toHaveLength(7);
  expect(rows.at(-1)!.date).toBe(day);
  expect(
    rows.every((row) => row.date < new Date().toISOString().slice(0, 10)),
  ).toBe(true);
});

it("does not manufacture empty exports before collection activation or for inactive environments with no recent views", async () => {
  await pool.query(
    "UPDATE data_collection_keys SET created_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  expect(await seedDataViewExports({ tenantId: tenant })).toBe(0);
  await pool.query(
    "UPDATE data_collection_keys SET created_at=now()-interval '8 days',revoked_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  expect(await seedDataViewExports({ tenantId: tenant })).toBe(0);
});

it("persists the actual pg-boss job and dispatch marker once, and its queued payload generates a real artifact", async () => {
  const input = await pending();
  expect(await dispatchDataViewExports({ tenantId: tenant })).toBe(1);
  expect(await dispatchDataViewExports({ tenantId: tenant })).toBe(0);
  expect((await state()).queued_generation).toBe("1");
  const id = [...jobIds][0],
    queued = await boss.getJobById<DataViewExportJob>(
      DATA_VIEW_EXPORT_QUEUE,
      id,
    );
  expect(queued?.data).toEqual(input);
  await renderDataViewExport(queued!.data);
  expect((await state()).status).toBe("ready");
});

it("continues catchup for retained recent views after the last collection key is revoked", async () => {
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: key,
        view_id: randomUUID(),
        view_sequence_number: 1,
        viewer_time: Date.parse(day + "T12:00:00Z"),
        event: "play",
      },
    ],
  });
  await pool.query(
    "UPDATE data_collection_keys SET revoked_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  expect(await seedDataViewExports({ tenantId: tenant })).toBe(6);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_view_exports WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].n,
  ).toBe(7);
});

it("backfills a pre-increment finalized real view before key activation without manufacturing earlier empty days", async () => {
  await pool.query(
    "UPDATE data_collection_keys SET created_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  const id = randomUUID(),
    time = Date.parse(day + "T12:00:00Z");
  await ingestData({
    metadata: { transmission_timestamp: Date.now() },
    events: [
      {
        env_key: key,
        view_id: id,
        view_sequence_number: 1,
        viewer_time: time,
        event: "play",
      },
      {
        env_key: key,
        view_id: id,
        view_sequence_number: 2,
        viewer_time: time + 1000,
        event: "viewend",
        view_watch_time: 1000,
        view_playing_time_ms_cumulative: 900,
      },
    ],
  });
  await pool.query(
    "UPDATE data_views SET finalized_at=now() WHERE tenant_id=$1",
    [tenant],
  );
  // Simulate the additive export migration over existing current-version finalized projections.
  await pool.query("DELETE FROM data_view_exports WHERE tenant_id=$1", [
    tenant,
  ]);
  expect(await seedDataViewExports({ tenantId: tenant })).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT export_date::text AS day FROM data_view_exports WHERE tenant_id=$1",
        [tenant],
      )
    ).rows,
  ).toEqual([{ day }]);
  const row = await state();
  await renderDataViewExport({
    exportId: row.id,
    generation: row.requested_generation,
  });
  expect(
    (
      await pool.query(
        "SELECT row_count FROM data_view_export_files WHERE tenant_id=$1",
        [tenant],
      )
    ).rows[0].row_count,
  ).toBe(1);
});

it.each([
  ["America/Santo_Domingo", 1, 7],
  ["Asia/Tokyo", -1, 0],
] as const)(
  "uses the UTC history cutoff for revoked keys when the database session is %s",
  async (zone, offsetHours, expected) => {
    const cutoff = Date.parse(
      new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10) +
        "T00:00:00Z",
    );
    await ingestData({
      metadata: { transmission_timestamp: Date.now() },
      events: [
        {
          env_key: key,
          view_id: randomUUID(),
          view_sequence_number: 1,
          viewer_time: cutoff + offsetHours * 3600000,
          event: "play",
        },
      ],
    });
    await pool.query(
      "UPDATE data_collection_keys SET revoked_at=now() WHERE tenant_id=$1",
      [tenant],
    );
    await pool.query("DELETE FROM data_view_exports WHERE tenant_id=$1", [
      tenant,
    ]);
    const client = await pool.connect();
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('TimeZone',$1,true)", [zone]);
      // Route the real pool query to this one real session; no SQL results are fabricated.
      spy = vi
        .spyOn(pool, "query")
        .mockImplementation(client.query.bind(client) as typeof pool.query);
      expect(await seedDataViewExports({ tenantId: tenant })).toBe(expected);
    } finally {
      spy?.mockRestore();
      await client.query("ROLLBACK");
      client.release();
    }
  },
);

it("protects an active writing lease from cleanup and retires the same real object after its lease expires", async () => {
  const input = await pending(),
    token = randomUUID(),
    objectKey = "data-view-exports/" + tenant + "/" + token + "/views.csv.gz";
  await pool.query(
    "UPDATE data_view_exports SET status='preparing',processing_token=$2,processing_generation=1,processing_started_at=now() WHERE id=$1",
    [input.exportId, token],
  );
  await pool.query(
    "INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key,next_cleanup_at) VALUES($1,$2,$3,$4,1,'orilla.data.views.v1','writing',$5,now())",
    [token, tenant, input.exportId, day, objectKey],
  );
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: objectKey,
      Body: "owned-writing-bytes",
    }),
  );
  expect(await cleanupDataViewExportFile(token)).toBe(false);
  expect((await read(objectKey)).toString()).toBe("owned-writing-bytes");
  expect(
    (
      await pool.query(
        "SELECT status FROM data_view_export_files WHERE id=$1",
        [token],
      )
    ).rows[0].status,
  ).toBe("writing");
  await pool.query(
    "UPDATE data_view_exports SET processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [input.exportId],
  );
  await pool.query(
    "UPDATE data_view_export_files SET next_cleanup_at=now() WHERE id=$1",
    [token],
  );
  expect(await cleanupDataViewExportFile(token)).toBe(true);
  await expect(read(objectKey)).rejects.toMatchObject({ name: "NoSuchKey" });
});

it("recovers an abandoned processing lease and retains its old attempt for cleanup rather than losing the output key", async () => {
  const input = await pending(),
    token = randomUUID();
  await pool.query(
    "UPDATE data_view_exports SET status='preparing',processing_token=$2,processing_generation=1,processing_started_at=now()-interval '6 minutes' WHERE id=$1",
    [input.exportId, token],
  );
  await pool.query(
    "INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key) VALUES($1,$2,$3,$4,1,'orilla.data.views.v1','writing',$5)",
    [
      token,
      tenant,
      input.exportId,
      day,
      "data-view-exports/" + tenant + "/" + token + "/views.csv.gz",
    ],
  );
  expect(await recoverDataViewExports({ tenantId: tenant })).toBe(1);
  expect(await state()).toMatchObject({
    status: "pending",
    processing_token: null,
    queued_generation: null,
  });
  expect(
    (
      await pool.query(
        "SELECT status FROM data_view_export_files WHERE id=$1",
        [token],
      )
    ).rows[0].status,
  ).toBe("obsolete");
  expect(await dispatchDataViewExports({ tenantId: tenant })).toBe(1);
});

it("redispatches a lost old queue delivery while leaving a freshly dispatched one alone", async () => {
  const input = await pending();
  await dispatchDataViewExports({ tenantId: tenant });
  expect(await recoverDataViewExports({ tenantId: tenant })).toBe(0);
  await pool.query(
    "UPDATE data_view_exports SET dispatched_at=now()-interval '6 minutes' WHERE id=$1",
    [input.exportId],
  );
  expect(await recoverDataViewExports({ tenantId: tenant })).toBe(1);
  expect(await dispatchDataViewExports({ tenantId: tenant })).toBe(1);
  expect(jobIds.size).toBe(2);
});

it("keeps a replaced revision until existing fifteen-minute grants expire, then removes its actual object", async () => {
  const old = await published();
  await pending();
  const next = await state();
  await renderDataViewExport({
    exportId: next.id,
    generation: next.requested_generation,
  });
  expect(await cleanupDataViewExportFile(old.id)).toBe(false);
  expect((await read(old.object_key)).length).toBeGreaterThan(0);
  await pool.query(
    "UPDATE data_view_export_files SET retire_at=now()-interval '1 second',next_cleanup_at=now() WHERE id=$1",
    [old.id],
  );
  expect(await cleanupDataViewExportFile(old.id)).toBe(true);
  await expect(read(old.object_key)).rejects.toMatchObject({
    name: "NoSuchKey",
  });
  expect(
    (
      await pool.query(
        "SELECT status FROM data_view_export_files WHERE id=$1",
        [old.id],
      )
    ).rows[0].status,
  ).toBe("obsolete");
});

it("retries a real object deletion after storage failure and keeps a tombstone that catches a later stale upload", async () => {
  const file = await published(),
    bytes = await read(file.object_key);
  // Model a lost completion receipt after the real upload. Only an
  // unconfirmed writer can still have a remote PUT in flight.
  expect(file.writer_finished_at).toBeInstanceOf(Date);
  expect(file.cleaned_at).toBeNull();
  await pool.query(
    "UPDATE data_view_export_files SET writer_finished_at=NULL WHERE id=$1",
    [file.id],
  );
  await pool.query("DELETE FROM tenants WHERE id=$1", [tenant]);
  const original = s3.send.bind(s3);
  let rejected = false;
  const spy = vi.spyOn(s3, "send").mockImplementation((async (
    command: unknown,
    ...args: unknown[]
  ) => {
    if (!rejected && command instanceof DeleteObjectCommand) {
      rejected = true;
      throw Error("Synthetic delete failure");
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(
      command,
      ...args,
    );
  }) as typeof s3.send);
  try {
    expect(await cleanupDataViewExportFile(file.id)).toBe(false);
  } finally {
    spy.mockRestore();
  }
  expect(await read(file.object_key)).toEqual(bytes);
  await pool.query(
    "UPDATE data_view_export_files SET next_cleanup_at=now() WHERE id=$1",
    [file.id],
  );
  expect(await cleanupDataViewExportFile(file.id)).toBe(true);
  await expect(read(file.object_key)).rejects.toMatchObject({
    name: "NoSuchKey",
  });
  await s3.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: file.object_key,
      Body: bytes,
    }),
  );
  expect(await read(file.object_key)).toEqual(bytes);
  const due = await pool.query(
    `UPDATE data_view_export_files SET next_cleanup_at=now()
      WHERE id=$1 AND writer_finished_at IS NULL AND cleaned_at IS NULL`,
    [file.id],
  );
  expect(due.rowCount).toBe(1);
  expect(await cleanupDataViewExportFile(file.id)).toBe(true);
  await expect(read(file.object_key)).rejects.toMatchObject({
    name: "NoSuchKey",
  });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM data_view_export_files WHERE id=$1",
        [file.id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("retains a late-generated artifact for seven days from generation instead of prematurely pruning it by calendar date", async () => {
  const file = await published(),
    older = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
  await pool.query("UPDATE data_view_exports SET export_date=$2 WHERE id=$1", [
    file.export_id,
    older,
  ]);
  await pool.query(
    "UPDATE data_view_export_files SET export_date=$2 WHERE id=$1",
    [file.id, older],
  );
  await reconcileDataViewExports({ tenantId: tenant });
  expect(
    (
      await pool.query(
        "SELECT published_file_id FROM data_view_exports WHERE id=$1",
        [file.export_id],
      )
    ).rows[0]?.published_file_id,
  ).toBe(file.id);
  expect((await read(file.object_key)).length).toBeGreaterThan(0);
  await pool.query(
    "UPDATE data_view_export_files SET expires_at=now()-interval '1 second',next_cleanup_at=now() WHERE id=$1",
    [file.id],
  );
  await reconcileDataViewExports({ tenantId: tenant });
  expect(
    (
      await pool.query("SELECT id FROM data_view_exports WHERE id=$1", [
        file.export_id,
      ])
    ).rows,
  ).toEqual([]);
  await expect(read(file.object_key)).rejects.toMatchObject({
    name: "NoSuchKey",
  });
});
