import type { FastifyInstance } from "fastify";
import {
  textTrackRequest,
  trackMetadata,
  uploadParams,
  type TextTrackRequest,
} from "../../../../../packages/contracts/mux.js";
import {
  listTextTracks,
  createTextTrack,
  updateTextTrack,
  deleteTextTrack,
  type TrackPatch,
} from "./track-service.js";
export async function trackRoutes(app: FastifyInstance) {
  const params = {
    type: "object",
    required: ["id", "trackId"],
    properties: {
      ...uploadParams.properties,
      trackId: { type: "string", format: "uuid" },
    },
  };
  app.get<{ Params: { id: string } }>(
    "/v1/assets/:id/tracks",
    { schema: { params: uploadParams, tags: ["tracks"] } },
    async (req) => ({
      data: await listTextTracks(req.tenantId, req.params.id),
    }),
  );
  app.post<{ Params: { id: string }; Body: TextTrackRequest }>(
    "/v1/assets/:id/tracks",
    {
      schema: {
        params: uploadParams,
        body: textTrackRequest,
        tags: ["tracks"],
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
    "/v1/assets/:id/tracks/:trackId",
    { schema: { params, body: trackMetadata, tags: ["tracks"] } },
    async (req) => ({
      data: await updateTextTrack(
        req.tenantId,
        req.params.id,
        req.params.trackId,
        req.body,
      ),
    }),
  );
  app.delete<{ Params: { id: string; trackId: string } }>(
    "/v1/assets/:id/tracks/:trackId",
    { schema: { params, tags: ["tracks"] } },
    async (req, reply) => {
      await deleteTextTrack(req.tenantId, req.params.id, req.params.trackId);
      return reply.code(204).send();
    },
  );
}
