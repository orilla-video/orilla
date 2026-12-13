import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { projectView } from "../../../../../packages/data/src/projection.js";
import { projectSubviews } from "../../../../../packages/data/src/subviews.js";
import { storeSubviews } from "./subview-storage.js";
import { projectEngagement } from "../../../../../packages/data/src/engagement.js";
import { DATA_LIMITS } from "../../../../../packages/data/src/types.js";
import { apiError } from "../../shared/auth.js";
import type {
  DataRecord,
  MuxEvent,
  MonitorPoint,
} from "../../../../../packages/data/src/types.js";

/** Call in sorted SDK-view order inside the same ingestion transaction. */
export async function lockDataView(
  db: PoolClient,
  tenant: string,
  sdkViewId: string,
  time: number,
) {
  await db.query(
    `INSERT INTO data_views(id,tenant_id,sdk_view_id,first_event_at,last_event_at,last_received_at)
    VALUES($1,$2,$3,$4,$4,$4) ON CONFLICT(tenant_id,sdk_view_id) DO NOTHING`,
    [randomUUID(), tenant, sdkViewId, new Date(time)],
  );
  return (
    await db.query(
      "SELECT * FROM data_views WHERE tenant_id=$1 AND sdk_view_id=$2 FOR UPDATE",
      [tenant, sdkViewId],
    )
  ).rows[0];
}

export async function updateDataProjection(db: PoolClient, viewId: string) {
  const rows = await db.query(
    "SELECT payload,occurred_at,received_at,selected_schema_version FROM data_events WHERE view_id=$1 ORDER BY sequence",
    [viewId],
  );
  const records: DataRecord[] = rows.rows.map((row) => ({
    event: row.payload as MuxEvent,
    occurredAt: row.occurred_at.getTime(),
    receivedAt: row.received_at.getTime(),
    selectedSchemaVersion: row.selected_schema_version,
  }));
  const points: Array<{ sequence: number; state: MonitorPoint }> = [];
  const projection = projectView(records, (point) =>
    points.push({ sequence: point.sequence, state: point }),
  );
  const engagement = projectEngagement(records),
    rangeBytes = records.reduce(
      (sum, { event }) =>
        sum +
        (typeof event.video_playback_range === "string"
          ? Buffer.byteLength(event.video_playback_range)
          : 0),
      0,
    );
  if (rangeBytes > DATA_LIMITS.viewPlaybackRangeBytes)
    throw apiError(
      413,
      "view_range_limit",
      "Analytics view playback-range budget reached.",
    );
  await db.query(
    `UPDATE data_events e SET monitor=p.state FROM jsonb_to_recordset($2::jsonb) AS p(sequence integer,state jsonb)
    WHERE e.view_id=$1 AND e.sequence=p.sequence AND e.monitor IS DISTINCT FROM p.state`,
    [viewId, JSON.stringify(points)],
  );
  const subviews = await storeSubviews(db, viewId, projectSubviews(records));
  const minimum = Math.min(...records.map((record) => record.occurredAt)),
    maximum = Math.max(...records.map((record) => record.occurredAt));
  await db.query(
    `UPDATE data_views SET projection=$2,event_count=$3,first_event_at=$4,last_event_at=$5,last_received_at=$6,engagement=$7,range_bytes=$8,subviews=$9 WHERE id=$1`,
    [
      viewId,
      JSON.stringify(projection),
      projection.sequence.received,
      new Date(minimum),
      new Date(maximum),
      new Date(projection.lastReceivedAt),
      JSON.stringify(engagement),
      rangeBytes,
      JSON.stringify(subviews),
    ],
  );
  return projection;
}
