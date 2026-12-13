import { randomUUID } from "node:crypto";
import { transaction } from "../infrastructure/db.js";
import { config } from "../infrastructure/config.js";
import { openNotificationDestination } from "./notification-channel-secrets.js";
import {
  sendIncidentNotification,
  NotificationDeliveryError,
  type IncidentNotificationSender,
} from "./notification-transport.js";
/** At least once. An expired ACK/lease can duplicate a send; token fences its result. */
export async function dispatchIncidentNotification(
  send: IncidentNotificationSender = sendIncidentNotification,
): Promise<boolean> {
  if (!config.notificationEncryptionKey) return false;
  const lease = randomUUID(),
    claim = await transaction(async (db) => {
      const row = (
        await db.query(
          `SELECT d.*,s.tenant_id,s.channel_id,s.type,s.destination_ciphertext,e.payload
   FROM data_channel_deliveries d JOIN data_incident_channel_subscriptions s ON s.id=d.subscription_id
   JOIN data_notification_channels c ON c.id=s.channel_id AND c.tenant_id=s.tenant_id
   JOIN data_incident_transitions t ON t.id=d.transition_id AND t.tenant_id=s.tenant_id AND t.incident_id=s.incident_id
   JOIN webhook_events e ON e.id=t.event_id AND e.tenant_id=s.tenant_id
   WHERE d.delivered_at IS NULL AND d.cancelled_at IS NULL AND d.attempts<12 AND d.next_attempt_at<=now()
    AND (d.lease_until IS NULL OR d.lease_until<now()) AND c.enabled AND c.deleted_at IS NULL
    AND (s.type<>'email' OR $1) AND NOT EXISTS(SELECT 1 FROM data_channel_deliveries earlier
      WHERE earlier.subscription_id=d.subscription_id AND earlier.id<d.id AND earlier.delivered_at IS NULL AND earlier.cancelled_at IS NULL
       AND (earlier.attempts<12 OR earlier.lease_until>now()))
   ORDER BY d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1`,
          [Boolean(config.smtp)],
        )
      ).rows[0];
      if (!row) return null;
      await db.query(
        `UPDATE data_channel_deliveries SET lease_id=$2,lease_until=now()+interval '60 seconds',attempts=attempts+1,last_attempt_at=now(),last_status=NULL,last_error='delivery_outcome_unknown' WHERE id=$1`,
        [row.id, lease],
      );
      return { ...row, attempts: row.attempts + 1 };
    });
  if (!claim) return false;
  let status: number | null = null,
    error: string | null = null;
  try {
    const destination = openNotificationDestination(
      claim.tenant_id,
      claim.channel_id,
      claim.type,
      claim.destination_ciphertext,
    );
    status = (
      await send({
        channelId: claim.channel_id,
        type: claim.type,
        destination,
        event: claim.payload,
      })
    ).status;
  } catch (e) {
    error = e instanceof NotificationDeliveryError ? e.code : "delivery_failed";
    if (e instanceof NotificationDeliveryError) status = e.status;
  }
  await transaction(async (db) => {
    await db.query(
      `UPDATE data_channel_deliveries SET lease_id=NULL,lease_until=NULL,last_status=$3,last_error=$4,
  delivered_at=CASE WHEN $4::text IS NULL THEN now() ELSE NULL END,next_attempt_at=now()+make_interval(secs=>$5)
  WHERE id=$1 AND lease_id=$2`,
      [claim.id, lease, status, error, Math.min(3600, 5 * 2 ** claim.attempts)],
    );
  });
  return true;
}
export function startIncidentNotificationDispatcher() {
  let stopped = false,
    running: Promise<unknown> | null = null;
  const tick = () => {
    if (stopped || running) return;
    running = Promise.allSettled(
      Array.from({ length: 4 }, () => dispatchIncidentNotification()),
    )
      .then((results) => {
        if (results.some((r) => r.status === "rejected"))
          console.error("Incident notification dispatch will retry.");
      })
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, 2000);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
