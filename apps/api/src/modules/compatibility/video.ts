import { createClippedAsset, type ClipRange } from "../assets/clip-service.js";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import {
  idParams,
  uploadParams,
  pagination,
  paging,
  assetSettings,
  metadataUpdate,
  textTrackRequest,
  overlayInput,
  type OverlayInput,
  type TextTrackRequest,
  type AssetSettings,
  type Page,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";
import { normalizePrimaryAudio } from "../../../../../packages/core/assets/tracks.js";
import { validatePrimaryAudioInput } from "../assets/primary-audio.js";
import {
  createImportedAsset,
  updateAssetMetadata,
  type MetadataUpdate,
} from "../assets/asset-service.js";
export async function compatibleVideoRoutes(app: FastifyInstance) {
  const find = async (tenant: string, id: string) => {
    const result = await pool.query(
      "SELECT compatible_asset_data(id) AS data FROM assets WHERE id=$1 AND tenant_id=$2 AND mux_managed AND status NOT IN ('deleted','deleting')",
      [id, tenant],
    );
    if (!result.rowCount) throw apiError(404, "not_found", "Asset not found.");
    return result.rows[0].data;
  };
  const inputList = {
    type: "array",
    minItems: 1,
    items: {
      oneOf: [
        overlayInput,
        textTrackRequest,
        {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: {
            url: { type: "string", minLength: 1, maxLength: 8192 },
            type: { type: "string", enum: ["video", "audio"] },
            start_time: { type: "number", minimum: 0 },
            end_time: { type: "number", minimum: 0 },
            language_code: { type: "string", minLength: 1, maxLength: 128 },
            name: { ...textTrackRequest.properties.name },
          },
        },
      ],
    },
  };
  app.post<{
    Body: Omit<AssetSettings, "inputs"> & {
      inputs?: Array<
        | TextTrackRequest
        | OverlayInput
        | ({ url: string; type?: "video" | "audio" } & ClipRange)
      >;
      input?: Array<
        | TextTrackRequest
        | OverlayInput
        | ({ url: string; type?: "video" | "audio" } & ClipRange)
      >;
    };
  }>(
    "/video/v1/assets",
    {
      preValidation: async (req) => {
        validatePrimaryAudioInput((req.body?.inputs ?? req.body?.input)?.[0]);
      },
      schema: {
        tags: ["Compatible Video"],
        body: {
          ...assetSettings,
          oneOf: [{ required: ["inputs"] }, { required: ["input"] }],
          properties: {
            ...assetSettings.properties,
            inputs: inputList,
            input: inputList,
          },
        },
      },
    },
    async (req, reply) => {
      const { inputs, input, ...settings } = req.body;
      const list = (inputs ?? input)!;
      if (
        "overlay_settings" in list[0] ||
        ("type" in list[0] && list[0].type === "text") ||
        list
          .slice(1)
          .some(
            (i) =>
              !("overlay_settings" in i) &&
              (!("type" in i) || i.type !== "text"),
          )
      )
        throw apiError(
          400,
          "invalid_parameters",
          "Provide one main video followed by text or image overlay inputs.",
        );
      const main = { ...list[0] } as {
        url: string;
        language_code?: string;
        name?: string;
      } & ClipRange;
      try {
        Object.assign(main, normalizePrimaryAudio(main));
      } catch {
        throw apiError(
          400,
          "invalid_parameters",
          "Invalid primary audio metadata.",
        );
      }
      const requestSettings = {
        ...settings,
        inputs: list.slice(1) as Array<TextTrackRequest | OverlayInput>,
      };
      if (
        !main.url.startsWith("mux://") &&
        (main.start_time !== undefined || main.end_time !== undefined)
      )
        throw apiError(
          400,
          "invalid_parameters",
          "Clip bounds require an existing asset URL.",
        );
      const asset = main.url.startsWith("mux://")
        ? await createClippedAsset(
            req.tenantId,
            main.url,
            main,
            requestSettings,
          )
        : await createImportedAsset(
            req.tenantId,
            main.url,
            requestSettings,
            undefined,
            main,
          );
      const data = await find(req.tenantId, asset.id);
      return reply.code(201).send({ data });
    },
  );
  app.get<{ Querystring: Page }>(
    "/video/v1/assets",
    { schema: { tags: ["Compatible Video"], querystring: pagination } },
    async (req) => {
      const { limit, offset } = paging(req.query);
      const result = await pool.query(
        "SELECT compatible_asset_data(id) AS data FROM assets WHERE tenant_id=$1 AND mux_managed AND status NOT IN ('deleted','deleting') ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",
        [req.tenantId, limit, offset],
      );
      return { data: result.rows.map((row) => row.data) };
    },
  );
  app.get<{ Params: { id: string } }>(
    "/video/v1/assets/:id",
    { schema: { params: uploadParams, tags: ["Compatible Video"] } },
    async (req) => ({ data: await find(req.tenantId, req.params.id) }),
  );
  app.patch<{ Params: { id: string }; Body: MetadataUpdate }>(
    "/video/v1/assets/:id",
    {
      schema: {
        params: uploadParams,
        tags: ["Compatible Video"],
        body: metadataUpdate,
      },
    },
    async (req) => {
      await updateAssetMetadata(req.tenantId, req.params.id, req.body, true);
      return { data: await find(req.tenantId, req.params.id) };
    },
  );
  app.delete<{ Params: { id: string } }>(
    "/video/v1/assets/:id/thumbnail-time",
    { schema: { params: uploadParams, tags: ["Compatible Video"] } },
    async (req, reply) => {
      await updateAssetMetadata(req.tenantId, req.params.id, {}, true, true);
      return reply.code(204).send();
    },
  );
  app.delete<{ Params: { id: string } }>(
    "/video/v1/assets/:id",
    { schema: { params: uploadParams, tags: ["Compatible Video"] } },
    async (req, reply) => {
      await transaction(async (db) => {
        const asset = await db.query(
          "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND mux_managed FOR UPDATE",
          [req.params.id, req.tenantId],
        );
        if (!asset.rowCount)
          throw apiError(404, "not_found", "Asset not found.");
        if (["deleting", "deleted"].includes(asset.rows[0].status)) return;
        const generation = asset.rows[0].generation + 1;
        await db.query(
          "UPDATE assets SET status='deleting',generation=$2 WHERE id=$1",
          [req.params.id, generation],
        );
        await db.query(
          "INSERT INTO job_outbox(kind,asset_id,generation) VALUES('cleanup',$1,$2) ON CONFLICT DO NOTHING",
          [req.params.id, generation],
        );
      });
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { id: string }; Body: { policy: "public" | "signed" } }>(
    "/video/v1/assets/:id/playback-ids",
    {
      schema: {
        params: uploadParams,
        tags: ["Compatible Playback"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["policy"],
          properties: {
            policy: { type: "string", enum: ["public", "signed"] },
          },
        },
      },
    },
    async (req, reply) => {
      const data = await transaction(async (db) => {
        const a = await db.query(
          "SELECT id FROM assets WHERE id=$1 AND tenant_id=$2 AND mux_managed AND status NOT IN ('deleted','deleting') FOR UPDATE",
          [req.params.id, req.tenantId],
        );
        if (!a.rowCount) throw apiError(404, "not_found", "Asset not found.");
        const id = randomBytes(24).toString("base64url");
        await db.query(
          "INSERT INTO playback_ids(id,asset_id,policy) VALUES($1,$2,$3)",
          [id, req.params.id, req.body.policy],
        );
        return { id, policy: req.body.policy };
      });
      return reply.code(201).send({ data });
    },
  );
  const playbackParams = {
    type: "object",
    required: ["id", "playbackId"],
    properties: {
      ...uploadParams.properties,
      playbackId: idParams.properties.id,
    },
  };
  app.get<{ Params: { id: string; playbackId: string } }>(
    "/video/v1/assets/:id/playback-ids/:playbackId",
    { schema: { params: playbackParams, tags: ["Compatible Playback"] } },
    async (req) => {
      const data = await find(req.tenantId, req.params.id);
      const playback = data.playback_ids.find(
        (p: { id: string }) => p.id === req.params.playbackId,
      );
      if (!playback) throw apiError(404, "not_found", "Playback ID not found.");
      return { data: playback };
    },
  );
  app.delete<{ Params: { id: string; playbackId: string } }>(
    "/video/v1/assets/:id/playback-ids/:playbackId",
    { schema: { params: playbackParams, tags: ["Compatible Playback"] } },
    async (req, reply) => {
      await find(req.tenantId, req.params.id);
      const result = await pool.query(
        "DELETE FROM playback_ids WHERE id=$1 AND asset_id=$2",
        [req.params.playbackId, req.params.id],
      );
      if (!result.rowCount)
        throw apiError(404, "not_found", "Playback ID not found.");
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { id: string } }>(
    "/video/v1/playback-ids/:id",
    { schema: { params: idParams, tags: ["Compatible Playback"] } },
    async (req) => {
      const result = await pool.query(
        "SELECT p.id,p.policy,p.asset_id FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.tenant_id=$2 AND a.status NOT IN ('deleted','deleting')",
        [req.params.id, req.tenantId],
      );
      if (!result.rowCount)
        throw apiError(404, "not_found", "Playback ID not found.");
      const p = result.rows[0];
      return {
        data: {
          id: p.id,
          policy: p.policy,
          object: { type: "asset", id: p.asset_id },
        },
      };
    },
  );
}
