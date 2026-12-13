import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { validateWebhookAddress } from "../../../../../packages/core/notifications/webhooks.js";
import {
  idParams,
  pagination,
  paging,
  type Page,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
const dto = (r: {
  id: string;
  address: string;
  enabled: boolean;
  created_at: Date;
}) => ({
  id: r.id,
  address: r.address,
  enabled: r.enabled,
  created_at: r.created_at.toISOString(),
});
const validate = (address: string) => {
  try {
    return validateWebhookAddress(address).toString();
  } catch {
    throw apiError(
      400,
      "invalid_parameters",
      "Webhook requires a public HTTP(S) address without credentials or fragment.",
    );
  }
};
export async function compatibleWebhookRoutes(
  app: FastifyInstance,
  options: { prefix?: string } = {},
) {
  const base = options.prefix ?? "/system/v1/webhooks";
  app.post<{ Body: { address: string } }>(
    base,
    {
      schema: {
        tags: ["Compatible Webhooks"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["address"],
          properties: { address: { type: "string", maxLength: 2048 } },
        },
      },
    },
    async (req, reply) => {
      const address = validate(req.body.address),
        id = randomBytes(18).toString("base64url"),
        secret = randomBytes(32).toString("hex");
      const result = await pool.query(
        "INSERT INTO webhook_endpoints(id,tenant_id,address,signing_secret) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,address) DO NOTHING RETURNING *",
        [id, req.tenantId, address, secret],
      );
      if (!result.rowCount)
        throw apiError(
          400,
          "invalid_parameters",
          "A webhook already exists for this address.",
        );
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({ data: { ...dto(result.rows[0]), signing_secret: secret } });
    },
  );
  app.get<{ Querystring: Page }>(
    base,
    { schema: { tags: ["Compatible Webhooks"], querystring: pagination } },
    async (req) => {
      const { limit, page, offset } = paging(req.query);
      const result = await pool.query(
        "SELECT id,address,enabled,created_at FROM webhook_endpoints WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",
        [req.tenantId, limit, offset],
      );
      const count = await pool.query(
        "SELECT count(*) FROM webhook_endpoints WHERE tenant_id=$1",
        [req.tenantId],
      );
      return {
        data: result.rows.map(dto),
        total_row_count: Number(count.rows[0].count),
        page,
        limit,
      };
    },
  );
  app.get<{ Params: { id: string } }>(
    `${base}/:id`,
    { schema: { tags: ["Compatible Webhooks"], params: idParams } },
    async (req) => {
      const r = await pool.query(
        "SELECT * FROM webhook_endpoints WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!r.rowCount) throw apiError(404, "not_found", "Webhook not found.");
      return { data: dto(r.rows[0]) };
    },
  );
  app.patch<{
    Params: { id: string };
    Body: { address?: string; enabled?: boolean };
  }>(
    `${base}/:id`,
    {
      schema: {
        tags: ["Compatible Webhooks"],
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            address: { type: "string", maxLength: 2048 },
            enabled: { type: "boolean" },
          },
        },
      },
    },
    async (req) => {
      const address =
        req.body.address === undefined ? null : validate(req.body.address);
      try {
        const r = await pool.query(
          "UPDATE webhook_endpoints SET address=COALESCE($3,address),enabled=COALESCE($4,enabled) WHERE id=$1 AND tenant_id=$2 RETURNING *",
          [req.params.id, req.tenantId, address, req.body.enabled ?? null],
        );
        if (!r.rowCount) throw apiError(404, "not_found", "Webhook not found.");
        return { data: dto(r.rows[0]) };
      } catch (error) {
        if ((error as { code?: string }).code === "23505")
          throw apiError(
            400,
            "invalid_parameters",
            "A webhook already exists for this address.",
          );
        throw error;
      }
    },
  );
  app.delete<{ Params: { id: string } }>(
    `${base}/:id`,
    { schema: { tags: ["Compatible Webhooks"], params: idParams } },
    async (req, reply) => {
      const r = await pool.query(
        "DELETE FROM webhook_endpoints WHERE id=$1 AND tenant_id=$2",
        [req.params.id, req.tenantId],
      );
      if (!r.rowCount) throw apiError(404, "not_found", "Webhook not found.");
      return reply.code(204).send();
    },
  );
}
