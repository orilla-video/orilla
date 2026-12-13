import { issueAssetPlayback } from "./asset-playback-service.js";
import {
  overlayList,
  type OverlayInput,
} from "../../../../../packages/contracts/mux.js";
import { createClippedAsset } from "./clip-service.js";
import { isAudioOnly } from "../../../../../packages/core/assets/media.js";
import { describeAssetProcessing } from "../../../../../packages/core/assets/processing-state.js";
import type { FastifyInstance } from "fastify";
import { findAsset, listAssets } from "./asset-repository.js";
import type { Asset } from "../../../../../packages/core/types.js";
import {
  createImportedAsset,
  deleteAsset,
  updateAssetMetadata,
  type MetadataUpdate,
} from "./asset-service.js";
import {
  assetSettings,
  type AssetSettings,
  metadataUpdate,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
const params = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
};
const dto = (asset: Asset) => ({
  id: asset.id,
  test: asset.compat_settings.test ?? false,
  test_expires_at: asset.test_expires_at,
  source_asset_id: asset.source_asset_id,
  playback_id: asset.playback_id,
  title: asset.title,
  filename: asset.filename,
  status: asset.status,
  processing: describeAssetProcessing(asset),
  media_type:
    asset.status === "ready"
      ? isAudioOnly(asset)
        ? "audio"
        : "video"
      : undefined,
  generation: asset.generation,
  max_resolution_tier: asset.compat_settings.max_resolution_tier ?? "1080p",
  normalize_audio: asset.compat_settings.normalize_audio ?? false,
  thumbnail_time: asset.compat_settings.thumbnail_time,
  meta: asset.compat_settings.meta ?? {},
  passthrough: asset.compat_settings.passthrough ?? "",
  source_size: asset.source_size,
  variants: asset.variants,
  duration: asset.duration,
  error_code: asset.error_code,
  created_at: asset.created_at,
});
export async function assetRoutes(app: FastifyInstance) {
  app.post<{
    Params: { id: string };
    Body: { title: string; start_time: number; end_time: number };
  }>(
    "/v1/assets/:id/clips",
    {
      preValidation: async (req) => {
        // Preserve explicit JSON bounds before AJV's default scalar coercion.
        if (
          !req.body ||
          typeof req.body.start_time !== "number" ||
          typeof req.body.end_time !== "number"
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Enter the start and end as numbers in seconds.",
          );
      },
      schema: {
        params,
        tags: ["assets"],
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: { "idempotency-key": { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["title", "start_time", "end_time"],
          properties: {
            title: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              pattern: "\\S",
            },
            start_time: { type: "number", minimum: 0 },
            end_time: { type: "number", minimum: 0 },
          },
        },
      },
    },
    async (req, reply) => {
      const source = await findAsset(req.tenantId, req.params.id);
      const clip = await createClippedAsset(
        req.tenantId,
        `mux://assets/${source.id}`,
        req.body,
        {
          meta: { title: req.body.title.trim() },
          normalize_audio: source.compat_settings.normalize_audio ?? false,
          max_resolution_tier:
            source.compat_settings.max_resolution_tier ?? "1080p",
        },
        req.headers["idempotency-key"] as string,
      ).catch((cause: unknown) => {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "tracks_not_ready"
        )
          throw apiError(
            409,
            "tracks_not_ready",
            "Wait until the text tracks are ready or delete failed tracks before clipping.",
          );
        throw cause;
      });
      return reply
        .header("Cache-Control", "private, no-store")
        .code(201)
        .send(dto(clip));
    },
  );
  app.post<{
    Body: {
      url: string;
      title?: string;
      overlays?: OverlayInput[];
      test?: boolean;
      normalize_audio?: boolean;
      max_resolution_tier?: AssetSettings["max_resolution_tier"];
    };
  }>(
    "/v1/assets/import",
    {
      schema: {
        tags: ["assets"],
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: { "idempotency-key": { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: {
            max_resolution_tier: assetSettings.properties.max_resolution_tier,
            test: assetSettings.properties.test,
            normalize_audio: assetSettings.properties.normalize_audio,
            overlays: overlayList,
            url: { type: "string", minLength: 1, maxLength: 8192 },
            title: { type: "string", maxLength: 512 },
          },
        },
      },
    },
    async (req, reply) => {
      const asset = await createImportedAsset(
        req.tenantId,
        req.body.url,
        {
          meta: { title: req.body.title || "Imported video" },
          inputs: req.body.overlays,
          test: req.body.test ?? false,
          normalize_audio: req.body.normalize_audio ?? false,
          max_resolution_tier: req.body.max_resolution_tier ?? "1080p",
        },
        req.headers["idempotency-key"] as string,
      );
      return reply.code(201).send(dto(asset));
    },
  );
  app.patch<{ Params: { id: string }; Body: MetadataUpdate }>(
    "/v1/assets/:id",
    { schema: { params, tags: ["assets"], body: metadataUpdate } },
    async (req) =>
      dto(await updateAssetMetadata(req.tenantId, req.params.id, req.body)),
  );
  app.delete<{ Params: { id: string } }>(
    "/v1/assets/:id/thumbnail-time",
    { schema: { params, tags: ["assets"] } },
    async (req) =>
      dto(
        await updateAssetMetadata(req.tenantId, req.params.id, {}, false, true),
      ),
  );
  app.get<{ Querystring: { cursor?: string; limit?: number } }>(
    "/v1/assets",
    {
      schema: {
        tags: ["assets"],
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            cursor: { type: "string", format: "uuid" },
            limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
          },
        },
      },
    },
    async (req) => {
      const page = await listAssets(req.tenantId, req.query);
      return { data: page.assets.map(dto), nextCursor: page.nextCursor };
    },
  );
  app.get<{ Params: { id: string } }>(
    "/v1/assets/:id",
    { schema: { params, tags: ["assets"] } },
    async (req) => dto(await findAsset(req.tenantId, req.params.id)),
  );
  app.post<{ Params: { id: string } }>(
    "/v1/assets/:id/playback",
    {
      schema: {
        params,
        tags: ["playback"],
        description:
          "Issue an expiring native playback grant. Optional JSON numeric asset_start_time / asset_end_time select an instant segment-based clip.",
      },
    },
    async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
      const asset = await findAsset(req.tenantId, req.params.id);
      return issueAssetPlayback(asset, req.body);
    },
  );
  app.delete<{ Params: { id: string } }>(
    "/v1/assets/:id",
    { schema: { params, tags: ["assets"] } },
    async (req, reply) => {
      await deleteAsset(req.tenantId, req.params.id);
      return reply.code(202).send({ status: "deleting" });
    },
  );
}
