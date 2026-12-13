import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { deletePrefix } from "../../../../../packages/core/infrastructure/storage.js";
export async function reconcileAudioPresentations() {
  // Fence stale owners before sweeping. A refreshed heartbeat wins the UPDATE's
  // predicate; an owner we fence can no longer publish or refresh its lease.
  await transaction(async (db) => {
    const parents =
      await db.query(`SELECT a.id FROM assets a JOIN audio_presentations p ON p.asset_id=a.id
      WHERE p.status='preparing' AND p.processing_token IS NOT NULL AND p.processing_started_at<now()-interval '5 minutes'
      ORDER BY a.id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`);
    for (const parent of parents.rows)
      await db.query(
        `UPDATE audio_presentations SET processing_token=NULL,processing_started_at=NULL
      WHERE asset_id=$1 AND status='preparing' AND processing_started_at<now()-interval '5 minutes'`,
        [parent.id],
      );
  });
  const attempts = (
    await pool.query(`SELECT t.* FROM audio_presentation_attempts t JOIN audio_presentations p ON p.asset_id=t.asset_id
    WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL) AND t.token IS DISTINCT FROM p.processing_token
    AND t.output_prefix IS DISTINCT FROM p.output_prefix ORDER BY t.next_cleanup_at LIMIT 10`)
  ).rows;
  for (const attempt of attempts) {
    let cleaned = false;
    try {
      await deletePrefix(attempt.output_prefix + "/");
      cleaned = true;
    } catch {
      /* Preserve the tombstone and yield to the next bounded batch. */
    } finally {
      await pool.query(
        `UPDATE audio_presentation_attempts SET next_cleanup_at=now()+interval '5 minutes',
         cleaned_at=CASE WHEN $2 THEN COALESCE(cleaned_at,clock_timestamp()) ELSE cleaned_at END WHERE token=$1`,
        [attempt.token, cleaned && Boolean(attempt.writer_finished_at)],
      );
    }
  }
}
