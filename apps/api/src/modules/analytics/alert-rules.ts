import { randomUUID, createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  thresholdConfig,
  initialThresholdState,
} from "../../../../../packages/data/src/alert-threshold.js";
import {
  initialFailureBucket,
  FAILURE_BUCKET_ALGORITHM,
} from "../../../../../packages/data/src/alert-anomaly.js";
import { apiError } from "../../shared/auth.js";
import { dataQuery } from "./query-contract.js";
import {
  closeAlertIncident,
  type AlertRuleConfiguration,
} from "./alert-transitions.js";

export function alertResourceId(id: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw apiError(404, "not_found", "Resource not found.");
  return id;
}
function noQuery(url: string) {
  if (new URL(url, "http://local").searchParams.size)
    throw apiError(
      400,
      "invalid_parameters",
      "This resource accepts no query parameters.",
    );
}
function object(input: unknown, allowed: string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid alert configuration fields.",
    );
  return input as Record<string, unknown>;
}
function version(value: unknown, allowZero = false): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < (allowZero ? 0 : 1) ||
    value > 2_147_483_646
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Provide the current configuration version.",
    );
  return value;
}
function destinationIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 10 ||
    value.some(
      (id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id),
    ) ||
    new Set(value).size !== value.length
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Select up to ten distinct webhook IDs.",
    );
  return [...value].sort();
}
async function validateDestinations(
  db: PoolClient,
  tenant: string,
  ids: string[],
) {
  const found = await db.query(
    "SELECT id FROM webhook_endpoints WHERE tenant_id=$1 AND enabled AND id=ANY($2::text[])",
    [tenant, ids],
  );
  if (found.rowCount !== ids.length)
    throw apiError(
      400,
      "invalid_parameters",
      "Selected webhooks must exist, be enabled and belong to this environment.",
    );
}
function parseRule(input: unknown, tenant: string, replacing: boolean) {
  const thresholdFields = [
    "metric",
    "direction",
    "threshold",
    "interval_seconds",
    "minimum_concurrent_viewers",
    "cooldown_seconds",
    "severity",
  ];
  const body = object(input, [
    ...thresholdFields,
    "name",
    "enabled",
    "filters",
    "webhook_endpoint_ids",
    ...(replacing ? ["version"] : ["request_id"]),
  ]);
  if (
    "request_id" in body &&
    (typeof body.request_id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        body.request_id,
      ))
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Provide a UUID creation request ID.",
    );
  if (
    typeof body.name !== "string" ||
    !body.name.trim() ||
    body.name.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(body.name)
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Provide an alert name of up to 120 characters.",
    );
  let config;
  try {
    config = thresholdConfig(
      Object.fromEntries(
        thresholdFields
          .filter((key) => key in body)
          .map((key) => [key, body[key]]),
      ),
    );
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid metric, threshold, interval, audience, cooldown or severity.",
    );
  }
  const enabled = body.enabled === undefined ? true : body.enabled;
  const filters = body.filters === undefined ? [] : body.filters;
  if (
    typeof enabled !== "boolean" ||
    !Array.isArray(filters) ||
    filters.length > 20 ||
    filters.some(
      (filter) =>
        typeof filter !== "string" ||
        filter.length > 550 ||
        filter.includes("\u0000"),
    )
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Invalid alert enabled state or filters.",
    );
  const params = new URLSearchParams();
  for (const filter of filters) params.append("filters[]", filter);
  dataQuery("/?" + params, tenant, [], "view_end", Date.now(), false);
  const configuration: AlertRuleConfiguration = {
    ...config,
    name: body.name.trim(),
    filters: [...filters],
    webhook_endpoint_ids: destinationIds(body.webhook_endpoint_ids),
  };
  return {
    configuration,
    enabled,
    requestId: body.request_id as string | undefined,
    expectedVersion: replacing ? version(body.version) : null,
  };
}
function presentRule(row: Record<string, any>) {
  return {
    id: row.id,
    version: row.version,
    configuration: row.configuration,
    enabled: row.enabled,
    state: row.state,
    last_evaluation: row.last_evaluation,
    evaluation_error: row.evaluation_error,
    next_evaluation_at: row.next_eval_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
async function getRule(
  db: PoolClient,
  tenant: string,
  id: string,
  lock = false,
) {
  const row = (
    await db.query(
      `SELECT * FROM data_alert_rules WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL ${lock ? "FOR UPDATE" : ""}`,
      [alertResourceId(id), tenant],
    )
  ).rows[0];
  if (!row) throw apiError(404, "not_found", "Alert rule not found.");
  return row;
}
async function anomalySettings(db: PoolClient, tenant: string) {
  const row = (
    await db.query("SELECT * FROM data_anomaly_settings WHERE tenant_id=$1", [
      tenant,
    ])
  ).rows[0];
  const streams = (
    await db.query(
      `SELECT id,scope,title,state,last_member_at,last_bucket_at,last_bucket,completed_buckets
    FROM data_anomaly_streams WHERE tenant_id=$1 AND active ORDER BY scope,title,id LIMIT 258`,
      [tenant],
    )
  ).rows;
  return {
    enabled: row?.enabled ?? false,
    version: row?.version ?? 0,
    algorithm: FAILURE_BUCKET_ALGORITHM,
    webhook_endpoint_ids: row?.webhook_endpoint_ids ?? [],
    evaluated_at: row?.evaluated_at?.toISOString() ?? null,
    evaluation_error: row?.evaluation_error ?? null,
    has_more: row?.has_more ?? false,
    unknown_outcomes_pending: row?.unknown_outcomes_pending ?? false,
    consumed_views: String(row?.consumed_views ?? 0),
    skipped_title_views: String(row?.skipped_title_views ?? 0),
    title_capacity_exceeded: row?.title_capacity_exceeded ?? false,
    streams: streams.slice(0, 257),
    streams_truncated: streams.length > 257,
    policies: {
      eligible:
        "finalized attempted views with known fatal outcome; unknown outcomes remain pending",
      baseline:
        "up to 20000 earlier known views consumed in the last 30 days; at least 1000 required",
      timestamps:
        "bucket timestamps record consumption, including retained backlog; not original playback time",
      channels:
        "owned signed webhooks selected explicitly; email, Slack and PagerDuty direct channels are not implemented",
    },
  };
}

export async function dataAlertRuleRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    const base = prefix + "/alert-rules";
    app.get(base + "/destinations", async (req) => {
      noQuery(req.url);
      return transaction(async (db) => {
        const rows = (
          await db.query(
            "SELECT id,address,enabled FROM webhook_endpoints WHERE tenant_id=$1 ORDER BY created_at,id",
            [req.tenantId],
          )
        ).rows;
        return {
          data: rows.map((row) => ({
            id: row.id,
            display_name: new URL(row.address).host,
            enabled: row.enabled,
          })),
        };
      });
    });
    app.get(base, async (req) => {
      noQuery(req.url);
      return transaction(async (db) => {
        const rows = (
          await db.query(
            "SELECT * FROM data_alert_rules WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at,id LIMIT 50",
            [req.tenantId],
          )
        ).rows;
        return {
          data: rows.map(presentRule),
          total_row_count: rows.length,
          timeframe: [],
        };
      });
    });
    app.get<{ Params: { id: string } }>(base + "/:id", async (req) => {
      noQuery(req.url);
      return {
        data: await transaction(async (db) =>
          presentRule(await getRule(db, req.tenantId, req.params.id)),
        ),
      };
    });
    app.post(base, async (req, reply) => {
      noQuery(req.url);
      const parsed = parseRule(req.body, req.tenantId, false);
      let replay = false;
      const result = await transaction(async (db) => {
        await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
          req.tenantId,
        ]);
        const hash = createHash("sha256")
          .update(JSON.stringify([parsed.configuration, parsed.enabled]))
          .digest("hex");
        if (parsed.requestId) {
          const existing = (
            await db.query(
              "SELECT * FROM data_alert_rules WHERE tenant_id=$1 AND creation_request_id=$2",
              [req.tenantId, parsed.requestId],
            )
          ).rows[0];
          if (existing) {
            if (existing.creation_hash !== hash)
              throw apiError(
                409,
                "request_conflict",
                "This creation request ID is already in use.",
              );
            if (existing.deleted_at)
              throw apiError(
                410,
                "request_deleted",
                "The rule from this creation request was deleted.",
              );
            replay = true;
            return presentRule(existing);
          }
        }
        const count = (
          await db.query(
            "SELECT count(*)::int AS n FROM data_alert_rules WHERE tenant_id=$1 AND deleted_at IS NULL",
            [req.tenantId],
          )
        ).rows[0].n;
        if (count >= 50)
          throw apiError(
            409,
            "rule_limit",
            "This environment already has fifty alert rules.",
          );
        await validateDestinations(
          db,
          req.tenantId,
          parsed.configuration.webhook_endpoint_ids,
        );
        const inserted = await db.query(
          "INSERT INTO data_alert_rules(id,tenant_id,configuration,enabled,state,creation_hash,creation_request_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
          [
            randomUUID(),
            req.tenantId,
            JSON.stringify(parsed.configuration),
            parsed.enabled,
            JSON.stringify(initialThresholdState()),
            hash,
            parsed.requestId ?? null,
          ],
        );
        return presentRule(inserted.rows[0]);
      });
      return reply.code(replay ? 200 : 201).send({ data: result });
    });
    app.put<{ Params: { id: string } }>(base + "/:id", async (req) => {
      noQuery(req.url);
      const parsed = parseRule(req.body, req.tenantId, true);
      return {
        data: await transaction(async (db) => {
          const row = await getRule(db, req.tenantId, req.params.id, true);
          if (row.version !== parsed.expectedVersion)
            throw apiError(
              409,
              "version_conflict",
              "The rule changed; reload its current version.",
            );
          await validateDestinations(
            db,
            req.tenantId,
            parsed.configuration.webhook_endpoint_ids,
          );
          const now = new Date();
          await closeAlertIncident(
            db,
            req.tenantId,
            row.id,
            now.getTime(),
            parsed.enabled ? "rule_edited" : "rule_disabled",
          );
          await db.query(
            "DELETE FROM data_alert_pending_views WHERE rule_id=$1 AND tenant_id=$2",
            [row.id, req.tenantId],
          );
          return presentRule(
            (
              await db.query(
                `UPDATE data_alert_rules SET version=version+1,configuration=$2,enabled=$3,state=$4,
          last_evaluation=NULL,evaluation_error=NULL,updated_at=$5,next_eval_at=$5 WHERE id=$1 RETURNING *`,
                [
                  row.id,
                  JSON.stringify(parsed.configuration),
                  parsed.enabled,
                  JSON.stringify(initialThresholdState()),
                  now,
                ],
              )
            ).rows[0],
          );
        }),
      };
    });
    app.delete<{ Params: { id: string } }>(
      base + "/:id",
      async (req, reply) => {
        const params = new URL(req.url, "http://local").searchParams;
        if (
          params.size !== 1 ||
          params.getAll("version").length !== 1 ||
          !/^[1-9]\d*$/.test(params.get("version") ?? "")
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Delete requires the current rule version.",
          );
        const expected = version(Number(params.get("version")));
        await transaction(async (db) => {
          const row = await getRule(db, req.tenantId, req.params.id, true);
          if (row.version !== expected)
            throw apiError(
              409,
              "version_conflict",
              "The rule changed; reload its current version.",
            );
          const now = new Date();
          await closeAlertIncident(
            db,
            req.tenantId,
            row.id,
            now.getTime(),
            "rule_deleted",
          );
          await db.query(
            "DELETE FROM data_alert_pending_views WHERE rule_id=$1 AND tenant_id=$2",
            [row.id, req.tenantId],
          );
          await db.query(
            "UPDATE data_alert_rules SET deleted_at=$2,enabled=false,version=version+1,state=$3,updated_at=$2 WHERE id=$1",
            [row.id, now, JSON.stringify(initialThresholdState())],
          );
        });
        return reply.code(204).send();
      },
    );
    app.get(prefix + "/anomaly-settings", async (req) => {
      noQuery(req.url);
      return {
        data: await transaction(async (db) => {
          await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          return anomalySettings(db, req.tenantId);
        }),
      };
    });
    app.put(prefix + "/anomaly-settings", async (req) => {
      noQuery(req.url);
      const body = object(req.body, [
        "enabled",
        "version",
        "webhook_endpoint_ids",
      ]);
      const expected = version(body.version, true),
        destinations = destinationIds(body.webhook_endpoint_ids);
      if (typeof body.enabled !== "boolean")
        throw apiError(
          400,
          "invalid_parameters",
          "Provide the anomaly enabled state.",
        );
      return {
        data: await transaction(async (db) => {
          await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
            req.tenantId,
          ]);
          const row = (
            await db.query(
              "SELECT * FROM data_anomaly_settings WHERE tenant_id=$1 FOR UPDATE",
              [req.tenantId],
            )
          ).rows[0];
          if ((row?.version ?? 0) !== expected)
            throw apiError(
              409,
              "version_conflict",
              "Anomaly settings changed; reload their current version.",
            );
          await validateDestinations(db, req.tenantId, destinations);
          const now = new Date();
          const streams = (
            await db.query(
              "SELECT id FROM data_anomaly_streams WHERE tenant_id=$1 AND active FOR UPDATE",
              [req.tenantId],
            )
          ).rows;
          for (const stream of streams)
            await closeAlertIncident(
              db,
              req.tenantId,
              stream.id,
              now.getTime(),
              body.enabled ? "rule_edited" : "rule_disabled",
            );
          await db.query(
            `UPDATE data_anomaly_streams SET active=false,state=$2 WHERE tenant_id=$1 AND active`,
            [req.tenantId, JSON.stringify(initialFailureBucket())],
          );
          await db.query(
            `INSERT INTO data_anomaly_settings(tenant_id,enabled,webhook_endpoint_ids,updated_at,next_eval_at)
          VALUES($1,$2,$3,$4,$4) ON CONFLICT(tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled,version=data_anomaly_settings.version+1,
          webhook_endpoint_ids=EXCLUDED.webhook_endpoint_ids,updated_at=EXCLUDED.updated_at,next_eval_at=EXCLUDED.next_eval_at,evaluation_error=NULL`,
            [req.tenantId, body.enabled, destinations, now],
          );
          return anomalySettings(db, req.tenantId);
        }),
      };
    });
  }
}
