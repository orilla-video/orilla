import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  pool,
  transaction,
} from "../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../packages/core/infrastructure/config.js";
import { s3 } from "../../../../packages/core/infrastructure/storage.js";
import {
  DATA_VIEW_EXPORT_LEASE_SECONDS,
  DATA_VIEW_EXPORT_GRANT_SECONDS,
  type DataViewExportJob,
} from "../../../../packages/core/data-view-exports.js";
import { DATA_VIEW_CSV_SCHEMA } from "../../../../packages/data/src/view-export-csv.js";
import {
  writeDataViewExportSnapshot,
  type DataViewExportSnapshot,
} from "./data-export-snapshot.js";
import type { PoolClient } from "pg";

export const dataViewExportControllers = new Set<AbortController>();
async function retireAttempt(db: PoolClient, id: string) {
  await db.query(
    "UPDATE data_view_export_files SET status='obsolete',retire_at=now(),next_cleanup_at=now() WHERE id=$1 AND status='writing'",
    [id],
  );
}
async function claim(job: DataViewExportJob) {
  return transaction(async (db) => {
    const row = (
      await db.query(
        `SELECT e.*,e.export_date::text AS day,
      e.processing_token IS NOT NULL AND e.processing_started_at>now()-$3::int*interval '1 second' AS lease_active
      FROM data_view_exports e WHERE e.id=$1 AND e.requested_generation=$2::bigint AND e.completed_generation<$2::bigint
      AND e.next_attempt_at<=now() AND e.export_date<(now() AT TIME ZONE 'UTC')::date
      AND e.export_date>=(now() AT TIME ZONE 'UTC')::date-7 FOR UPDATE`,
        [job.exportId, job.generation, DATA_VIEW_EXPORT_LEASE_SECONDS],
      )
    ).rows[0];
    if (!row || row.lease_active) return null;
    if (row.processing_token) await retireAttempt(db, row.processing_token);
    const token = randomUUID(),
      objectKey = `data-view-exports/${row.tenant_id}/${row.day}/${token}/views.csv.gz`;
    await db.query(
      `UPDATE data_view_exports SET status='preparing',processing_token=$2,processing_generation=$3::bigint,
      processing_started_at=now(),error_code=NULL,updated_at=now() WHERE id=$1`,
      [row.id, token, job.generation],
    );
    await db.query(
      `INSERT INTO data_view_export_files(id,tenant_id,export_id,export_date,generation,schema_id,status,object_key,next_cleanup_at)
      VALUES($1,$2,$3,$4,$5,$6,'writing',$7,now()+$8::int*interval '1 second')`,
      [
        token,
        row.tenant_id,
        row.id,
        row.day,
        job.generation,
        DATA_VIEW_CSV_SCHEMA.id,
        objectKey,
        DATA_VIEW_EXPORT_LEASE_SECONDS,
      ],
    );
    return {
      id: row.id,
      tenantId: row.tenant_id as string,
      date: row.day as string,
      token,
      objectKey,
      generation: job.generation,
    };
  });
}
type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;
async function publish(owned: Claim, snapshot: DataViewExportSnapshot) {
  await transaction(async (db) => {
    const current = (
      await db.query(
        `SELECT *,processing_started_at>now()-$2::int*interval '1 second' AS lease_active
      FROM data_view_exports WHERE id=$1 FOR UPDATE`,
        [owned.id, DATA_VIEW_EXPORT_LEASE_SECONDS],
      )
    ).rows[0];
    if (
      !current ||
      current.processing_token !== owned.token ||
      !current.lease_active
    ) {
      await retireAttempt(db, owned.token);
      return;
    }
    await db.query(
      `UPDATE data_view_export_files SET status='published',row_count=$2,uncompressed_bytes=$3,
      compressed_bytes=$4,sha256=$5,snapshot_at=$6,generated_at=now(),expires_at=now()+interval '7 days',
      next_cleanup_at=now()+interval '7 days',purge_after=now()+interval '8 days' WHERE id=$1 AND status='writing'`,
      [
        owned.token,
        snapshot.rowCount,
        snapshot.uncompressedBytes,
        snapshot.compressedBytes,
        snapshot.sha256,
        snapshot.snapshotAt,
      ],
    );
    if (current.published_file_id)
      await db.query(
        `UPDATE data_view_export_files SET status='obsolete',
      retire_at=LEAST(expires_at,now()+$2::int*interval '1 second'),
      next_cleanup_at=LEAST(expires_at,now()+$2::int*interval '1 second') WHERE id=$1 AND status='published'`,
        [current.published_file_id, DATA_VIEW_EXPORT_GRANT_SECONDS],
      );
    await db.query(
      `UPDATE data_view_exports SET published_file_id=$2,completed_generation=$3::bigint,
      status=CASE WHEN requested_generation>$3::bigint THEN 'pending' ELSE 'ready' END,
      processing_token=NULL,processing_generation=NULL,processing_started_at=NULL,queued_generation=NULL,dispatched_at=NULL,
      error_code=NULL,attempts=0,next_attempt_at=now(),updated_at=now() WHERE id=$1`,
      [owned.id, owned.token, owned.generation],
    );
  });
}
async function failed(owned: Claim, errorCode: string) {
  await transaction(async (db) => {
    // Lock the day before its attempt, just like publication and reconciliation.
    await db.query("SELECT id FROM data_view_exports WHERE id=$1 FOR UPDATE", [
      owned.id,
    ]);
    await db.query(
      `UPDATE data_view_exports SET status=CASE WHEN requested_generation>$3::bigint THEN 'pending' ELSE 'errored' END,
      error_code=CASE WHEN requested_generation>$3::bigint THEN NULL ELSE $4 END,
      next_attempt_at=CASE WHEN requested_generation>$3::bigint THEN now() ELSE now()+$5::int*interval '1 second' END,
      processing_token=NULL,processing_generation=NULL,processing_started_at=NULL,queued_generation=NULL,dispatched_at=NULL,
      attempts=attempts+1,updated_at=now() WHERE id=$1 AND processing_token=$2`,
      [
        owned.id,
        owned.token,
        owned.generation,
        errorCode,
        errorCode === "EXPORT_TOO_LARGE" ? 3600 : 60,
      ],
    );
    await retireAttempt(db, owned.token);
  });
}

