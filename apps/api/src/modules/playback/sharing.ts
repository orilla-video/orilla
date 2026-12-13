import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { apiError } from "../../shared/auth.js";
const params = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
};
const link = (id: string) => ({
  id,
  policy: "public" as const,
  embedUrl: `${config.publicUrl}/embed/${encodeURIComponent(id)}`,
});
export async function sharingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    "/v1/assets/:id/sharing",
    { schema: { params, tags: ["sharing"] } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const asset = await pool.query(
        "SELECT id FROM assets WHERE id=$1 AND tenant_id=$2 AND status='ready'",
        [req.params.id, req.tenantId],
      );
      if (!asset.rowCount)
        throw apiError(404, "NOT_FOUND", "Video unavailable.");
      const rows = await pool.query(
        "SELECT id FROM playback_ids WHERE asset_id=$1 AND policy='public' ORDER BY created_at,id",
        [req.params.id],
      );
      return { data: rows.rows.map((p) => link(p.id)) };
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/assets/:id/sharing",
    {
      schema: {
        params,
        tags: ["sharing"],
        body: { type: "object", additionalProperties: false, properties: {} },
      },
    },
    async (req, reply) => {
      const data = await transaction(async (db) => {
        const asset = await db.query(
          "SELECT id FROM assets WHERE id=$1 AND tenant_id=$2 AND status='ready' FOR UPDATE",
          [req.params.id, req.tenantId],
        );
        if (!asset.rowCount)
          throw apiError(404, "NOT_FOUND", "Video unavailable.");
        const old = await db.query(
          "SELECT id FROM playback_ids WHERE asset_id=$1 AND policy='public' ORDER BY created_at,id LIMIT 1",
          [req.params.id],
        );
        if (old.rowCount) return link(old.rows[0].id);
        const id = randomBytes(24).toString("base64url");
        await db.query(
          "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,'public')",
          [id, req.params.id],
        );
        return link(id);
      });
      return reply.header("Cache-Control", "no-store").code(201).send(data);
    },
  );
  app.delete<{ Params: { id: string; playbackId: string } }>(
    "/v1/assets/:id/sharing/:playbackId",
    {
      schema: {
        params: {
          ...params,
          required: ["id", "playbackId"],
          properties: {
            ...params.properties,
            playbackId: { type: "string", minLength: 1, maxLength: 128 },
          },
        },
        tags: ["sharing"],
      },
    },
    async (req, reply) => {
      const result = await pool.query(
        "DELETE FROM playback_ids p USING assets a WHERE p.id=$1 AND p.asset_id=$2 AND p.policy='public' AND a.id=p.asset_id AND a.tenant_id=$3 RETURNING p.id",
        [req.params.playbackId, req.params.id, req.tenantId],
      );
      if (!result.rowCount) throw apiError(404, "NOT_FOUND", "Link not found.");
      return reply.code(204).send();
    },
  );
}
