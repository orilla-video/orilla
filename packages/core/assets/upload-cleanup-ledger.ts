import type pg from "pg";
import { transaction } from "../infrastructure/db.js";
import type { Upload } from "../types.js";

export interface MultipartCleanupJournal {
  knownIds: string[];
  retain(ids: string[]): Promise<void>;
  verified(id: string): Promise<void>;
  failed(id: string): Promise<void>;
}

/** Each call commits before returning; never nest it inside a caller's row lock. */
export async function multipartCleanupJournal(
  upload: Pick<Upload, "id" | "object_key">,
  signal: AbortSignal,
): Promise<MultipartCleanupJournal> {
  const bounded = <T>(fn: (db: pg.PoolClient) => Promise<T>) => {
    signal.throwIfAborted();
    return transaction(async (db) => {
      await db.query("SET LOCAL statement_timeout='2000ms'");
      await db.query("SET LOCAL lock_timeout='250ms'");
      signal.throwIfAborted();
      const value = await fn(db);
      signal.throwIfAborted();
      return value;
    });
  };
  const knownIds = await bounded(async (db) => {
    const row = (
      await db.query<{ s3_id: string | null; cleanup_s3_id: string | null }>(
        "SELECT s3_id,cleanup_s3_id FROM uploads WHERE id=$1 AND object_key=$2 FOR KEY SHARE",
        [upload.id, upload.object_key],
      )
    ).rows[0];
    if (!row) throw Error("Multipart cleanup upload scope changed.");
    const ids = [
      ...new Set(
        [row.s3_id, row.cleanup_s3_id].filter((id): id is string => !!id),
      ),
    ].sort();
    if (ids.length)
      await db.query(
        `INSERT INTO upload_multipart_cleanup(upload_id,s3_id)
         SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`,
        [upload.id, ids],
      );
    const due = (
      await db.query<{ s3_id: string }>(
        `SELECT s3_id FROM upload_multipart_cleanup WHERE upload_id=$1
         AND next_check_at<=now() ORDER BY next_check_at,s3_id LIMIT 101`,
        [upload.id],
      )
    ).rows.map((row) => row.s3_id);
    // Preserve the original known-ID resweep even when a previous pass verified
    // it recently. Other receipts rotate through their own ten-minute checks.
    return [...new Set([...ids, ...due])];
  });
  return {
    knownIds,
    retain: async (ids) => {
      if (!ids.length) return;
      await bounded(async (db) => {
        await db.query(
          `INSERT INTO upload_multipart_cleanup(upload_id,s3_id)
           SELECT $1,unnest($2::text[]) ON CONFLICT(upload_id,s3_id)
           DO UPDATE SET next_check_at='-infinity'`,
          [upload.id, [...new Set(ids)].sort()],
        );
      });
    },
    verified: async (id) => {
      await bounded(async (db) => {
        await db.query(
          `UPDATE upload_multipart_cleanup SET last_checked_at=clock_timestamp(),
           next_check_at=clock_timestamp()+interval '10 minutes'
           WHERE upload_id=$1 AND s3_id=$2`,
          [upload.id, id],
        );
      });
    },
    failed: async (id) => {
      await bounded(async (db) => {
        await db.query(
          `UPDATE upload_multipart_cleanup SET next_check_at=clock_timestamp()+interval '1 minute'
           WHERE upload_id=$1 AND s3_id=$2`,
          [upload.id, id],
        );
      });
    },
  };
}
