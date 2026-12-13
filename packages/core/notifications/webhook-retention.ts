import type { PoolClient } from "pg";
import { config } from "../infrastructure/config.js";

type Database = Pick<PoolClient, "query">;
/** Must run in the caller's transaction. Parent locks protect claims, replay and FK inserts. */
export async function pruneWebhookHistory(
  db: Database,
  {
    now = Date.now(),
    retentionDays = config.webhookHistoryRetentionDays,
    limit = 100,
  }: { now?: number; retentionDays?: number; limit?: number } = {},
) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isFinite(new Date(now).getTime()) ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 0 ||
    retentionDays > 3650 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new Error("Invalid webhook history maintenance bounds.");
  if (retentionDays === 0) return { attempts: 0, deliveries: 0, events: 0 };
  const cutoff = new Date(Math.max(0, now - retentionDays * 86400000)),
    instant = new Date(now);
  await db.query("SET LOCAL statement_timeout='2000ms'");
  await db.query("SET LOCAL lock_timeout='250ms'");

  const attempts = await db.query(
    `SELECT a.id FROM webhook_deliveries d
    JOIN webhook_events e ON e.id=d.event_id JOIN webhook_attempts a ON a.delivery_id=d.id
    WHERE a.created_at<$1 AND (d.attempt_token IS NULL OR d.next_attempt_at<=$2)
      AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM data_incident_notifications n WHERE n.delivery_id=d.id)
    ORDER BY a.created_at,a.id LIMIT $3 FOR UPDATE OF d,e,a SKIP LOCKED`,
    [cutoff, instant, limit],
  );
  // A separate statement gets a fresh snapshot after the locks. It catches a
  // committed claim/replay or incident link that raced initial candidate selection.
  const purgedAttempts = await db.query(
    `DELETE FROM webhook_attempts a USING webhook_deliveries d
    WHERE a.id=ANY($1::bigint[]) AND d.id=a.delivery_id AND a.created_at<$2
      AND (d.attempt_token IS NULL OR d.next_attempt_at<=$3)
      AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=d.event_id)
      AND NOT EXISTS(SELECT 1 FROM data_incident_notifications n WHERE n.delivery_id=d.id)`,
    [attempts.rows.map((row) => row.id), cutoff, instant],
  );

  const deliveries = await db.query(
    `SELECT d.id FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id
    WHERE ((d.delivered_at IS NOT NULL AND d.delivered_at<$1)
      OR (d.delivered_at IS NULL AND d.attempts>=12 AND d.next_attempt_at<$1))
      AND (d.attempt_token IS NULL OR d.next_attempt_at<=$2)
      AND NOT EXISTS(SELECT 1 FROM webhook_attempts a WHERE a.delivery_id=d.id)
      AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=e.id)
      AND NOT EXISTS(SELECT 1 FROM data_incident_notifications n WHERE n.delivery_id=d.id)
    ORDER BY COALESCE(d.delivered_at,d.next_attempt_at),d.id LIMIT $3 FOR UPDATE OF d,e SKIP LOCKED`,
    [cutoff, instant, limit],
  );
  const purgedDeliveries = await db.query(
    `DELETE FROM webhook_deliveries d WHERE d.id=ANY($1::bigint[])
    AND ((d.delivered_at IS NOT NULL AND d.delivered_at<$2)
      OR (d.delivered_at IS NULL AND d.attempts>=12 AND d.next_attempt_at<$2))
    AND (d.attempt_token IS NULL OR d.next_attempt_at<=$3)
    AND NOT EXISTS(SELECT 1 FROM webhook_attempts a WHERE a.delivery_id=d.id)
    AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=d.event_id)
    AND NOT EXISTS(SELECT 1 FROM data_incident_notifications n WHERE n.delivery_id=d.id)`,
    [deliveries.rows.map((row) => row.id), cutoff, instant],
  );

  const events = await db.query(
    `SELECT e.id FROM webhook_events e WHERE e.created_at<$1
    AND NOT EXISTS(SELECT 1 FROM webhook_deliveries d WHERE d.event_id=e.id)
    AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=e.id)
    ORDER BY e.created_at,e.id LIMIT $2 FOR UPDATE OF e SKIP LOCKED`,
    [cutoff, limit],
  );
  const purgedEvents = await db.query(
    `DELETE FROM webhook_events e WHERE e.id=ANY($1::uuid[]) AND e.created_at<$2
    AND NOT EXISTS(SELECT 1 FROM webhook_deliveries d WHERE d.event_id=e.id)
    AND NOT EXISTS(SELECT 1 FROM data_incident_transitions t WHERE t.event_id=e.id)`,
    [events.rows.map((row) => row.id), cutoff],
  );
  return {
    attempts: purgedAttempts.rowCount ?? 0,
    deliveries: purgedDeliveries.rowCount ?? 0,
    events: purgedEvents.rowCount ?? 0,
  };
}
