import type { PoolClient } from "pg";
import type { OperationsReason } from "./operations-report.js";
export type StorageObservation =
  | { collection_status: "unavailable"; reason: OperationsReason }
  | {
      collection_status: "complete";
      scope: "scheduled_asset_inventory";
      tracked_assets: string;
      measured_assets: string;
      unknown_assets: string;
      fresh_assets: string;
      stale_assets: string;
      error_assets: string;
      inactive_records: string;
      known_bytes: string | null;
      fresh_bytes: string | null;
      oldest_measurement_seconds: number | null;
      statuses: Record<
        "pending" | "scanning" | "complete" | "partial" | "error",
        string
      >;
    };
/** Caller owns a read-only snapshot and query budgets. Storage failure is isolated. */
export async function inspectStorageOperations(
  db: Pick<PoolClient, "query">,
  instant: Date,
): Promise<StorageObservation> {
  await db.query("SAVEPOINT storage_observation");
  try {
    const { rows } = await db.query(
      `WITH inventory AS (
   SELECT status,bytes,measured_finished_at,next_scan_at<>'infinity'::timestamptz AS scheduled,
    bytes IS NOT NULL AND(status<>'complete' OR measured_generation IS DISTINCT FROM generation
     OR measured_finished_at IS NULL OR measured_finished_at<$1::timestamptz-interval '20 minutes') AS stale
   FROM video_storage_usage
  ) SELECT
   count(*) FILTER(WHERE scheduled)::text AS tracked_assets,
   count(*) FILTER(WHERE scheduled AND bytes IS NOT NULL)::text AS measured_assets,
   count(*) FILTER(WHERE scheduled AND bytes IS NULL)::text AS unknown_assets,
   count(*) FILTER(WHERE scheduled AND bytes IS NOT NULL AND NOT stale)::text AS fresh_assets,
   count(*) FILTER(WHERE scheduled AND stale)::text AS stale_assets,
   count(*) FILTER(WHERE scheduled AND status IN('partial','error'))::text AS error_assets,
   count(*) FILTER(WHERE NOT scheduled)::text AS inactive_records,
   sum(bytes) FILTER(WHERE scheduled)::text AS known_bytes,
   sum(bytes) FILTER(WHERE scheduled AND bytes IS NOT NULL AND NOT stale)::text AS fresh_bytes,
   CASE WHEN min(measured_finished_at) FILTER(WHERE scheduled AND bytes IS NOT NULL) IS NOT NULL THEN
    GREATEST(0,extract(epoch FROM($1-min(measured_finished_at) FILTER(WHERE scheduled AND bytes IS NOT NULL))))::float8 END AS oldest_measurement_seconds,
   count(*) FILTER(WHERE scheduled AND status='pending')::text AS pending,
   count(*) FILTER(WHERE scheduled AND status='scanning')::text AS scanning,
   count(*) FILTER(WHERE scheduled AND status='complete')::text AS complete,
   count(*) FILTER(WHERE scheduled AND status='partial')::text AS partial,
   count(*) FILTER(WHERE scheduled AND status='error')::text AS error
   FROM inventory`,
      [instant],
    );
    await db.query("RELEASE SAVEPOINT storage_observation");
    const { pending, scanning, complete, partial, error, ...coverage } =
      rows[0];
    return {
      collection_status: "complete",
      scope: "scheduled_asset_inventory",
      ...coverage,
      statuses: { pending, scanning, complete, partial, error },
    };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT storage_observation");
    await db.query("RELEASE SAVEPOINT storage_observation");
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
