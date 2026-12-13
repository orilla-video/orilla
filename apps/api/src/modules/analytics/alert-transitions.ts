import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type {
  AlertSample,
  ThresholdConfig,
  ThresholdTransition,
} from "../../../../../packages/data/src/alert-threshold.js";
import type {
  FailureCounts,
  FailureScope,
} from "../../../../../packages/data/src/alert-anomaly.js";
import { queueIncidentChannels } from "./notification-outbox.js";

export interface AlertRuleConfiguration extends ThresholdConfig {
  name: string;
  filters: string[];
  webhook_endpoint_ids: string[];
}
export interface AlertTransitionInput {
  tenantId: string;
  ruleId: string;
  ruleVersion: number;
  configuration: AlertRuleConfiguration | AnomalyIncidentConfiguration;
  transition: ThresholdTransition;
  sample: AlertSample;
  processedAt: number;
  kind?: "threshold" | "anomaly";
  evidence?: Record<string, unknown>;
}
export interface AnomalyIncidentConfiguration {
  name: string;
  metric: "failure_rate";
  threshold: number;
  severity: "warning" | "alert";
  algorithm: "orilla.failure-buckets.v1";
  scope: FailureScope;
  title: string | null;
  baseline: FailureCounts;
  webhook_endpoint_ids: string[];
}

/** Caller holds the rule lock. The caller's transaction owns incident + outbox. */
export async function recordAlertTransition(
  db: PoolClient,
  input: AlertTransitionInput,
): Promise<string | null> {
  const {
    tenantId,
    ruleId,
    ruleVersion,
    configuration,
    transition,
    sample,
    processedAt,
  } = input;
  let incidentId: string;
  if (transition.type === "opened") {
    const created = await db.query(
      `INSERT INTO data_incidents(
      id,tenant_id,rule_id,rule_version,kind,status,severity,configuration,measurement,threshold,
      started_at,detected_at,value_on_open,current_value,peak_value,sample,evidence)
      VALUES($1,$2,$3,$4,$14,'open',$5,$6,$7,$8,$9,$10,$11,$11,$12,$13,$15)
      ON CONFLICT(tenant_id,rule_id) WHERE status='open' DO NOTHING RETURNING id`,
      [
        randomUUID(),
        tenantId,
        ruleId,
        ruleVersion,
        configuration.severity,
        JSON.stringify(configuration),
        configuration.metric,
        configuration.threshold,
        new Date(transition.startedAt),
        new Date(processedAt),
        transition.value,
        transition.peakValue,
        JSON.stringify(sample),
        input.kind ?? "threshold",
        JSON.stringify(input.evidence ?? {}),
      ],
    );
    if (!created.rowCount) return null;
    incidentId = created.rows[0].id;
    if ((input.kind ?? "threshold") === "threshold") {
      await db.query(
        `INSERT INTO data_incident_views(incident_id,tenant_id,view_id)
        SELECT $1,tenant_id,view_id FROM data_alert_pending_views WHERE rule_id=$2 AND tenant_id=$3`,
        [incidentId, ruleId, tenantId],
      );
      await db.query(
        "UPDATE data_incidents SET observed_views=(SELECT count(*) FROM data_incident_views WHERE incident_id=$1),observed_views_on_open=(SELECT count(*) FROM data_incident_views WHERE incident_id=$1) WHERE id=$1",
        [incidentId],
      );
      await db.query(
        "DELETE FROM data_alert_pending_views WHERE rule_id=$1 AND tenant_id=$2",
        [ruleId, tenantId],
      );
    } else {
      await db.query(
        "UPDATE data_incidents SET observed_views=$2,observed_views_on_open=$2,known_failed_views=$3 WHERE id=$1",
        [incidentId, input.evidence?.views ?? 0, input.evidence?.failures ?? 0],
      );
    }
  } else {
    const closed = await db.query(
      `UPDATE data_incidents SET status='closed',resolved_at=$3,closed_at=$4,
      value_on_close=$5,current_value=$5,peak_value=$6,sample=$7,resolution_reason='recovered',evidence=COALESCE($8::jsonb,evidence)
      WHERE tenant_id=$1 AND rule_id=$2 AND status='open' RETURNING id`,
      [
        tenantId,
        ruleId,
        new Date(transition.resolvedAt!),
        new Date(processedAt),
        transition.value,
        transition.peakValue,
        JSON.stringify(sample),
        input.evidence ? JSON.stringify(input.evidence) : null,
      ],
    );
    if (!closed.rowCount) return null;
    incidentId = closed.rows[0].id;
  }
  await queueAlertTransition(
    db,
    tenantId,
    incidentId,
    transition.type,
    processedAt,
  );
  return incidentId;
}

