import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { boss } from "../../../../../packages/core/infrastructure/queue.js";
import { s3 } from "../../../../../packages/core/infrastructure/storage.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  DATA_VIEW_EXPORT_QUEUE,
  DATA_VIEW_EXPORT_LEASE_SECONDS,
  DATA_VIEW_EXPORT_GRANT_SECONDS,
} from "../../../../../packages/core/data-view-exports.js";

interface Batch {
  limit?: number;
  tenantId?: string;
}
function batch({ limit = 25, tenantId }: Batch): [number, string | null] {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (tenantId && !/^[0-9a-f-]{36}$/i.test(tenantId))
  )
    throw new Error("Invalid export reconciliation scope");
  return [limit, tenantId ?? null];
}

/** Empty-day catchup follows activation; actual accepted backdated views dirty their own days during ingestion. */
export async function seedDataViewExports(
  options: Batch = {},
): Promise<number> {
  const result = await pool.query(
    `WITH activation AS (
    SELECT k.tenant_id,GREATEST(MIN((k.created_at AT TIME ZONE 'UTC')::date),(now() AT TIME ZONE 'UTC')::date-7) AS first_day
    FROM data_collection_keys k WHERE ($2::uuid IS NULL OR k.tenant_id=$2)
    GROUP BY k.tenant_id HAVING bool_or(k.revoked_at IS NULL) OR EXISTS(
      SELECT 1 FROM data_views v WHERE v.tenant_id=k.tenant_id AND v.last_event_at>=(((now() AT TIME ZONE 'UTC')::date-7)::timestamp AT TIME ZONE 'UTC'))
  ), real_days AS (
    SELECT v.tenant_id,(to_timestamp(ended.ms/1000.0) AT TIME ZONE 'UTC')::date AS export_date
    FROM data_views v CROSS JOIN LATERAL (
      SELECT COALESCE((v.projection->>'endedAt')::bigint,(v.projection->>'lastOccurredAt')::bigint) AS ms
    ) ended
    WHERE ($2::uuid IS NULL OR v.tenant_id=$2) AND v.finalized_at IS NOT NULL AND v.projection->>'attempted'='true'
      AND v.last_event_at>=(((now() AT TIME ZONE 'UTC')::date-7)::timestamp AT TIME ZONE 'UTC')
      AND ended.ms>=EXTRACT(EPOCH FROM (((now() AT TIME ZONE 'UTC')::date-7)::timestamp AT TIME ZONE 'UTC'))*1000
      AND ended.ms<EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC')::date::timestamp AT TIME ZONE 'UTC'))*1000
  ), candidates AS (
    SELECT a.tenant_id,d::date AS export_date FROM activation a CROSS JOIN LATERAL
      generate_series(a.first_day::timestamp,((now() AT TIME ZONE 'UTC')::date-1)::timestamp,interval '1 day') d
    UNION SELECT tenant_id,export_date FROM real_days
  ), missing AS (
    SELECT c.tenant_id,c.export_date FROM candidates c
    WHERE NOT EXISTS(SELECT 1 FROM data_view_exports e WHERE e.tenant_id=c.tenant_id AND e.export_date=c.export_date)
    ORDER BY c.tenant_id,c.export_date LIMIT $1
  ) INSERT INTO data_view_exports(id,tenant_id,export_date)
    SELECT gen_random_uuid(),tenant_id,export_date FROM missing ON CONFLICT(tenant_id,export_date) DO NOTHING RETURNING id`,
    batch(options),
  );
  return result.rowCount ?? 0;
}

