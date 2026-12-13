import type { FastifyInstance } from "fastify";
import { apiError } from "../../shared/auth.js";
import {
  textTrackRequest,
  trackMetadata,
  uploadParams,
  type TextTrackRequest,
  type TrackRequest,
  audioTrackRequest,
} from "../../../../../packages/contracts/mux.js";
import {
  createTextTrack,
  updateTextTrack,
  deleteTextTrack,
  type TrackPatch,
} from "../tracks/track-service.js";
type Params = { id: string; trackId: string };
export async function compatibleTrackRoutes(app: FastifyInstance) {
  const params = {
    type: "object",
    required: ["id", "trackId"],
    properties: {
      ...uploadParams.properties,
      trackId: { type: "string", format: "uuid" },
    },
  };
  app.post<{ Params: { id: string }; Body: TrackRequest }>(
    "/video/v1/assets/:id/tracks",
    {
      preValidation: async (req) => {
        const body = req.body as unknown as Record<string, unknown> | null;
        if (
          body?.type === "audio" &&
          ["url", "language_code", "name", "passthrough"].some(
            (key) => body[key] !== undefined && typeof body[key] !== "string",
          )
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Invalid audio track fields.",
          );
      },
      schema: {
        params: uploadParams,
        body: { oneOf: [textTrackRequest, audioTrackRequest] },
        tags: ["Compatible Tracks"],
      },
    },
    async (req, reply) =>
      reply.code(201).send({
        data: await createTextTrack(req.tenantId, req.params.id, req.body, {
          compatibleOnly: true,
        }),
      }),
  );
  app.patch<{ Params: Params; Body: TrackPatch }>(
    "/video/v1/assets/:id/tracks/:trackId",
    {
      preValidation: async (req) => {
        const body = req.body;
        if (
          body &&
          (["language_code", "name", "passthrough"] as const).some(
            (key) => body[key] !== undefined && typeof body[key] !== "string",
          )
        )
          throw apiError(400, "invalid_parameters", "Invalid track metadata.");
        if (
          body?.closed_captions !== undefined &&
          typeof body.closed_captions !== "boolean"
        )
          throw apiError(400, "invalid_parameters", "Invalid caption flag.");
      },
      schema: { params, body: trackMetadata, tags: ["Compatible Tracks"] },
    },
    async (req) => ({
      data: await updateTextTrack(
        req.tenantId,
        req.params.id,
        req.params.trackId,
        req.body,
        true,
      ),
    }),
  );
  app.delete<{ Params: Params }>(
    "/video/v1/assets/:id/tracks/:trackId",
    { schema: { params, tags: ["Compatible Tracks"] } },
    async (req, reply) => {
      await deleteTextTrack(
        req.tenantId,
        req.params.id,
        req.params.trackId,
        true,
      );
      return reply.code(204).send();
    },
  );
}
