import { assertStandaloneAdministration } from "../../../../../packages/core/workspace/administration-policy.js";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { authorizeEnvironment } from "../identity/session.js";
import { apiError } from "../../shared/auth.js";

async function readQuotas(
  tenant: string,
  db: Pick<typeof pool, "query"> = pool,
) {
  const result = await db.query(
    `SELECT q.max_assets,q.max_active_ingests,q.max_source_bytes,q.max_derived_bytes,q.updated_at,
    environment_derived_baseline_missing(q.tenant_id)::text AS derived_baseline_missing,
    CASE WHEN environment_derived_baseline_missing(q.tenant_id)=0
      THEN environment_derived_byte_usage(q.tenant_id)::text END AS derived_bytes_reserved,
    environment_source_byte_usage(q.tenant_id)::text AS source_bytes_reserved,
    u.retained_assets::float8,u.active_ingests::float8
    FROM environment_quotas q CROSS JOIN LATERAL environment_quota_usage(q.tenant_id) u WHERE q.tenant_id=$1`,
    [tenant],
  );
  return result.rows[0];
}
export async function environmentQuotaRoutes(app: FastifyInstance) {
  app.get<{ Params: { environmentId: string } }>(
    "/dashboard/environments/:environmentId/quotas",
    async (req, reply) => {
      await authorizeEnvironment(req, req.params.environmentId);
      reply.header("Cache-Control", "no-store");
      return { data: await readQuotas(req.tenantId) };
    },
  );
  app.put<{
    Params: { environmentId: string };
    Body: {
      max_assets: number | null;
      max_active_ingests: number | null;
      max_source_bytes?: number | null;
      max_derived_bytes?: number | null;
    };
  }>(
    "/dashboard/environments/:environmentId/quotas",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["max_assets", "max_active_ingests"],
          properties: {
            max_assets: {
              type: ["integer", "null"],
              minimum: 0,
              maximum: 1000000000,
            },
            max_source_bytes: {
              type: ["integer", "null"],
              minimum: 0,
              maximum: Number.MAX_SAFE_INTEGER,
            },
            max_derived_bytes: {
              type: ["integer", "null"],
              minimum: 0,
              maximum: Number.MAX_SAFE_INTEGER,
            },
            max_active_ingests: {
              type: ["integer", "null"],
              minimum: 0,
              maximum: 1000000,
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { session } = await authorizeEnvironment(
        req,
        req.params.environmentId,
        "admin",
      );
      reply.header("Cache-Control", "no-store");
      assertStandaloneAdministration();
      return transaction(async (db) => {
        // Membership mutations use the same organization lock. A revoked admin
        // cannot change limits after waiting behind that mutation.
        const organization = await db.query(
          "SELECT organization_id FROM environments WHERE id=$1",
          [req.tenantId],
        );
        if (!organization.rowCount)
          throw apiError(404, "NOT_FOUND", "Environment not found.");
        await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
          organization.rows[0].organization_id,
        ]);
        const admin = await db.query(
          "SELECT 1 FROM memberships WHERE organization_id=$1 AND user_id=$2 AND role='admin'",
          [organization.rows[0].organization_id, session.id],
        );
        if (!admin.rowCount)
          throw apiError(
            403,
            "FORBIDDEN",
            "The administrator role is required.",
          );
        await db.query(
          "UPDATE environment_quotas SET max_assets=$2,max_active_ingests=$3,max_source_bytes=CASE WHEN $4 THEN $5::bigint ELSE max_source_bytes END,max_derived_bytes=CASE WHEN $6 THEN $7::bigint ELSE max_derived_bytes END,updated_at=now() WHERE tenant_id=$1",
          [
            req.tenantId,
            req.body.max_assets,
            req.body.max_active_ingests,
            Object.hasOwn(req.body, "max_source_bytes"),
            req.body.max_source_bytes ?? null,
            Object.hasOwn(req.body, "max_derived_bytes"),
            req.body.max_derived_bytes ?? null,
          ],
        );
        return { data: await readQuotas(req.tenantId, db) };
      });
    },
  );
  app.get("/v1/quotas", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return { data: await readQuotas(req.tenantId) };
  });
}
