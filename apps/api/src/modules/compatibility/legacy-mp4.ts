import type { FastifyInstance } from "fastify";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import {
  requestLegacyMP4,
  type MP4Support,
} from "../../../../../packages/core/assets/legacy-mp4.js";
import {
  assetSettings,
  uploadParams,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
export async function compatibleLegacyMP4Routes(app: FastifyInstance) {
  app.put<{ Params: { id: string }; Body: { mp4_support: MP4Support } }>(
    "/video/v1/assets/:id/mp4-support",
    {
      schema: {
        params: uploadParams,
        tags: ["Compatible Video"],
        deprecated: true,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["mp4_support"],
          properties: { mp4_support: assetSettings.properties.mp4_support },
        },
      },
    },
    async (req) => ({
      data: await transaction(async (db) => {
        const parent = (
          await db.query(
            "SELECT id,status FROM assets WHERE id=$1 AND tenant_id=$2 AND mux_managed AND status NOT IN ('deleting','deleted') FOR UPDATE",
            [req.params.id, req.tenantId],
          )
        ).rows[0];
        if (!parent) throw apiError(404, "not_found", "Asset not found.");
        if (
          req.body.mp4_support !== "none" &&
          !["processing", "ready"].includes(parent.status)
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Asset must be preparing or ready.",
          );
        if (
          (
            await db.query(
              "SELECT 1 FROM static_renditions WHERE asset_id=$1 AND status NOT IN ('deleting','deleted') LIMIT 1",
              [parent.id],
            )
          ).rowCount
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Delete modern static renditions before using mp4_support.",
          );
        const current = (
          await db.query(
            "SELECT mode FROM legacy_mp4_exports WHERE asset_id=$1",
            [parent.id],
          )
        ).rows[0];
        if (
          current?.mode === "standard" &&
          !["none", "standard"].includes(req.body.mp4_support)
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Disable standard MP4 support with none before changing mode.",
          );
        await requestLegacyMP4(db, parent.id, req.body.mp4_support);
        return (
          await db.query("SELECT compatible_asset_data($1) AS data", [
            parent.id,
          ])
        ).rows[0].data;
      }),
    }),
  );
}
