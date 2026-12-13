import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  boss,
  queueDatabase,
} from "../../../../../packages/core/infrastructure/queue.js";
import { deletePrefix } from "../../../../../packages/core/infrastructure/storage.js";
import {
  legacyMP4Event,
  requestLegacyMP4,
} from "../../../../../packages/core/assets/legacy-mp4.js";
export async function dispatchLegacyMP4() {
  await transaction(async (db) => {
    const rows =
      await db.query(`SELECT o.* FROM legacy_mp4_outbox o JOIN legacy_mp4_exports m ON m.asset_id=o.asset_id JOIN assets a ON a.id=o.asset_id
   WHERE o.sent_at IS NULL AND (o.kind='legacy-mp4-cleanup' OR (a.status='ready' AND a.generation=m.asset_generation AND m.status='preparing' AND m.mode<>'none' AND m.generation=o.generation)) ORDER BY o.id LIMIT 20 FOR UPDATE OF o SKIP LOCKED`);
    for (const row of rows.rows) {
      const jobId = await boss.send(
        row.kind,
        { assetId: row.asset_id, generation: row.generation },
        {
          singletonKey: `${row.asset_id}:${row.generation}`,
          db: queueDatabase(db),
        },
      );
      await db.query(
        "UPDATE legacy_mp4_outbox SET sent_at=now(),queue_job_id=$2,cleanup_checked_at=NULL WHERE id=$1",
        [row.id, jobId],
      );
    }
  });
}
export async function reconcileLegacyMP4() {
  const abandoned = `(m.processing_started_at<now()-interval '5 minutes' OR (m.processing_token IS NULL AND EXISTS(SELECT 1 FROM legacy_mp4_outbox o WHERE o.asset_id=m.asset_id AND o.generation=m.generation AND o.kind='legacy-mp4-render' AND o.sent_at<now()-interval '5 minutes')))`;
  await transaction(async (db) => {
    const parents =
      await db.query(`SELECT a.id,a.status,a.generation FROM assets a WHERE EXISTS(SELECT 1 FROM legacy_mp4_exports m WHERE m.asset_id=a.id AND m.mode<>'none'
   AND (a.status IN ('deleting','deleted') OR m.asset_generation<>a.generation OR (m.status='preparing' AND (a.status='errored' OR ${abandoned})))) ORDER BY a.id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`);
    for (const parent of parents.rows) {
      const m = (
        await db.query(
          "SELECT * FROM legacy_mp4_exports WHERE asset_id=$1 FOR UPDATE",
          [parent.id],
        )
      ).rows[0];
      if (["deleting", "deleted"].includes(parent.status)) continue; // Parent cleanup owns cancellation and aggregate lifetime.
      if (parent.status === "errored") {
        if (m.status === "preparing") {
          await db.query(
            "UPDATE legacy_mp4_exports SET status='errored',error_code='ASSET_INGEST_ERROR' WHERE asset_id=$1",
            [parent.id],
          );
          await legacyMP4Event(
            db,
            parent.id,
            "video.asset.static_renditions.errored",
          );
        }
        continue;
      }
      if (m.asset_generation !== parent.generation) {
        await requestLegacyMP4(db, parent.id, m.mode);
        continue;
      }
      const r = await db.query(
        `UPDATE legacy_mp4_exports m SET processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1 AND status='preparing' AND ${abandoned} RETURNING generation`,
        [parent.id],
      );
      if (r.rowCount)
        await db.query(
          "INSERT INTO legacy_mp4_outbox(asset_id,kind,generation) VALUES($1,'legacy-mp4-render',$2) ON CONFLICT(asset_id,kind,generation) DO UPDATE SET sent_at=NULL",
          [parent.id, r.rows[0].generation],
        );
    }
  });
  const attempts = (
    await pool.query(
      `SELECT t.* FROM legacy_mp4_attempts t JOIN legacy_mp4_exports m ON m.asset_id=t.asset_id WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL) AND t.token IS DISTINCT FROM m.processing_token AND t.output_prefix IS DISTINCT FROM m.output_prefix ORDER BY t.next_cleanup_at LIMIT 10`,
    )
  ).rows;
  for (const t of attempts) {
    let cleaned = false;
    try {
      await deletePrefix(t.output_prefix + "/");
      cleaned = true;
    } catch {
      /* Keep the tombstone for retry after storage recovers. */
    } finally {
      // Failed prefixes also yield their place in the bounded batch, so a
      // persistent per-prefix failure cannot starve newer abandoned attempts.
      await pool.query(
        `UPDATE legacy_mp4_attempts SET next_cleanup_at=now()+interval '5 minutes',
         cleaned_at=CASE WHEN $2 THEN COALESCE(cleaned_at,clock_timestamp()) ELSE cleaned_at END WHERE token=$1`,
        // The writer must have been acknowledged before this sweep was selected.
        [t.token, cleaned && Boolean(t.writer_finished_at)],
      );
    }
  }
}
