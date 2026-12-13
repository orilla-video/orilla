import { abortTrackMultipart } from "../../../../../packages/core/assets/track-uploads.js";
import { reconcileAudioPresentations } from "../assets/audio-presentation-cleanup.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  boss,
  queueDatabase,
} from "../../../../../packages/core/infrastructure/queue.js";
import { deletePrefix } from "../../../../../packages/core/infrastructure/storage.js";
import { trackEvent } from "../../../../../packages/core/assets/tracks.js";
export async function reconcileTracks() {
  await reconcileAudioPresentations();
  // Also rescue a failed final queue attempt whose error transaction rolled back but
  // finally released its lease. Re-sends are safe even if a delayed job still exists.
  const recoverable = `(r.processing_started_at<now()-interval '5 minutes' OR
    (r.processing_token IS NULL AND EXISTS(SELECT 1 FROM track_outbox o WHERE o.track_id=r.id
      AND o.kind='track-ingest' AND o.generation=r.generation AND o.sent_at<now()-interval '5 minutes')))`;
  await transaction(async (db) => {
    // Parent-first locking is shared with API deletion and worker publication.
    const parents =
      await db.query(`SELECT a.id,a.status FROM assets a WHERE EXISTS(
      SELECT 1 FROM text_tracks r WHERE r.asset_id=a.id AND r.status='preparing'
      AND (a.status='errored' OR ${recoverable}))
      ORDER BY a.id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`);
    for (const parent of parents.rows) {
      if (parent.status === "errored") {
        const rows = await db.query(
          "UPDATE text_tracks SET status='errored',error_code='ASSET_INGEST_ERROR',source_url=NULL WHERE asset_id=$1 AND status='preparing' RETURNING id",
          [parent.id],
        );
        for (const row of rows.rows)
          await trackEvent(db, row.id, "video.asset.track.errored");
      } else {
        const rows = await db.query(
          `UPDATE text_tracks r SET processing_token=NULL,processing_started_at=NULL WHERE asset_id=$1 AND status='preparing' AND ${recoverable} RETURNING id,generation`,
          [parent.id],
        );
        for (const row of rows.rows)
          await db.query(
            "INSERT INTO track_outbox(track_id,kind,generation) VALUES($1,'track-ingest',$2) ON CONFLICT(track_id,kind,generation) DO UPDATE SET sent_at=NULL",
            [row.id, row.generation],
          );
      }
    }
  });
  await transaction(async (db) => {
    const attempts =
      await db.query(`SELECT t.*,r.asset_id,r.status AS track_status,r.generation AS track_generation FROM track_attempts t JOIN text_tracks r ON r.id=t.track_id
      WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL)
      AND (t.token IS DISTINCT FROM r.processing_token OR r.processing_started_at<now()-interval '5 minutes')
      AND NOT (r.status IN ('preparing','ready') AND r.source_key IS NOT NULL AND r.source_key LIKE t.output_prefix||'/%')
      AND (t.output_prefix IS DISTINCT FROM r.output_prefix OR (
        r.status IN ('deleting','deleted')
        AND (r.processing_token IS NULL OR r.processing_started_at<now()-interval '5 minutes')
        AND NOT EXISTS(SELECT 1 FROM text_tracks child JOIN assets a ON a.id=child.asset_id
          WHERE child.source_track_id=r.id AND child.status='preparing' AND a.status IN ('processing','ready'))
      )) ORDER BY t.next_cleanup_at LIMIT 10 FOR UPDATE OF t SKIP LOCKED`);
    for (const attempt of attempts.rows) {
      let cleaned = false;
      try {
        await abortTrackMultipart(attempt.track_id);
        await deletePrefix(attempt.output_prefix + "/");
        cleaned = true;
        await db.query(
          `UPDATE text_tracks SET status='deleted',output_prefix=NULL,source_key=NULL,source_track_id=NULL,
          output_files='[]',processing_token=NULL,processing_started_at=NULL
          WHERE id=$1 AND generation=$2 AND status='deleting' AND (output_prefix=$3 OR output_prefix IS NULL)
          AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes')
          AND NOT EXISTS(SELECT 1 FROM text_tracks child JOIN assets a ON a.id=child.asset_id WHERE child.source_track_id=text_tracks.id AND child.status='preparing' AND a.status IN ('processing','ready'))`,
          [attempt.track_id, attempt.track_generation, attempt.output_prefix],
        );
      } catch {
        /* Keep durable cleanup work. */
      }
      // Retain abandoned-attempt tombstones and periodically sweep again: an old
      // process or remote storage may finish an in-flight upload after cleanup.
      await db.query(
        `UPDATE track_attempts SET next_cleanup_at=now()+$2::integer*interval '1 minute',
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

export async function dispatchTrackOutbox() {
  await transaction(async (db) => {
    const rows =
      await db.query(`SELECT o.* FROM track_outbox o JOIN text_tracks t ON t.id=o.track_id JOIN assets a ON a.id=t.asset_id
      WHERE o.sent_at IS NULL AND (o.kind='track-cleanup' OR (a.status='ready' AND t.status='preparing' AND t.generation=o.generation))
      ORDER BY o.id LIMIT 20 FOR UPDATE OF o SKIP LOCKED`);
    for (const row of rows.rows) {
      const jobId = await boss.send(
        row.kind,
        { trackId: row.track_id, generation: row.generation },
        {
          singletonKey: `${row.track_id}:${row.generation}`,
          db: queueDatabase(db),
        },
      );
      await db.query(
        "UPDATE track_outbox SET sent_at=now(),queue_job_id=$2,cleanup_checked_at=NULL WHERE id=$1",
        [row.id, jobId],
      );
    }
  });
}
