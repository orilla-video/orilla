import type { PoolClient } from "pg";
import type { OperationsReason } from "./operations-report.js";

export type StorageRecoveryObservation =
  | { collection_status: "unavailable"; reason: OperationsReason }
  | {
      collection_status: "complete";
      scope: "durable_storage_receipts";
      write_receipts: Record<"unknown" | "finished" | "cleaned", string>;
      oldest_unknown_write_seconds: number | null;
      multipart_ids: string;
      multipart_due_ids: string;
      oldest_multipart_due_seconds: number | null;
    };

/** Observe receipt metadata only, under the caller's read-only snapshot and budgets. */
export async function inspectStorageRecoveryOperations(
  db: Pick<PoolClient, "query">,
  instant: Date,
): Promise<StorageRecoveryObservation> {
  await db.query("SAVEPOINT storage_recovery_observation");
  try {
    const { rows } = await db.query(
      `WITH writes AS (
        SELECT count(*) FILTER(WHERE writer_finished_at IS NULL)::text AS unknown,
         count(*) FILTER(WHERE writer_finished_at IS NOT NULL AND cleaned_at IS NULL)::text AS finished,
         count(*) FILTER(WHERE cleaned_at IS NOT NULL)::text AS cleaned,
         CASE WHEN count(*) FILTER(WHERE writer_finished_at IS NULL)>0 THEN
          GREATEST(0,extract(epoch FROM($1::timestamptz-min(created_at) FILTER(WHERE writer_finished_at IS NULL))))::float8
         END AS oldest_unknown_write_seconds FROM storage_write_intents
       ), multipart AS (
        SELECT count(*)::text AS multipart_ids,
         count(*) FILTER(WHERE next_check_at<=$1)::text AS multipart_due_ids,
         CASE WHEN count(*) FILTER(WHERE next_check_at<=$1)>0 THEN
          GREATEST(0,extract(epoch FROM($1-min(GREATEST(first_seen_at,next_check_at)) FILTER(WHERE next_check_at<=$1))))::float8
         END AS oldest_multipart_due_seconds FROM upload_multipart_cleanup
       ) SELECT * FROM writes CROSS JOIN multipart`,
      [instant],
    );
    await db.query("RELEASE SAVEPOINT storage_recovery_observation");
    const { unknown, finished, cleaned, ...observed } = rows[0];
    return {
      collection_status: "complete",
      scope: "durable_storage_receipts",
      write_receipts: { unknown, finished, cleaned },
      ...observed,
    };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT storage_recovery_observation");
    await db.query("RELEASE SAVEPOINT storage_recovery_observation");
    const code = (error as { code?: string })?.code;
    return {
      collection_status: "unavailable",
      reason:
        code === "42501"
          ? "ACCESS_DENIED"
          : code === "55P03"
            ? "OBSERVATION_BUSY"
            : code === "57014"
              ? "OBSERVATION_TIMEOUT"
              : ["42P01", "3F000", "42703"].includes(code ?? "")
                ? "APPLICATION_SCHEMA_UNAVAILABLE"
                : "OBSERVATION_FAILED",
    };
  }
}
