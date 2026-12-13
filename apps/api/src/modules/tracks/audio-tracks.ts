import { withPendingTrackUploads } from "./track-upload-service.js";
import type { FastifyInstance } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import {
  audioTrackRequest,
  uploadParams,
  type AudioTrackRequest,
} from "../../../../../packages/contracts/mux.js";
import {
  createTextTrack,
  updateTextTrack,
  deleteTextTrack,
  type TrackPatch,
} from "./track-service.js";
import { apiError } from "../../shared/auth.js";

export async function listAudioTracks(tenant: string, assetId: string) {
  const parent = (
    await pool.query(
      "SELECT media_tracks,status FROM assets WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('deleting','deleted')",
      [assetId, tenant],
    )
  ).rows[0];
  if (!parent) throw apiError(404, "not_found", "Video not found.");
  const primary = (parent.media_tracks as Array<Record<string, unknown>>)
    .filter((t) => t.type === "audio" && t.primary === true)
    .map((t) => ({
      id: t.id,
      type: "audio",
      name: t.name ?? "Default",
      language_code: t.language_code,
      primary: true,
      status: t.status ?? "ready",
      max_channels: t.max_channels,
      duration: t.duration,
    }));
  const alternatives = (
    await pool.query(
      "SELECT compatible_track_data(id)||jsonb_build_object('error_code',error_code) AS data FROM text_tracks WHERE asset_id=$1 AND track_type='audio' AND status NOT IN ('deleting','deleted') ORDER BY created_at,id",
      [assetId],
    )
  ).rows.map((r) => r.data);
  return [
    ...primary,
    ...(await withPendingTrackUploads(assetId, alternatives)),
  ];
}

const validateStrings = (body: unknown) => {
  const value = body as Record<string, unknown> | null;
  if (
    value &&
    ["url", "name", "language_code", "passthrough"].some(
      (key) => value[key] !== undefined && typeof value[key] !== "string",
    )
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Check the audio language and details.",
    );
};
export async function audioTrackRoutes(app: FastifyInstance) {
  const params = {
    type: "object",
    required: ["id", "trackId"],
    properties: {
      ...uploadParams.properties,
      trackId: { type: "string", format: "uuid" },
    },
  };
  app.get<{ Params: { id: string } }>(
    "/v1/assets/:id/audio-tracks",
    { schema: { params: uploadParams, tags: ["audio tracks"] } },
    async (req) => ({
      data: await listAudioTracks(req.tenantId, req.params.id),
    }),
  );
  app.post<{ Params: { id: string }; Body: AudioTrackRequest }>(
    "/v1/assets/:id/audio-tracks",
    {
      preValidation: async (req) => validateStrings(req.body),
      schema: {
        params: uploadParams,
        body: audioTrackRequest,
        tags: ["audio tracks"],
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: { "idempotency-key": { type: "string", format: "uuid" } },
        },
      },
    },
    async (req, reply) =>
      reply.code(201).send({
        data: await createTextTrack(req.tenantId, req.params.id, req.body, {
          idempotencyKey: req.headers["idempotency-key"] as string,
        }),
      }),
  );
  app.patch<{ Params: { id: string; trackId: string }; Body: TrackPatch }>(
    "/v1/assets/:id/audio-tracks/:trackId",
    {
      preValidation: async (req) => validateStrings(req.body),
      schema: {
        params,
        tags: ["audio tracks"],
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 256 },
            language_code: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
      },
    },
    async (req) => ({
      data: await updateTextTrack(
        req.tenantId,
        req.params.id,
        req.params.trackId,
        req.body,
        false,
        "audio",
      ),
    }),
  );
  app.delete<{ Params: { id: string; trackId: string } }>(
    "/v1/assets/:id/audio-tracks/:trackId",
    { schema: { params, tags: ["audio tracks"] } },
    async (req, reply) => {
      await deleteTextTrack(
        req.tenantId,
        req.params.id,
        req.params.trackId,
        false,
        "audio",
      );
      return reply.code(204).send();
    },
  );
}