/** A lease owns a unique immutable attempt; delayed or duplicate deliveries never replace newer bytes. */
export async function renderDataViewExport(
  job: DataViewExportJob,
): Promise<void> {
  if (
    !/^[0-9a-f-]{36}$/i.test(job.exportId) ||
    typeof job.generation !== "string" ||
    !/^\d{1,19}$/.test(job.generation) ||
    BigInt(job.generation) < 1n ||
    BigInt(job.generation) > 9223372036854775807n
  )
    throw new Error("Invalid export job");
  const owned = await claim(job);
  if (!owned) return;
  const controller = new AbortController();
  dataViewExportControllers.add(controller);
  const deadline = Date.now() + 240000,
    timer = setTimeout(() => controller.abort(), 240000);
  timer.unref();
  let directory: string | undefined;
  let writesConfirmed = true; // No PUT has started yet.
  try {
    directory = await mkdtemp(join(tmpdir(), "orilla-data-view-export-"));
    const destination = join(directory, "views.csv.gz");
    const snapshot = await writeDataViewExportSnapshot({
      tenantId: owned.tenantId,
      date: owned.date,
      destination,
      signal: controller.signal,
    });
    if (Date.now() >= deadline) controller.abort();
    controller.signal.throwIfAborted();
    const body = createReadStream(destination);
    try {
      writesConfirmed = false;
      const response = await s3.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: owned.objectKey,
          Body: body,
          ContentLength: snapshot.compressedBytes,
          ContentType: "application/gzip",
        }),
        { abortSignal: controller.signal },
      );
      // A successful retry cannot certify that an earlier request will not write late.
      writesConfirmed =
        response.$metadata?.attempts === 1 &&
        response.$metadata.httpStatusCode !== undefined &&
        response.$metadata.httpStatusCode >= 200 &&
        response.$metadata.httpStatusCode < 300;
    } finally {
      body.destroy();
    }
    if (Date.now() >= deadline) controller.abort();
    controller.signal.throwIfAborted();
    await publish(owned, snapshot);
  } catch (error) {
    const code = controller.signal.aborted
      ? "EXPORT_ABORTED"
      : (error as { code?: string }).code === "EXPORT_TOO_LARGE"
        ? "EXPORT_TOO_LARGE"
        : "EXPORT_FAILED";
    try {
      await failed(owned, code);
    } catch {
      /* The durable attempt and expired lease remain for reconciliation. */
    }
    throw error;
  } finally {
    clearTimeout(timer);
    dataViewExportControllers.delete(controller);
    if (writesConfirmed)
      try {
        // No further PUT starts after this point. Preserve completion even if publication failed.
        await pool.query(
          "UPDATE data_view_export_files SET writer_finished_at=COALESCE(writer_finished_at,clock_timestamp()) WHERE id=$1",
          [owned.token],
        );
      } catch {
        /* Missing acknowledgement retains durable cleanup intent. */
      }
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
