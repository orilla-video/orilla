import { assertStandaloneAdministration } from "../../../../../packages/core/workspace/administration-policy.js";
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import {
  authorizeEnvironment,
  authorizeOrganization,
  getSession,
  digest,
} from "../identity/session.js";
import { compatibleWebhookRoutes } from "../compatibility/webhooks.js";
const nameBody = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 120, pattern: "\\S" },
  },
};
const roles = ["admin", "member", "viewer"];
export async function dashboardManageRoutes(app: FastifyInstance) {
  app.get("/dashboard/organizations", async (req, reply) => {
    const user = await getSession(req);
    reply.header("Cache-Control", "no-store");
    const result = await pool.query(
      `SELECT o.*,m.role,COALESCE((SELECT jsonb_agg(jsonb_build_object('id',e.id,'name',e.name) ORDER BY e.name,e.id) FROM environments e WHERE e.organization_id=o.id),'[]') AS environments
      FROM organizations o JOIN memberships m ON m.organization_id=o.id WHERE m.user_id=$1 ORDER BY o.name,o.id`,
      [user.id],
    );
    return { data: result.rows };
  });
  app.post<{ Body: { name: string } }>(
    "/dashboard/organizations",
    { schema: { body: nameBody } },
    async (req, reply) => {
      const user = await getSession(req);
      assertStandaloneAdministration();
      const id = randomUUID();
      await transaction(async (db) => {
        await db.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
          id,
          req.body.name.trim(),
        ]);
        await db.query(
          "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",
          [id, user.id],
        );
      });
      return reply.code(201).send({
        id,
        name: req.body.name.trim(),
        role: "admin",
        environments: [],
      });
    },
  );
  app.post<{
    Params: { org: string };
    Body: { name: string; type?: "production" | "development" };
  }>(
    "/dashboard/organizations/:org/environments",
    {
      schema: {
        body: {
          ...nameBody,
          properties: {
            ...nameBody.properties,
            type: { type: "string", enum: ["production", "development"] },
          },
        },
      },
    },
    async (req, reply) => {
      await authorizeOrganization(req, req.params.org, true);
      assertStandaloneAdministration();
      const id = randomUUID(),
        name = req.body.name.trim();
      await transaction(async (db) => {
        await db.query("INSERT INTO tenants(id,name) VALUES($1,$2)", [
          id,
          name,
        ]);
        await db.query(
          "INSERT INTO environments(id,organization_id,name,type) VALUES($1,$2,$3,$4)",
          [id, req.params.org, name, req.body.type ?? "production"],
        );
      });
      return reply.code(201).send({ id, name });
    },
  );
  app.get<{ Params: { org: string } }>(
    "/dashboard/organizations/:org/members",
    async (req) => {
      await authorizeOrganization(req, req.params.org);
      const result = await pool.query(
        "SELECT u.id,u.email,u.name,m.role FROM memberships m JOIN dashboard_users u ON u.id=m.user_id WHERE m.organization_id=$1 ORDER BY u.name,u.id",
        [req.params.org],
      );
      return { data: result.rows };
    },
  );
  app.route<{ Params: { org: string; user: string }; Body?: { role: string } }>(
    {
      method: ["PATCH", "DELETE"],
      url: "/dashboard/organizations/:org/members/:user",
      handler: async (req, reply) => {
        const { session: actor } = await authorizeOrganization(
          req,
          req.params.org,
          true,
        );
        if (
          req.method === "PATCH" &&
          (!req.body || !roles.includes(req.body.role))
        )
          throw apiError(400, "INVALID_ROLE", "Invalid role.");
        if (!/^[0-9a-f-]{36}$/.test(req.params.user))
          throw apiError(404, "NOT_FOUND", "Member not found.");
        await transaction(async (db) => {
          await db.query(
            "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
            [req.params.org],
          );
          // Recheck admin inside the same lock as membership mutations.
          const admin = await db.query(
            "SELECT 1 FROM memberships WHERE organization_id=$1 AND user_id=$2 AND role='admin'",
            [req.params.org, actor.id],
          );
          if (!admin.rowCount)
            throw apiError(
              403,
              "FORBIDDEN",
              "The administrator role is required.",
            );
          const member = await db.query(
            "SELECT role FROM memberships WHERE organization_id=$1 AND user_id=$2",
            [req.params.org, req.params.user],
          );
          if (!member.rowCount)
            throw apiError(404, "NOT_FOUND", "Member not found.");
          if (
            member.rows[0].role === "admin" &&
            (req.method === "DELETE" || req.body?.role !== "admin")
          ) {
            const count = await db.query(
              "SELECT count(*) FROM memberships WHERE organization_id=$1 AND role='admin'",
              [req.params.org],
            );
            if (Number(count.rows[0].count) <= 1)
              throw apiError(
                409,
                "LAST_ADMIN",
                "The organization must retain an administrator.",
              );
          }
          if (req.method === "DELETE")
            await db.query(
              "DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2",
              [req.params.org, req.params.user],
            );
          else
            await db.query(
              "UPDATE memberships SET role=$3 WHERE organization_id=$1 AND user_id=$2",
              [req.params.org, req.params.user, req.body!.role],
            );
        });
        return reply.code(204).send();
      },
    },
  );
  app.get<{ Params: { environmentId: string } }>(
    "/dashboard/environments/:environmentId/tokens",
    async (req) => {
      await authorizeEnvironment(req, req.params.environmentId, "admin");
      const rows = await pool.query(
        "SELECT id,name,scopes,created_at,revoked_at FROM access_tokens WHERE tenant_id=$1 ORDER BY created_at DESC",
        [req.tenantId],
      );
      return { data: rows.rows };
    },
  );
  app.post<{
    Params: { environmentId: string };
    Body: { name: string; scopes: string[] };
  }>(
    "/dashboard/environments/:environmentId/tokens",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name", "scopes"],
          properties: {
            name: nameBody.properties.name,
            scopes: {
              type: "array",
              minItems: 1,
              uniqueItems: true,
              items: {
                type: "string",
                enum: [
                  "video:read",
                  "video:write",
                  "system:read",
                  "system:write",
                  "data:read",
                  "data:write",
                ],
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      await authorizeEnvironment(req, req.params.environmentId, "admin");
      const id = randomBytes(18).toString("base64url"),
        secret = randomBytes(32).toString("base64url");
      await pool.query(
        "INSERT INTO access_tokens(id,secret_hash,tenant_id,scopes,name) VALUES($1,$2,$3,$4,$5)",
        [
          id,
          digest(secret),
          req.tenantId,
          req.body.scopes,
          req.body.name.trim(),
        ],
      );
      return reply.code(201).header("Cache-Control", "no-store").send({
        id,
        secret,
        name: req.body.name.trim(),
        scopes: req.body.scopes,
      });
    },
  );
  app.delete<{ Params: { environmentId: string; id: string } }>(
    "/dashboard/environments/:environmentId/tokens/:id",
    async (req, reply) => {
      await authorizeEnvironment(req, req.params.environmentId, "admin");
      const result = await pool.query(
        "UPDATE access_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!result.rowCount)
        throw apiError(404, "NOT_FOUND", "Token not found.");
      return reply.code(204).send();
    },
  );
  await app.register(async (scope) => {
    scope.addHook("preHandler", async (req) => {
      const id = (req.params as { environmentId: string }).environmentId;
      await authorizeEnvironment(
        req,
        id,
        req.method === "GET" ? "read" : "admin",
      );
    });
    await compatibleWebhookRoutes(scope, {
      prefix: "/dashboard/environments/:environmentId/webhooks",
    });
    scope.get<{
      Params: { environmentId: string };
      Querystring: { page?: number };
    }>(
      "/dashboard/environments/:environmentId/deliveries",
      {
        schema: {
          querystring: {
            type: "object",
            properties: {
              page: {
                type: "integer",
                minimum: 1,
                maximum: 100000,
                default: 1,
              },
            },
          },
        },
      },
      async (req) => {
        const result = await pool.query(
          `SELECT d.id,d.event_id,d.endpoint_id,d.attempts,d.delivered_at,d.last_status,d.last_error,d.next_attempt_at,e.type,e.created_at,w.address
        FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id
        WHERE e.tenant_id=$1 ORDER BY d.id DESC LIMIT 26 OFFSET $2`,
          [req.tenantId, ((req.query.page ?? 1) - 1) * 25],
        );
        return {
          data: result.rows.slice(0, 25),
          hasMore: result.rows.length > 25,
        };
      },
    );
    scope.get<{ Params: { environmentId: string; id: string } }>(
      "/dashboard/environments/:environmentId/deliveries/:id",
      async (req) => {
        if (!/^\d+$/.test(req.params.id))
          throw apiError(404, "NOT_FOUND", "Delivery not found.");
        const r = await pool.query(
          "SELECT d.*,e.payload FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.id=$1 AND e.tenant_id=$2",
          [req.params.id, req.tenantId],
        );
        if (!r.rowCount)
          throw apiError(404, "NOT_FOUND", "Delivery not found.");
        const attempts = await pool.query(
          "SELECT status,error,created_at FROM webhook_attempts WHERE delivery_id=$1 ORDER BY id DESC LIMIT 50",
          [req.params.id],
        );
        return { ...r.rows[0], history: attempts.rows };
      },
    );
    scope.post<{ Params: { environmentId: string; id: string } }>(
      "/dashboard/environments/:environmentId/deliveries/:id/replay",
      async (req) => {
        if (!/^\d+$/.test(req.params.id))
          throw apiError(404, "NOT_FOUND", "Delivery not found.");
        const r = await pool.query(
          `UPDATE webhook_deliveries d SET attempts=0,attempt_token=NULL,delivered_at=NULL,next_attempt_at=now(),last_status=NULL,last_error=NULL
        FROM webhook_events e,webhook_endpoints w WHERE d.id=$1 AND e.id=d.event_id AND e.tenant_id=$2 AND w.id=d.endpoint_id AND w.enabled RETURNING d.id`,
          [req.params.id, req.tenantId],
        );
        if (!r.rowCount)
          throw apiError(
            404,
            "NOT_FOUND",
            "Delivery or active destination not found.",
          );
        return { id: r.rows[0].id, status: "queued" };
      },
    );
  });
}