export async function closeAlertIncident(
  db: PoolClient,
  tenantId: string,
  ruleId: string,
  now: number,
  reason: "rule_edited" | "rule_disabled" | "rule_deleted" | "inactive",
  status: "closed" | "expired" = "closed",
) {
  const closed = await db.query(
    `UPDATE data_incidents SET status=$3,resolved_at=$4,closed_at=$4,
    resolution_reason=$5,value_on_close=NULL WHERE tenant_id=$1 AND rule_id=$2 AND status='open' RETURNING id`,
    [tenantId, ruleId, status, new Date(now), reason],
  );
  if (!closed.rowCount) return null;
  await queueAlertTransition(db, tenantId, closed.rows[0].id, status, now);
  return closed.rows[0].id as string;
}

/** Owned Data events opt in to destinations; never broadcast to all Video endpoints. */
async function queueAlertTransition(
  db: PoolClient,
  tenantId: string,
  incidentId: string,
  kind: "opened" | "closed" | "expired",
  processedAt: number,
) {
  const incident = (
    await db.query(
      "SELECT * FROM data_incidents WHERE id=$1 AND tenant_id=$2",
      [incidentId, tenantId],
    )
  ).rows[0];
  const configuration = incident.configuration as
    | AlertRuleConfiguration
    | AnomalyIncidentConfiguration;
  const eventId = randomUUID(),
    transitionId = randomUUID();
  const eventType = `data.incident.${kind}`;
  const payload = {
    id: eventId,
    type: eventType,
    created_at: new Date(processedAt).toISOString(),
    environment: { id: tenantId },
    object: { type: "data_incident", id: incidentId },
    data: {
      id: incidentId,
      rule_id: incident.rule_id,
      rule_version: incident.rule_version,
      kind: incident.kind,
      status: incident.status,
      severity: incident.severity,
      name: configuration.name,
      measurement: incident.measurement,
      threshold: incident.threshold,
      measured_value: incident.current_value,
      started_at: incident.started_at.toISOString(),
      detected_at: incident.detected_at.toISOString(),
      resolved_at: incident.resolved_at?.toISOString() ?? null,
      resolution_reason: incident.resolution_reason,
    },
  };
  await db.query(
    "INSERT INTO webhook_events(id,tenant_id,type,payload,created_at) VALUES($1,$2,$3,$4,$5)",
    [
      eventId,
      tenantId,
      eventType,
      JSON.stringify(payload),
      new Date(processedAt),
    ],
  );
  await db.query(
    `INSERT INTO data_incident_transitions(id,incident_id,tenant_id,kind,event_id,occurred_at)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [transitionId, incidentId, tenantId, kind, eventId, new Date(processedAt)],
  );
  // Revalidate environment and enabled state at queue time, including corrupt/legacy configurations.
  const deliveries = await db.query(
    `INSERT INTO webhook_deliveries(event_id,endpoint_id)
    SELECT $1,id FROM webhook_endpoints WHERE tenant_id=$2 AND enabled AND id=ANY($3::text[])
    ON CONFLICT(event_id,endpoint_id) DO NOTHING RETURNING id,endpoint_id`,
    [eventId, tenantId, configuration.webhook_endpoint_ids],
  );
  for (const delivery of deliveries.rows)
    await db.query(
      "INSERT INTO data_incident_notifications(transition_id,endpoint_id,delivery_id) VALUES($1,$2,$3)",
      [transitionId, delivery.endpoint_id, delivery.id],
    );
  await queueIncidentChannels(
    db,
    tenantId,
    incidentId,
    transitionId,
    kind,
    incident.kind,
  );
}
