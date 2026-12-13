import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { abortStoredUploadMultipart } from "../../../../../packages/core/assets/track-uploads.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { s3Cleanup as s3 } from "../../../../../packages/core/infrastructure/storage.js";

// A track can be removed independently while its parent video stays ready.
// Both deletion states are terminal; deleting/preparing tracks may still have readers.
const deletedUploadOwner = `(a.status='deleted' OR EXISTS(
  SELECT 1 FROM text_tracks t WHERE t.id=u.track_id AND t.asset_id=a.id AND t.status='deleted'
))`;

/** Deleted native upload owners retain exact-key intent for late S3 writers. */
export async function reconcileNativeUploadCleanup({
  limit = 10,
}: { limit?: number } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw Error("Invalid native upload cleanup bounds.");
  const result = { checked: 0, failed: 0 };
  for (let i = 0; i < limit; i++) {
    const upload = await transaction(async (db) => {
      await db.query("SET LOCAL statement_timeout='2000ms'");
      await db.query("SET LOCAL lock_timeout='250ms'");
      const row = (
        await db.query<{
          id: string;
          object_key: string;
          s3_id: string | null;
        }>(
          `SELECT u.id,u.object_key,COALESCE(u.cleanup_s3_id,u.s3_id) AS s3_id FROM assets a JOIN uploads u ON u.asset_id=a.id
         WHERE ${deletedUploadOwner} AND u.status IN ('cancelled','expired')
         AND u.next_cleanup_at<=now()
         ORDER BY u.next_cleanup_at,u.id LIMIT 1 FOR UPDATE OF a,u SKIP LOCKED`,
        )
      ).rows[0];
      if (!row) return;
      const token = randomUUID();
      await db.query(
        `UPDATE uploads SET cleanup_token=$2,
         next_cleanup_at=clock_timestamp()+interval '1 minute' WHERE id=$1`,
        [row.id, token],
      );
      return { ...row, token };
    });
    if (!upload) break;
    result.checked++;
    try {
      const signal = AbortSignal.timeout(10000);
      // Release claim locks first so every journal write commits before abort.
      await abortStoredUploadMultipart(upload, signal);
      await transaction(async (db) => {
        await db.query("SET LOCAL statement_timeout='2000ms'");
        await db.query("SET LOCAL lock_timeout='250ms'");
        const owned = await db.query(
          `SELECT u.id FROM assets a JOIN uploads u ON u.asset_id=a.id
           WHERE u.id=$1 AND u.cleanup_token=$2 AND u.next_cleanup_at>clock_timestamp()
           AND ${deletedUploadOwner} AND u.status IN ('cancelled','expired')
           FOR UPDATE OF a,u`,
          [upload.id, upload.token],
        );
        if (!owned.rowCount)
          throw Error("Native upload cleanup claim expired or superseded.");
        signal.throwIfAborted();
        await s3.send(
          new DeleteObjectCommand({
            Bucket: config.bucket,
            Key: upload.object_key,
          }),
          { abortSignal: signal },
        );
        signal.throwIfAborted();
        await db.query(
          `UPDATE uploads SET cleanup_token=NULL,next_cleanup_at=LEAST(
           clock_timestamp()+interval '10 minutes',
           COALESCE((SELECT min(next_check_at) FROM upload_multipart_cleanup WHERE upload_id=$1),'infinity'))
           WHERE id=$1 AND cleanup_token=$2`,
          [upload.id, upload.token],
        );
      });
    } catch {
      result.failed++;
      await transaction(async (db) => {
        await db.query("SET LOCAL statement_timeout='2000ms'");
        await db.query("SET LOCAL lock_timeout='250ms'");
        await db.query(
          `UPDATE uploads SET cleanup_token=NULL,
           next_cleanup_at=clock_timestamp()+interval '1 minute'
           WHERE id=$1 AND cleanup_token=$2`,
          [upload.id, upload.token],
        );
      });
    }
  }
  return result;
}
