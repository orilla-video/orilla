import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  requestMaster,
  verifyMasterGrant,
} from "../../../../../packages/core/assets/master.js";
import { uploadParams } from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
import { serveMedia } from "../playback/media.js";
import type { Asset } from "../../../../../packages/core/types.js";
const accessBody = {
  type: "object",
  required: ["master_access"],
  additionalProperties: false,
  properties: {
    master_access: { type: "string", enum: ["temporary", "none"] },
  },
};
export async function masterRoutes(app: FastifyInstance) {
  for (const compatible of [true, false]) {
    const base = compatible
      ? "/video/v1/assets/:id/master-access"
      : "/v1/assets/:id/master-access";
    app.put<{
      Params: { id: string };
      Body: { master_access: "temporary" | "none" };
    }>(
      base,
      { schema: { params: uploadParams, body: accessBody, tags: ["master"] } },
      async (req, reply) => {
        reply
          .header("Cache-Control", "private, no-store")
          .header("Referrer-Policy", "no-referrer");
        return transaction(async (db) => {
          const parent = await db.query(
            `SELECT id,status FROM assets WHERE id=$1 AND tenant_id=$2 ${compatible ? "AND mux_managed" : ""} AND status NOT IN ('deleted','deleting') FOR UPDATE`,
            [req.params.id, req.tenantId],
          );
          if (!parent.rowCount)
            throw apiError(404, "not_found", "Asset not found.");
          if (
            parent.rows[0].status === "errored" &&
            req.body.master_access === "temporary"
          )
            throw apiError(
              409,
              "asset_not_ready",
              "Retry asset processing before requesting master access.",
            );
          await requestMaster(db, req.params.id, req.body.master_access);
          return {
            data: (
              await db.query("SELECT compatible_asset_data($1) AS data", [
                req.params.id,
              ])
            ).rows[0].data,
          };
        });
      },
    );
    if (!compatible)
      app.get<{ Params: { id: string } }>(
        base,
        { schema: { params: uploadParams, tags: ["master"] } },
        async (req, reply) => {
          reply
            .header("Cache-Control", "private, no-store")
            .header("Referrer-Policy", "no-referrer");
          const result = await pool.query(
            "SELECT compatible_master_data(id) AS data FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleting','deleted')",
            [req.params.id, req.tenantId],
          );
          if (!result.rowCount)
            throw apiError(404, "not_found", "Asset not found.");
          return { data: result.rows[0].data };
        },
      );
  }
  app.route<{
    Params: { id: string; exportId: string };
    Querystring: { token?: string; download?: string };
  }>({
    method: ["GET", "HEAD"],
    url: "/masters/:id/:exportId/master.mp4",
    schema: {
      hide: true,
      params: {
        type: "object",
        required: ["id", "exportId"],
        properties: {
          ...uploadParams.properties,
          exportId: { type: "string", format: "uuid" },
        },
      },
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          token: { type: "string", maxLength: 4096 },
          download: { type: "string", maxLength: 200 },
        },
      },
    },
    handler: async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
      const verifyGrant = async () => {
        try {
          return await verifyMasterGrant(req.query.token ?? "");
        } catch {
          throw apiError(
            401,
            "invalid_grant",
            "Master link expired or invalid.",
          );
        }
      };
      const grant = await verifyGrant();
      if (
        grant.assetId !== req.params.id ||
        grant.exportId !== req.params.exportId
      )
        throw apiError(
          403,
          "grant_scope",
          "Master link does not authorize this resource.",
        );
      const loadReadyMaster = async () => {
        const result = await pool.query<Asset & { master_prefix: string }>(
          `SELECT a.*,m.output_prefix AS master_prefix FROM assets a JOIN master_exports m ON m.asset_id=a.id
   WHERE a.id=$1 AND a.tenant_id=$2 AND a.generation=$3 AND a.status='ready' AND m.id=$4 AND m.generation=$5
   AND m.asset_generation=a.generation AND m.status='ready' AND m.expires_at>now()`,
          [
            grant.assetId,
            grant.tenantId,
            grant.generation,
            grant.exportId,
            grant.exportGeneration,
          ],
        );
        if (!result.rowCount)
          throw apiError(404, "not_found", "Master file unavailable.");
        return result.rows[0];
      };
      const a = await loadReadyMaster(),
        name = (req.query.download || "master.mp4")
          .replace(/[^a-zA-Z0-9._-]/g, "_")
          .slice(0, 180);
      const disposition = `attachment; filename="${name.endsWith(".mp4") ? name : name + ".mp4"}"`;
      reply.header("Content-Disposition", disposition);
      return serveMedia(
        req,
        reply,
        { ...a, output_prefix: a.master_prefix, output_files: ["master.mp4"] },
        "master.mp4",
        () => {
          throw new Error("Master is not a playlist");
        },
        undefined,
        async () => {
          reply.removeHeader("Content-Disposition");
          await verifyGrant();
          const live = await loadReadyMaster();
          if (live.master_prefix !== a.master_prefix)
            throw apiError(404, "not_found", "Master file unavailable.");
          reply.header("Content-Disposition", disposition);
        },
      );
    },
  });
}