export async function dispatchDataViewExports(
  options: Batch = {},
): Promise<number> {
  return transaction(async (db) => {
    const pending = await db.query(
      `SELECT id,requested_generation FROM data_view_exports
      WHERE completed_generation<requested_generation AND processing_token IS NULL AND next_attempt_at<=now()
      AND (queued_generation IS NULL OR queued_generation<>requested_generation)
      AND export_date<(now() AT TIME ZONE 'UTC')::date AND export_date>=(now() AT TIME ZONE 'UTC')::date-7
      AND ($2::uuid IS NULL OR tenant_id=$2) ORDER BY tenant_id,export_date LIMIT $1 FOR UPDATE SKIP LOCKED`,
      batch(options),
    );
    for (const row of pending.rows) {
      // A lost queue acknowledgement may duplicate delivery; the generation/lease is the publication fence.
      await boss.send(DATA_VIEW_EXPORT_QUEUE, {
        exportId: row.id,
        generation: row.requested_generation,
      });
      await db.query(
        "UPDATE data_view_exports SET queued_generation=requested_generation,dispatched_at=now() WHERE id=$1",
        [row.id],
      );
    }
    return pending.rowCount ?? 0;
  });
}

export async function recoverDataViewExports(
  options: Batch = {},
): Promise<number> {
  return transaction(async (db) => {
    const rows = await db.query(
      `SELECT * FROM data_view_exports WHERE completed_generation<requested_generation
      AND ($2::uuid IS NULL OR tenant_id=$2) AND (
        (processing_token IS NOT NULL AND (processing_started_at IS NULL OR processing_started_at<=now()-$3::int*interval '1 second')) OR
        (processing_token IS NULL AND queued_generation IS NOT NULL AND dispatched_at<=now()-$3::int*interval '1 second'))
      ORDER BY tenant_id,export_date LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [...batch(options), DATA_VIEW_EXPORT_LEASE_SECONDS],
    );
    for (const row of rows.rows) {
      if (row.processing_token)
        await db.query(
          "UPDATE data_view_export_files SET status='obsolete',retire_at=now(),next_cleanup_at=now() WHERE id=$1 AND status='writing'",
          [row.processing_token],
        );
      await db.query(
        `UPDATE data_view_exports SET status='pending',processing_token=NULL,processing_generation=NULL,
        processing_started_at=NULL,queued_generation=NULL,dispatched_at=NULL,next_attempt_at=now(),updated_at=now() WHERE id=$1`,
        [row.id],
      );
    }
    return rows.rowCount ?? 0;
  });
}

/** Deletes one retired immutable key, retaining its tombstone so delayed stale writes remain recoverable. */
export async function cleanupDataViewExportFile(
  id: string,
  signal: AbortSignal = AbortSignal.timeout(5000),
): Promise<boolean> {
  return transaction(async (db) => {
    const candidate = (
      await db.query(
        "SELECT export_id FROM data_view_export_files WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!candidate) return false;
    let day;
    if (candidate.export_id) {
      day = (
        await db.query(
          "SELECT * FROM data_view_exports WHERE id=$1 FOR UPDATE SKIP LOCKED",
          [candidate.export_id],
        )
      ).rows[0];
      if (
        !day &&
        (
          await db.query("SELECT 1 FROM data_view_exports WHERE id=$1", [
            candidate.export_id,
          ])
        ).rowCount
      )
        return false;
    }
    const file = (
      await db.query(
        `SELECT f.*,f.next_cleanup_at<=now() AS due,f.expires_at<=now() AS expired,
      f.retire_at IS NOT NULL AND f.retire_at<=now() AS retired,
      EXISTS(SELECT 1 FROM tenants t WHERE t.id=f.tenant_id) AS tenant_exists
      FROM data_view_export_files f WHERE f.id=$1 FOR UPDATE SKIP LOCKED`,
        [id],
      )
    ).rows[0];
    if (!file) return false;
    if (file.writer_finished_at && file.cleaned_at) return false;
    const orphan = !day || !file.tenant_exists;
    if (!file.due && !(orphan && file.status !== "obsolete")) return false;
    if (
      file.status === "writing" &&
      day?.processing_token === file.id &&
      day.processing_started_at &&
      day.processing_started_at.getTime() >
        Date.now() - DATA_VIEW_EXPORT_LEASE_SECONDS * 1000
    ) {
      await db.query(
        "UPDATE data_view_export_files SET next_cleanup_at=$2::timestamptz+interval '300 seconds' WHERE id=$1",
        [id, day.processing_started_at],
      );
      return false;
    }
    if (file.status === "published" && !file.expired && file.tenant_exists) {
      if (day) {
        await db.query(
          "UPDATE data_view_export_files SET next_cleanup_at=expires_at WHERE id=$1",
          [id],
        );
        return false;
      }
      // An internal day removal must still honor already-issued download grants.
      await db.query(
        `UPDATE data_view_export_files SET status='obsolete',retire_at=LEAST(expires_at,now()+$2::int*interval '1 second'),
        next_cleanup_at=LEAST(expires_at,now()+$2::int*interval '1 second') WHERE id=$1`,
        [id, DATA_VIEW_EXPORT_GRANT_SECONDS],
      );
      return false;
    }
    if (
      file.status === "obsolete" &&
      file.tenant_exists &&
      !file.expired &&
      !file.retired &&
      file.retire_at
    ) {
      await db.query(
        "UPDATE data_view_export_files SET next_cleanup_at=retire_at WHERE id=$1",
        [id],
      );
      return false;
    }
    await db.query(
      "UPDATE data_view_export_files SET status='obsolete',retire_at=COALESCE(retire_at,now()) WHERE id=$1",
      [id],
    );
    let deleted = false;
    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: config.bucket,
          Key: file.object_key,
        }),
        { abortSignal: signal },
      );
      deleted = true;
    } catch {
      /* Keep the exact object key and retry after storage recovery. */
    }
    await db.query(
      `UPDATE data_view_export_files SET
      cleaned_at=CASE WHEN $2::boolean AND $3::boolean THEN COALESCE(cleaned_at,clock_timestamp()) ELSE cleaned_at END,
      next_cleanup_at=now()+CASE WHEN NOT $2::boolean THEN interval '1 minute'
      WHEN purge_after<=now() THEN interval '1 day' ELSE interval '10 minutes' END WHERE id=$1`,
      [id, deleted, Boolean(file.writer_finished_at)],
    );
    return deleted;
  });
}

export async function reconcileDataViewExports(options: Batch = {}) {
  const args = batch(options),
    seeded = await seedDataViewExports(options),
    recovered = await recoverDataViewExports(options);
  // A late-generated file retains its full seven days from generation, even beyond the seven-day generation window.
  const expired = await transaction((db) =>
    db.query(
      `WITH old AS (
    SELECT e.id FROM data_view_exports e LEFT JOIN data_view_export_files f ON f.id=e.published_file_id
    WHERE e.export_date<(now() AT TIME ZONE 'UTC')::date-7 AND ($2::uuid IS NULL OR e.tenant_id=$2)
      AND (f.id IS NULL OR f.expires_at<=now()) ORDER BY e.tenant_id,e.export_date LIMIT $1 FOR UPDATE OF e SKIP LOCKED
  ) DELETE FROM data_view_exports e USING old WHERE e.id=old.id`,
      args,
    ),
  );
  const due = await pool.query(
    `SELECT f.id FROM data_view_export_files f WHERE ($2::uuid IS NULL OR f.tenant_id=$2)
    AND (f.writer_finished_at IS NULL OR f.cleaned_at IS NULL) AND
    (f.next_cleanup_at<=now() OR (f.status<>'obsolete' AND (f.export_id IS NULL OR NOT EXISTS(SELECT 1 FROM tenants t WHERE t.id=f.tenant_id))))
    ORDER BY f.next_cleanup_at,f.id LIMIT $1`,
    args,
  );
  let cleaned = 0;
  const signal = AbortSignal.timeout(5000);
  for (const row of due.rows)
    if (await cleanupDataViewExportFile(row.id, signal)) cleaned++;
  const dispatched = await dispatchDataViewExports(options);
  return {
    seeded,
    recovered,
    expiredDays: expired.rowCount ?? 0,
    cleaned,
    dispatched,
  };
}
