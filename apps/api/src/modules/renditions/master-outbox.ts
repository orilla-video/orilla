import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  boss,
  queueDatabase,
} from "../../../../../packages/core/infrastructure/queue.js";
import { deletePrefix } from "../../../../../packages/core/infrastructure/storage.js";
import {
  requestMaster,
  masterEvent,
} from "../../../../../packages/core/assets/master.js";
export async function dispatchMasters() {
  await transaction(async (db) => {
    const pending =
      await db.query(`SELECT o.* FROM master_outbox o JOIN master_exports m ON m.id=o.export_id JOIN assets a ON a.id=m.asset_id
   WHERE o.sent_at IS NULL AND (o.kind='master-cleanup' OR (a.status='ready' AND a.generation=m.asset_generation AND m.status='preparing' AND m.generation=o.generation))
   ORDER BY o.id LIMIT 20 FOR UPDATE OF o SKIP LOCKED`);
    for (const row of pending.rows) {
      const jobId = await boss.send(
        row.kind,
        { exportId: row.export_id, generation: row.generation },
        {
          singletonKey: `${row.export_id}:${row.generation}`,
          db: queueDatabase(db),
        },
      );
      await db.query(
        "UPDATE master_outbox SET sent_at=now(),queue_job_id=$2,cleanup_checked_at=NULL WHERE id=$1",
        [row.id, jobId],
      );
    }
  });
}
export async function reconcileMasters() {
  const abandoned = `(m.processing_started_at<now()-interval '5 minutes' OR (m.processing_token IS NULL AND EXISTS(SELECT 1 FROM master_outbox o WHERE o.export_id=m.id AND o.kind='master-render' AND o.generation=m.generation AND o.sent_at<now()-interval '5 minutes')))`;
  await transaction(async (db) => {
    const parents =
      await db.query(`SELECT a.id,a.status,a.generation FROM assets a WHERE EXISTS(SELECT 1 FROM master_exports m WHERE m.asset_id=a.id
   AND m.status NOT IN ('deleting','deleted') AND (m.expires_at<=now() OR a.status IN ('deleting','deleted') OR (a.status='errored' AND m.status='preparing') OR m.asset_generation<>a.generation OR (m.status='preparing' AND ${abandoned})))
   ORDER BY a.id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`);
    for (const parent of parents.rows) {
      const row = (
        await db.query(
          "SELECT *,expires_at<=now() AS expired FROM master_exports WHERE asset_id=$1 AND status NOT IN ('deleting','deleted') FOR UPDATE",
          [parent.id],
        )
      ).rows[0];
      if (!row) continue;
      if (
        row.expired ||
        ["deleting", "deleted"].includes(parent.status) ||
        row.asset_generation !== parent.generation
      ) {
        await requestMaster(db, parent.id, "none");
        continue;
      }
      if (parent.status === "errored") {
        if (row.status === "preparing") {
          await db.query(
            "UPDATE master_exports SET status='errored',error_code='ASSET_INGEST_ERROR' WHERE id=$1",
            [row.id],
          );
          await masterEvent(db, row.id, "video.asset.master.errored");
        }
        continue;
      }
      const rescued = await db.query(
        `UPDATE master_exports m SET processing_token=NULL,processing_started_at=NULL WHERE id=$1 AND status='preparing' AND ${abandoned} RETURNING generation`,
        [row.id],
      );
      if (rescued.rowCount)
        await db.query(
          "INSERT INTO master_outbox(export_id,kind,generation) VALUES($1,'master-render',$2) ON CONFLICT(export_id,kind,generation) DO UPDATE SET sent_at=NULL",
          [row.id, rescued.rows[0].generation],
        );
    }
  });
  await transaction(async (db) => {
    const attempts =
      await db.query(`SELECT t.* FROM master_attempts t JOIN master_exports m ON m.id=t.export_id
   WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL) AND t.token IS DISTINCT FROM m.processing_token AND t.output_prefix IS DISTINCT FROM m.output_prefix
   ORDER BY t.next_cleanup_at LIMIT 10 FOR UPDATE OF t SKIP LOCKED`);
    for (const attempt of attempts.rows) {
      let cleaned = false;
      try {
        await deletePrefix(attempt.output_prefix + "/");
        cleaned = true;
      } catch {
        /* Retain durable cleanup. */
      }
      // Old suspended upload can resume after lease loss: retain periodic tombstone sweep.
      await db.query(
        `UPDATE master_attempts SET next_cleanup_at=now()+$2::integer*interval '1 minute',
         cleaned_at=CASE WHEN $3 THEN COALESCE(cleaned_at,clock_timestamp()) ELSE cleaned_at END WHERE token=$1`,
        [
          attempt.token,
          cleaned ? 10 : 1,
          cleaned && Boolean(attempt.writer_finished_at),
        ],
      );
    }
  });
}
