import type { PoolClient } from "pg";
/** Incident, subscription and outbox commit atomically with the existing event. */
export async function queueIncidentChannels(
  db: PoolClient,
  tenant: string,
  incident: string,
  transition: string,
  kind: "opened" | "closed" | "expired",
  incidentKind: "threshold" | "anomaly",
) {
  if (kind === "opened")
    await db.query(
      `INSERT INTO data_incident_channel_subscriptions(id,tenant_id,incident_id,channel_id,channel_version,name,type,destination_ciphertext)
  SELECT gen_random_uuid(),tenant_id,$2,id,version,name,type,destination_ciphertext FROM data_notification_channels
  WHERE tenant_id=$1 AND enabled AND deleted_at IS NULL AND kind IN ('all',$3) ON CONFLICT(incident_id,channel_id) DO NOTHING`,
      [tenant, incident, incidentKind],
    );
  await db.query(
    `INSERT INTO data_channel_deliveries(subscription_id,transition_id)
  SELECT s.id,$3 FROM data_incident_channel_subscriptions s JOIN data_notification_channels c ON c.id=s.channel_id AND c.tenant_id=s.tenant_id
  WHERE s.tenant_id=$1 AND s.incident_id=$2 AND c.deleted_at IS NULL
  ON CONFLICT(subscription_id,transition_id) DO NOTHING`,
    [tenant, incident, transition],
  );
}
