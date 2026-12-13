import type { ViewProjection } from "../../../../../packages/data/src/types.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { updateDataProjection } from "./views.js";
import {
  exportDaysForChange,
  invalidateViewExportDays,
  type ExportDayInvalidation,
} from "./export-state.js";

/** Bounded, lock-aware maintenance; the clock is shared across all statements in one tick. */
export async function maintainData({
  now = Date.now(),
  limit = 25,
}: { now?: number; limit?: number } = {}) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error("Invalid analytics maintenance bounds");
  return transaction(async (db) => {
    const exportChanges: ExportDayInvalidation[] = [];
    const repair = async (
      rows: Array<{
        id: string;
        tenant_id: string;
        projection: ViewProjection;
      }>,
    ) => {
      for (const row of rows) {
        const projection = await updateDataProjection(db, row.id);
        for (const date of exportDaysForChange(row.projection, projection))
          exportChanges.push({ tenantId: row.tenant_id, date });
      }
    };
    // OFFSET 0 keeps the event-existence probe correlated: filter repair
    // candidates first rather than turning it into a healthy-history semijoin.
    const missing = await db.query(
      `SELECT v.id,v.tenant_id,v.projection FROM data_views v
      WHERE v.engagement->>'version' IS DISTINCT FROM '1'
        AND EXISTS(SELECT 1 FROM data_events e WHERE e.view_id=v.id OFFSET 0)
      ORDER BY v.created_at,v.id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    await repair(missing.rows);
    if ((missing.rowCount ?? 0) < limit) {
      const subviews = await db.query(
        `SELECT v.id,v.tenant_id,v.projection FROM data_views v
        WHERE v.subviews->>'version' IS DISTINCT FROM '1'
          AND EXISTS(SELECT 1 FROM data_events e WHERE e.view_id=v.id OFFSET 0)
        ORDER BY v.created_at,v.id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit - (missing.rowCount ?? 0)],
      );
      await repair(subviews.rows);
      const remaining =
        limit - (missing.rowCount ?? 0) - (subviews.rowCount ?? 0);
      if (remaining > 0) {
        // A separate repair-status lookup skips healthy monitoring. Distinct
        // view IDs keep repeated events from spending the bounded view budget.
        // Completed engagement repairs also repaired their monitoring, so they
        // cannot be selected twice. Lock order remains view before event update.
        const monitoring = await db.query(
          `SELECT v.id,v.tenant_id,v.projection FROM
          (SELECT DISTINCT view_id FROM data_events WHERE (monitor IS NULL OR monitor->>'version' IS DISTINCT FROM '2')=true ORDER BY view_id OFFSET 0) m
          JOIN data_views v ON v.id=m.view_id
          ORDER BY v.id LIMIT $1 FOR UPDATE OF v SKIP LOCKED`,
          [remaining],
        );
        await repair(monitoring.rows);
      }
    }
    const finalized = await db.query(
      `WITH quiet AS (
      SELECT id FROM data_views WHERE finalized_at IS NULL AND last_received_at<=$1
      ORDER BY last_received_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
    ) UPDATE data_views v SET finalized_at=v.last_received_at+interval '60 seconds',
      correction_deadline_at=v.last_received_at+interval '61 minutes'
      FROM quiet WHERE v.id=quiet.id RETURNING v.tenant_id,v.projection`,
      [new Date(now - 60_000), limit],
    );
    for (const row of finalized.rows)
      for (const date of exportDaysForChange(null, row.projection))
        exportChanges.push({ tenantId: row.tenant_id, date });
    await invalidateViewExportDays(db, exportChanges);
    const cutoff = new Date(Math.max(0, now - 30 * 86_400_000));
    const purged = await db.query(
      `WITH expired AS (
      SELECT id FROM data_views WHERE created_at<$1 ORDER BY created_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
    ) DELETE FROM data_views v USING expired WHERE v.id=expired.id`,
      [cutoff, limit],
    );
    const budgets = await db.query(
      `WITH expired AS (
      SELECT tenant_id,day FROM data_ingest_budgets WHERE day<$1::date
      ORDER BY day,tenant_id LIMIT $2 FOR UPDATE SKIP LOCKED
    ) DELETE FROM data_ingest_budgets b USING expired WHERE b.tenant_id=expired.tenant_id AND b.day=expired.day`,
      [cutoff.toISOString().slice(0, 10), limit],
    );
    return {
      finalizedViews: finalized.rowCount ?? 0,
      purgedViews: purged.rowCount ?? 0,
      purgedBudgets: budgets.rowCount ?? 0,
    };
  });
}
