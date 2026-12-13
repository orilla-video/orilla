import type { PoolClient } from "pg";
import { apiError } from "../../shared/auth.js";

export const ALERT_UNIQUE_VIEW_LIMIT = 100_000;

/** Internal IDs stay in database; public statistics expose counts and cohort policy only. */
export async function addPendingPopulation(
  db: PoolClient,
  tenant: string,
  rule: string,
  views: string[],
) {
  await db.query(
    `INSERT INTO data_alert_pending_views(rule_id,tenant_id,view_id)
    SELECT $1,$2,unnest($3::uuid[]) ON CONFLICT DO NOTHING`,
    [rule, tenant, views],
  );
  const count = (
    await db.query(
      "SELECT count(*)::int AS n FROM data_alert_pending_views WHERE rule_id=$1 AND tenant_id=$2",
      [rule, tenant],
    )
  ).rows[0].n;
  if (count > ALERT_UNIQUE_VIEW_LIMIT)
    throw apiError(
      429,
      "population_count_limit",
      "Alert cohort exceeds 100000 unique views; narrow its filters.",
    );
}
export async function addIncidentPopulation(
  db: PoolClient,
  tenant: string,
  rule: string,
  views: string[],
) {
  const incident = (
    await db.query(
      "SELECT id FROM data_incidents WHERE rule_id=$1 AND tenant_id=$2 AND status='open'",
      [rule, tenant],
    )
  ).rows[0];
  if (!incident) return;
  await db.query(
    `INSERT INTO data_incident_views(incident_id,tenant_id,view_id)
    SELECT $1,$2,unnest($3::uuid[]) ON CONFLICT DO NOTHING`,
    [incident.id, tenant, views],
  );
  const count = (
    await db.query(
      "SELECT count(*)::int AS n FROM data_incident_views WHERE incident_id=$1 AND tenant_id=$2",
      [incident.id, tenant],
    )
  ).rows[0].n;
  if (count > ALERT_UNIQUE_VIEW_LIMIT)
    throw apiError(
      429,
      "population_count_limit",
      "Incident cohort exceeds 100000 unique views; edit the rule to narrow its filters.",
    );
  await db.query(
    "UPDATE data_incidents SET observed_views=$3 WHERE id=$1 AND tenant_id=$2",
    [incident.id, tenant, count],
  );
}
