import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { boss } from "../../../../../packages/core/infrastructure/queue.js";
import { deletePrefix } from "../../../../../packages/core/infrastructure/storage.js";
export async function dispatchImages() {
  await transaction(async (db) => {
    // Lock parents first, matching API admission and worker publication/deletion.
    const parents = await db.query(
      `SELECT a.id FROM assets a WHERE a.status='ready' AND EXISTS(SELECT 1 FROM image_cache i WHERE i.asset_id=a.id AND i.generation=a.generation AND i.status='preparing' AND (i.sent_at IS NULL OR i.sent_at<now()-interval '5 minutes') AND (i.processing_token IS NULL OR i.processing_started_at<now()-interval '5 minutes')) ORDER BY a.id LIMIT 10 FOR UPDATE OF a SKIP LOCKED`,
    );
    for (const parent of parents.rows) {
      const rows = await db.query(
        "SELECT * FROM image_cache WHERE asset_id=$1 AND status='preparing' AND (sent_at IS NULL OR sent_at<now()-interval '5 minutes') AND (processing_token IS NULL OR processing_started_at<now()-interval '5 minutes') ORDER BY created_at LIMIT 20 FOR UPDATE",
        [parent.id],
      );
      for (const row of rows.rows) {
        await boss.send(
          "image-render",
          { imageId: row.id },
          { singletonKey: row.id },
        );
        await db.query(
          "UPDATE image_cache SET sent_at=now(),processing_token=NULL,processing_started_at=NULL WHERE id=$1",
          [row.id],
        );
      }
    }
  });
}
export async function reconcileImages() {
  await transaction(async (db) => {
    const attempts = await db.query(
      `SELECT t.* FROM image_attempts t JOIN image_cache i ON i.id=t.image_id WHERE t.next_cleanup_at<=now() AND (t.writer_finished_at IS NULL OR t.cleaned_at IS NULL) AND t.token IS DISTINCT FROM i.processing_token AND t.output_prefix IS DISTINCT FROM i.output_prefix ORDER BY t.next_cleanup_at LIMIT 10 FOR UPDATE OF t SKIP LOCKED`,
    );
    for (const attempt of attempts.rows) {
      let cleaned = false;
      try {
        await deletePrefix(attempt.output_prefix + "/");
        cleaned = true;
      } catch {
        /* Durable retry. */
      }
      await db.query(
        `UPDATE image_attempts SET next_cleanup_at=now()+$2::integer*interval '1 minute',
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
