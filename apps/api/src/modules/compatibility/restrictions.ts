import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  normalizeDomains,
  type RestrictionSettings,
} from "../../../../../packages/core/identity/restrictions.js";
import {
  idParams,
  pagination,
  paging,
  unixTime,
  type Page,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
type Referrer = { allowed_domains: string[]; allow_no_referrer?: boolean };
type UserAgent = {
  allow_no_user_agent?: boolean;
  allow_high_risk_user_agent?: boolean;
};
const referrerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["allowed_domains"],
  properties: {
    allowed_domains: {
      type: "array",
      maxItems: 10,
      items: { type: "string", minLength: 1, maxLength: 255 },
    },
    allow_no_referrer: { type: "boolean" },
  },
};
const userAgentSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    allow_no_user_agent: { type: "boolean" },
    allow_high_risk_user_agent: { type: "boolean" },
  },
};
const referrer = (input: Referrer): RestrictionSettings["referrer"] => {
  try {
    return {
      allowed_domains: normalizeDomains(input.allowed_domains),
      allow_no_referrer: input.allow_no_referrer ?? false,
    };
  } catch {
    throw apiError(400, "invalid_parameters", "Invalid allowed domains.");
  }
};
const userAgent = (input: UserAgent): RestrictionSettings["user_agent"] => ({
  allow_no_user_agent: input.allow_no_user_agent ?? true,
  allow_high_risk_user_agent: input.allow_high_risk_user_agent ?? true,
});
type Row = RestrictionSettings & {
  id: string;
  created_at: Date;
  updated_at: Date;
};
const dto = (r: Row) => ({
  id: r.id,
  referrer: r.referrer,
  user_agent: r.user_agent,
  created_at: unixTime(r.created_at),
  updated_at: unixTime(r.updated_at),
});
const missing = () =>
  apiError(404, "not_found", "Playback restriction not found.");
// Reject JSON type coercion before Fastify's shared Ajv validator runs.
async function strictSettings(req: FastifyRequest) {
  const inspect = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const v = value as Record<string, unknown>;
    for (const name of [
      "allow_no_referrer",
      "allow_no_user_agent",
      "allow_high_risk_user_agent",
    ])
      if (v[name] !== undefined && typeof v[name] !== "boolean")
        throw apiError(
          400,
          "invalid_parameters",
          "Restriction flags must be JSON booleans.",
        );
    if (
      v.allowed_domains !== undefined &&
      (!Array.isArray(v.allowed_domains) ||
        v.allowed_domains.some((d) => typeof d !== "string"))
    )
      throw apiError(
        400,
        "invalid_parameters",
        "Allowed domains must be a JSON string array.",
      );
  };
  inspect(req.body);
  if (req.body && typeof req.body === "object") {
    const b = req.body as Record<string, unknown>;
    inspect(b.referrer);
    inspect(b.user_agent);
  }
}
export async function compatibleRestrictionRoutes(app: FastifyInstance) {
  const base = "/video/v1/playback-restrictions",
    tags = ["Compatible Playback Restrictions"];
  app.post<{ Body: { referrer?: Referrer; user_agent?: UserAgent } }>(
    base,
    {
      preValidation: strictSettings,
      schema: {
        tags,
        body: {
          type: "object",
          additionalProperties: false,
          anyOf: [{ required: ["referrer"] }, { required: ["user_agent"] }],
          properties: { referrer: referrerSchema, user_agent: userAgentSchema },
        },
      },
    },
    async (req, reply) => {
      const settings: RestrictionSettings = {
        referrer: req.body.referrer
          ? referrer(req.body.referrer)
          : { allowed_domains: ["*"], allow_no_referrer: true },
        user_agent: userAgent(req.body.user_agent ?? {}),
      };
      const row = await transaction(async (db) => {
        await db.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
          req.tenantId,
        ]);
        const count = (
          await db.query(
            "SELECT count(*)::int AS count FROM playback_restrictions WHERE tenant_id=$1",
            [req.tenantId],
          )
        ).rows[0].count;
        if (count >= 100)
          throw apiError(
            429,
            "rate_limit",
            "Playback restriction limit reached.",
          );
        return (
          await db.query<Row>(
            "INSERT INTO playback_restrictions(id,tenant_id,referrer,user_agent) VALUES($1,$2,$3,$4) RETURNING *",
            [
              randomBytes(24).toString("base64url"),
              req.tenantId,
              JSON.stringify(settings.referrer),
              JSON.stringify(settings.user_agent),
            ],
          )
        ).rows[0];
      });
      return reply.code(201).send({ data: dto(row) });
    },
  );
  app.get<{ Querystring: Page }>(
    base,
    { schema: { tags, querystring: pagination } },
    async (req) => {
      const { page, limit, offset } = paging(req.query);
      const rows = await pool.query<Row>(
        "SELECT * FROM playback_restrictions WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",
        [req.tenantId, limit, offset],
      );
      const count = (
        await pool.query(
          "SELECT count(*)::int AS count FROM playback_restrictions WHERE tenant_id=$1",
          [req.tenantId],
        )
      ).rows[0].count;
      return { data: rows.rows.map(dto), page, limit, total_row_count: count };
    },
  );
  app.get<{ Params: { id: string } }>(
    base + "/:id",
    { schema: { tags, params: idParams } },
    async (req) => {
      const r = await pool.query<Row>(
        "SELECT * FROM playback_restrictions WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!r.rowCount) throw missing();
      return { data: dto(r.rows[0]) };
    },
  );
  app.delete<{ Params: { id: string } }>(
    base + "/:id",
    { schema: { tags, params: idParams } },
    async (req, reply) => {
      const r = await pool.query(
        "DELETE FROM playback_restrictions WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!r.rowCount) throw missing();
      return reply.code(204).send();
    },
  );
  app.put<{ Params: { id: string }; Body: Referrer }>(
    base + "/:id/referrer",
    {
      preValidation: strictSettings,
      schema: { tags, params: idParams, body: referrerSchema },
    },
    async (req) => {
      const r = await pool.query<Row>(
        "UPDATE playback_restrictions SET referrer=$3,updated_at=now() WHERE id=$1 AND tenant_id=$2 RETURNING *",
        [req.params.id, req.tenantId, JSON.stringify(referrer(req.body))],
      );
      if (!r.rowCount) throw missing();
      return { data: dto(r.rows[0]) };
    },
  );
  app.put<{ Params: { id: string }; Body: UserAgent }>(
    base + "/:id/user_agent",
    {
      preValidation: strictSettings,
      schema: {
        tags,
        params: idParams,
        body: {
          ...userAgentSchema,
          required: ["allow_no_user_agent", "allow_high_risk_user_agent"],
        },
      },
    },
    async (req) => {
      const r = await pool.query<Row>(
        "UPDATE playback_restrictions SET user_agent=$3,updated_at=now() WHERE id=$1 AND tenant_id=$2 RETURNING *",
        [req.params.id, req.tenantId, JSON.stringify(userAgent(req.body))],
      );
      if (!r.rowCount) throw missing();
      return { data: dto(r.rows[0]) };
    },
  );
}
