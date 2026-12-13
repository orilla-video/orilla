import type { FastifyInstance } from "fastify";
import type { PoolClient, QueryResultRow } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import { alertResourceId } from "./alert-rules.js";

const populationSemantics =
  "unique eligible monitored views observed during violating samples; anomalous completed buckets for the owned detector; not inferred causal damage";
function numeric(value: unknown) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw apiError(
      409,
      "numeric_range",
      "This count exceeds the supported exact numeric response range.",
    );
  return number;
}
function parseQuery(url: string, related: boolean) {
  const params = new URL(url, "http://local").searchParams;
  const allowed = [
    "page",
    "limit",
    "order_by",
    "order_direction",
    ...(related ? [] : ["status", "severity"]),
  ];
  for (const key of params.keys())
    if (!allowed.includes(key) || params.getAll(key).length !== 1)
      throw apiError(
        400,
        "invalid_parameters",
        "Unsupported incident query option.",
      );
  const integer = (key: string, fallback: number, max: number) => {
    const value = params.get(key);
    if (value === null) return fallback;
    if (!/^[1-9]\d*$/.test(value) || Number(value) > max)
      throw apiError(400, "invalid_parameters", "Invalid incident pagination.");
    return Number(value);
  };
  const page = integer("page", 1, 1_000_000),
    limit = integer("limit", 25, 100);
  const orders: Record<string, string> = {
    value: "r.current_value",
    views: "r.observed_views",
    field: "r.configuration->>'name'",
  };
  const order = params.get("order_by"),
    direction = params.get("order_direction") ?? "desc";
  const status = params.get("status"),
    severity = params.get("severity");
  if (
    (order !== null && !Object.hasOwn(orders, order)) ||
    !["asc", "desc"].includes(direction) ||
    (status !== null && !["open", "closed", "expired"].includes(status)) ||
    (severity !== null && !["warning", "alert"].includes(severity))
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid incident sort, status or severity. Negative impact is not implemented.",
    );
  return {
    page,
    limit,
    offset: (page - 1) * limit,
    status,
    severity,
    order: `${order === null ? "r.started_at" : orders[order]} ${direction.toUpperCase()} NULLS LAST,r.id ${direction.toUpperCase()}`,
  };
}
async function findIncident(db: PoolClient, tenant: string, id: string) {
  const row = (
    await db.query(
      "SELECT * FROM data_incidents WHERE tenant_id=$1 AND id=$2",
      [tenant, alertResourceId(id)],
    )
  ).rows[0];
  if (!row) throw apiError(404, "not_found", "Incident not found.");
  return row;
}
function frame(start: Date | null, end: Date | null, now: number) {
  return start === null
    ? []
    : [
        Math.floor(start.getTime() / 1000),
        Math.ceil((end?.getTime() ?? now) / 1000),
      ];
}
async function presentIncident(
  db: PoolClient,
  row: QueryResultRow,
  now: number,
) {
  const direct = (
    await db.query(
      `SELECT d.*,s.channel_id,s.channel_version,s.name,s.type,c.enabled,c.deleted_at,t.kind AS transition,t.event_id
    FROM data_channel_deliveries d JOIN data_incident_channel_subscriptions s ON s.id=d.subscription_id
    JOIN data_notification_channels c ON c.id=s.channel_id AND c.tenant_id=s.tenant_id
    JOIN data_incident_transitions t ON t.id=d.transition_id AND t.tenant_id=s.tenant_id AND t.incident_id=s.incident_id
    WHERE s.tenant_id=$1 AND s.incident_id=$2 ORDER BY d.id`,
      [row.tenant_id, row.id],
    )
  ).rows.map((n) => ({
    id: numeric(n.id),
    channel_id: n.channel_id,
    channel_version: n.channel_version,
    name: n.name,
    type: n.type,
    event_id: n.event_id,
    transition: n.transition,
    queued_at: n.created_at.toISOString(),
    last_attempt_at: n.last_attempt_at?.toISOString() ?? null,
    delivered_at: n.delivered_at?.toISOString() ?? null,
    attempts: n.attempts,
    last_status: n.last_status,
    last_error: n.last_error,
    status: n.delivered_at
      ? "delivered"
      : n.last_error === "delivery_outcome_unknown"
        ? "indeterminate"
        : n.cancelled_at || n.deleted_at
          ? "cancelled"
          : n.attempts >= 12
            ? "failed"
            : !n.enabled
              ? "paused"
              : n.attempts > 0
                ? "retrying"
                : "queued",
  }));
  const notifications = (
    await db.query(
      `SELECT n.*,t.kind AS transition,t.event_id,w.enabled,
    d.id AS current_delivery,d.attempts AS current_attempts FROM data_incident_notifications n JOIN data_incident_transitions t ON t.id=n.transition_id
    LEFT JOIN webhook_deliveries d ON d.id=n.delivery_id LEFT JOIN webhook_endpoints w ON w.id=d.endpoint_id
    WHERE t.tenant_id=$1 AND t.incident_id=$2 ORDER BY n.queued_at,n.id`,
      [row.tenant_id, row.id],
    )
  ).rows.map((n) => ({
    id: numeric(n.id),
    endpoint_id: n.endpoint_id,
    event_id: n.event_id,
    transition: n.transition,
    queued_at: n.queued_at.toISOString(),
    last_attempt_at: n.last_attempt_at?.toISOString() ?? null,
    delivered_at: n.delivered_at?.toISOString() ?? null,
    attempts: n.attempts,
    last_status: n.last_status,
    last_error: n.last_error,
    status: n.delivered_at
      ? "delivered"
      : n.last_error === "delivery_outcome_unknown"
        ? "indeterminate"
        : n.current_delivery === null
          ? "cancelled"
          : !n.enabled
            ? "paused"
            : n.current_attempts >= 12
              ? "failed"
              : n.attempts > 0
                ? "retrying"
                : "queued",
  }));
  const config = row.configuration;
  const views = numeric(row.observed_views),
    openingViews = numeric(row.observed_views_on_open);
  const sampleSize = row.sample.populationSize;
  if (!Number.isSafeInteger(sampleSize) || sampleSize < 0)
    throw apiError(
      409,
      "incomplete_evidence",
      "Incident sampling evidence is incomplete.",
    );
  const rate = (count: number, end: number) =>
    (count * 3_600_000) / Math.max(5000, end - row.started_at.getTime());
  return {
    id: row.id,
    affected_views: views,
    affected_views_per_hour: rate(views, row.closed_at?.getTime() ?? now),
    affected_views_per_hour_on_open: rate(
      openingViews,
      row.detected_at.getTime(),
    ),
    breakdowns:
      row.kind === "anomaly" && config.scope === "title"
        ? [{ id: "video_title", name: "video_title", value: config.title }]
        : (config.filters ?? []).map((filter: string, index: number) => ({
            id: `${row.rule_id}:${index}`,
            name: filter.slice(0, filter.indexOf(":")),
            value: filter.slice(filter.indexOf(":") + 1),
          })),
    description: config.name,
    error_description: "",
    impact: `${views} unique views observed during the breach.`,
    incident_key: `${row.rule_id}:${row.rule_version}`,
    measured_value: row.current_value,
    measured_value_on_close: row.value_on_close,
    measurement: row.measurement,
    notification_rules: config.webhook_endpoint_ids.map((id: string) => ({
      id,
      action: "webhook",
      property_id: row.tenant_id,
      status: "configured_on_open",
      rules: [{ id: "metric", name: "metric", value: row.measurement }],
    })),
    notifications: notifications
      .filter((n) => n.last_attempt_at !== null)
      .map((n) => ({
        id: n.id,
        queued_at: n.queued_at,
        attempted_at: n.last_attempt_at,
      })),
    resolved_at: row.resolved_at?.toISOString() ?? null,
    sample_size: sampleSize,
    sample_size_unit: "views",
    severity: row.severity,
    started_at: row.started_at.toISOString(),
    status: row.status,
    threshold: row.threshold,
    orilla: {
      kind: row.kind,
      rule_id: row.rule_id,
      rule_version: row.rule_version,
      detected_at: row.detected_at.toISOString(),
      closed_at: row.closed_at?.toISOString() ?? null,
      resolution_reason: row.resolution_reason,
      peak_value: row.peak_value,
      configuration: config,
      sample: row.sample,
      evidence: row.evidence,
      notifications,
      channel_notifications: direct,
      population_semantics: populationSemantics,
      known_failed_views:
        row.known_failed_views === null
          ? null
          : numeric(row.known_failed_views),
      rate_duration_floor_seconds: 5,
      related_semantics: "same owned rule/stream within this environment",
    },
  };
}
export async function dataIncidentRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    const base = prefix + "/incidents";
    const list = async (url: string, tenant: string, relatedId?: string) =>
      transaction(async (db) => {
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await db.query("SET LOCAL statement_timeout='5000ms'");
        const now = Date.now(),
          q = parseQuery(url, relatedId !== undefined),
          values: unknown[] = [tenant],
          where = ["r.tenant_id=$1"];
        if (relatedId) {
          const incident = await findIncident(db, tenant, relatedId);
          values.push(incident.rule_id, incident.id);
          where.push("r.rule_id=$2", "r.id<>$3");
        }
        for (const key of ["status", "severity"] as const)
          if (q[key] !== null) {
            values.push(q[key]);
            where.push(`r.${key}=$${values.length}`);
          }
        const clause = where.join(" AND ");
        const stats = (
          await db.query(
            `SELECT count(*) AS n,min(r.started_at) AS start,
        max(COALESCE(r.closed_at,$${values.length + 1}::timestamptz)) AS end FROM data_incidents r WHERE ${clause}`,
            [...values, new Date(now)],
          )
        ).rows[0];
        const page = (
          await db.query(
            `SELECT r.* FROM data_incidents r WHERE ${clause} ORDER BY ${q.order}
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
            [...values, q.limit, q.offset],
          )
        ).rows;
        const data = [];
        for (const row of page) data.push(await presentIncident(db, row, now));
        return {
          data,
          total_row_count: numeric(stats.n),
          timeframe: frame(stats.start, stats.end, now),
        };
      });
    app.get(base, (req) => list(req.url, req.tenantId));
    app.get<{ Params: { id: string } }>(base + "/:id/related", (req) =>
      list(req.url, req.tenantId, req.params.id),
    );
    app.get<{ Params: { id: string } }>(base + "/:id", (req) =>
      transaction(async (db) => {
        if (new URL(req.url, "http://local").searchParams.size)
          throw apiError(
            400,
            "invalid_parameters",
            "Incident detail accepts no query options.",
          );
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await db.query("SET LOCAL statement_timeout='5000ms'");
        const now = Date.now(),
          row = await findIncident(db, req.tenantId, req.params.id);
        return {
          data: await presentIncident(db, row, now),
          total_row_count: 1,
          timeframe: frame(row.started_at, row.closed_at, now),
        };
      }),
    );
  }
}
