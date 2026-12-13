import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PoolClient, QueryResultRow } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  notificationCreationHash,
  sealNotificationDestination,
  type NotificationChannelType,
} from "../../../../../packages/core/notifications/notification-channel-secrets.js";
import { apiError } from "../../shared/auth.js";
import { alertResourceId } from "./alert-rules.js";
const bad = () =>
  apiError(
    400,
    "invalid_parameters",
    "Invalid notification channel configuration.",
  );
function query(url: string, version = false) {
  const p = new URL(url, "http://local").searchParams;
  if (
    [...p.keys()].some((k) => !version || k !== "version") ||
    (version &&
      (p.getAll("version").length !== 1 ||
        !/^\d+$/.test(p.get("version") ?? "")))
  )
    throw bad();
  return version ? revision(Number(p.get("version"))) : null;
}
function revision(value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 2147483646
  )
    throw bad();
  return value;
}
function fields(
  input: unknown,
  create: boolean,
): Record<string, unknown> & { name: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad();
  const b = input as Record<string, unknown>,
    allowed = [
      "name",
      "kind",
      "enabled",
      "destination",
      ...(create ? ["type", "request_id"] : ["version"]),
    ];
  if (Object.keys(b).some((k) => !allowed.includes(k))) throw bad();
  if (
    typeof b.name !== "string" ||
    !b.name.trim() ||
    b.name.length > 120 ||
    /[\x00-\x1f\x7f]/.test(b.name) ||
    typeof b.kind !== "string" ||
    !["all", "threshold", "anomaly"].includes(b.kind) ||
    typeof b.enabled !== "boolean"
  )
    throw bad();
  if (
    create &&
    (typeof b.type !== "string" ||
      !["email", "slack", "pagerduty"].includes(b.type) ||
      typeof b.request_id !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        b.request_id,
      ))
  )
    throw bad();
  if (!create) revision(b.version);
  return { ...b, name: b.name.trim() };
}
export function validNotificationDestination(
  type: NotificationChannelType,
  value: unknown,
): string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    /[\x00-\x20\x7f]/.test(value)
  )
    throw bad();
  if (type === "email") {
    if (
      value.length > 254 ||
      !/^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/.test(
        value,
      )
    )
      throw bad();
  } else if (type === "pagerduty") {
    if (!/^[A-Za-z0-9]{32}$/.test(value)) throw bad();
  } else {
    try {
      const u = new URL(value);
      if (
        u.protocol !== "https:" ||
        !["hooks.slack.com", "hooks.slack-gov.com"].includes(u.hostname) ||
        u.port ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        !/^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/.test(
          u.pathname,
        )
      )
        throw bad();
    } catch {
      throw bad();
    }
  }
  return value;
}
function present(r: QueryResultRow) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    kind: r.kind,
    enabled: r.enabled,
    version: r.version,
    destination_configured: true,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}
