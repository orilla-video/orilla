import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ViewProjection } from "../../../../../packages/data/src/types.js";
import {
  utcExportWindow,
  viewExportDate,
} from "../../../../../packages/data/src/view-export-csv.js";

export interface ExportDayInvalidation {
  tenantId: string;
  date: string;
}

export function exportDaysForChange(
  previous: ViewProjection | null,
  next: ViewProjection | null,
): string[] {
  return [
    ...new Set(
      [previous, next].flatMap((view) =>
        view?.attempted ? [viewExportDate(view)] : [],
      ),
    ),
  ].sort();
}

/** Caller owns the view transaction. Batch all affected days so concurrent ingestion locks them consistently. */
export async function invalidateViewExportDays(
  db: PoolClient,
  changes: readonly ExportDayInvalidation[],
): Promise<void> {
  const unique = new Map<string, ExportDayInvalidation>();
  for (const change of changes) {
    utcExportWindow(change.date);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        change.tenantId,
      )
    )
      throw new Error("Invalid export environment");
    unique.set(change.tenantId.toLowerCase() + "/" + change.date, {
      tenantId: change.tenantId.toLowerCase(),
      date: change.date,
    });
  }
  for (const [, change] of [...unique].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    await db.query(
      `INSERT INTO data_view_exports(id,tenant_id,export_date)
      SELECT $1::uuid,$2::uuid,$3::date
      WHERE $3::date BETWEEN (transaction_timestamp() AT TIME ZONE 'UTC')::date-7 AND (transaction_timestamp() AT TIME ZONE 'UTC')::date+1
      ON CONFLICT(tenant_id,export_date) DO UPDATE SET
        requested_generation=data_view_exports.requested_generation+1,
        status=CASE WHEN data_view_exports.processing_token IS NULL THEN 'pending' ELSE 'preparing' END,
        queued_generation=NULL,dispatched_at=NULL,next_attempt_at=now(),error_code=NULL,attempts=0,updated_at=now()`,
      [randomUUID(), change.tenantId, change.date],
    );
  }
}
