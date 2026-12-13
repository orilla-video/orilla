import { pruneAuxiliaryIngest } from "../../../../../packages/core/usage/usage-auxiliary.js";
import { prunePrimaryIngest } from "../../../../../packages/core/usage/usage-ingest.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { boss } from "../../../../../packages/core/infrastructure/queue.js";
import { USAGE_STORAGE_QUEUE } from "../../../../../packages/core/usage/usage-storage.js";
import { pruneDeliveryReceipts } from "../../../../../packages/core/usage/usage.js";

/** Indexed due rows include historical assets; insert/generation tracking happens in PostgreSQL. */
export async function reconcileUsageStorage() {
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='5000ms'");
    await pruneDeliveryReceipts(db);
    await prunePrimaryIngest(db);
    await pruneAuxiliaryIngest(db);
    const due =
      await db.query(`SELECT asset_id,generation FROM video_storage_usage
   WHERE next_scan_at<=now() AND (queued_at IS NULL OR queued_at<now()-interval '2 minutes')
   AND (processing_token IS NULL OR processing_started_at<now()-interval '90 seconds')
   ORDER BY next_scan_at,asset_id LIMIT 25 FOR UPDATE SKIP LOCKED`);
    for (const row of due.rows) {
      await boss.send(
        USAGE_STORAGE_QUEUE,
        { assetId: row.asset_id, generation: row.generation },
        {
          singletonKey: row.asset_id + ":" + row.generation,
          singletonSeconds: 90,
        },
      );
      await db.query(
        "UPDATE video_storage_usage SET queued_at=now() WHERE asset_id=$1",
        [row.asset_id],
      );
    }
    return due.rowCount ?? 0;
  });
}