async function find(db: PoolClient, tenant: string, id: string) {
  const r = (
    await db.query(
      "SELECT * FROM data_notification_channels WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE",
      [tenant, alertResourceId(id)],
    )
  ).rows[0];
  if (!r) throw apiError(404, "not_found", "Notification channel not found.");
  return r;
}
export async function dataNotificationChannelRoutes(app: FastifyInstance) {
  for (const prefix of ["/v1/data", "/data/v1"]) {
    const base = prefix + "/notification-channels";
    app.get(base, async (req) => {
      query(req.url);
      return transaction(async (db) => ({
        data: (
          await db.query(
            "SELECT * FROM data_notification_channels WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at,id",
            [req.tenantId],
          )
        ).rows.map(present),
        capabilities: {
          encryption_configured: Boolean(config.notificationEncryptionKey),
          smtp_configured: Boolean(config.smtp),
          max_channels: 50,
        },
      }));
    });
    app.post(base, async (req, reply) => {
      query(req.url);
      const b = fields(req.body, true),
        type = b.type as NotificationChannelType,
        destination = validNotificationDestination(type, b.destination),
        hash = notificationCreationHash({
          name: b.name,
          type,
          kind: b.kind,
          enabled: b.enabled,
          destination,
        });
      if (type === "email" && !config.smtp)
        throw apiError(
          503,
          "smtp_unavailable",
          "Notification email requires SMTP configuration.",
        );
      return transaction(async (db) => {
        await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
          req.tenantId,
        ]);
        const previous = (
          await db.query(
            "SELECT * FROM data_notification_channels WHERE tenant_id=$1 AND creation_request_id=$2",
            [req.tenantId, b.request_id],
          )
        ).rows[0];
        if (previous) {
          if (previous.creation_hash !== hash)
            throw apiError(
              409,
              "creation_conflict",
              "Creation request was already used.",
            );
          if (previous.deleted_at)
            throw apiError(
              410,
              "channel_deleted",
              "This creation request belongs to a deleted channel.",
            );
          return { data: present(previous) };
        }
        if (
          Number(
            (
              await db.query(
                "SELECT count(*) n FROM data_notification_channels WHERE tenant_id=$1 AND deleted_at IS NULL",
                [req.tenantId],
              )
            ).rows[0].n,
          ) >= 50
        )
          throw apiError(
            409,
            "channel_limit",
            "At most50 active notification channels per environment.",
          );
        const id = randomUUID(),
          sealed = sealNotificationDestination(
            req.tenantId,
            id,
            type,
            destination,
          ),
          r = (
            await db.query(
              "INSERT INTO data_notification_channels(id,tenant_id,name,type,kind,enabled,destination_ciphertext,creation_request_id,creation_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
              [
                id,
                req.tenantId,
                b.name,
                type,
                b.kind,
                b.enabled,
                sealed,
                b.request_id,
                hash,
              ],
            )
          ).rows[0];
        reply.code(201);
        return { data: present(r) };
      });
    });
    app.put<{ Params: { id: string } }>(base + "/:id", async (req) => {
      query(req.url);
      const b = fields(req.body, false);
      return transaction(async (db) => {
        const row = await find(db, req.tenantId, req.params.id);
        if (row.version !== b.version)
          throw apiError(
            409,
            "version_conflict",
            "Reload the current channel before saving.",
          );
        const destination =
          b.destination === undefined
            ? null
            : validNotificationDestination(row.type, b.destination);
        if (row.type === "email" && b.enabled && !config.smtp)
          throw apiError(
            503,
            "smtp_unavailable",
            "Notification email requires SMTP configuration.",
          );
        const sealed =
          destination === null
            ? row.destination_ciphertext
            : sealNotificationDestination(
                req.tenantId,
                row.id,
                row.type,
                destination,
              );
        const r = (
          await db.query(
            "UPDATE data_notification_channels SET name=$3,kind=$4,enabled=$5,destination_ciphertext=$6,version=version+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING *",
            [req.tenantId, row.id, b.name, b.kind, b.enabled, sealed],
          )
        ).rows[0];
        return { data: present(r) };
      });
    });
    app.delete<{ Params: { id: string } }>(
      base + "/:id",
      async (req, reply) => {
        const version = query(req.url, true);
        await transaction(async (db) => {
          const row = await find(db, req.tenantId, req.params.id);
          if (row.version !== version)
            throw apiError(
              409,
              "version_conflict",
              "Reload the current channel before deleting.",
            );
          await db.query(
            "UPDATE data_notification_channels SET deleted_at=now(),enabled=false,version=version+1,updated_at=now() WHERE id=$1",
            [row.id],
          );
          await db.query(
            `UPDATE data_channel_deliveries d SET cancelled_at=now() FROM data_incident_channel_subscriptions s WHERE d.subscription_id=s.id AND s.channel_id=$1 AND d.delivered_at IS NULL AND (d.lease_until IS NULL OR d.lease_until<now())`,
            [row.id],
          );
        });
        reply.code(204).send();
      },
    );
  }
}
