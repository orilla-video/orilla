import type { FastifyInstance } from "fastify";
import {
  createRendition,
  deleteRendition,
} from "../renditions/rendition-service.js";
import {
  staticRequest,
  uploadParams,
  type StaticRequest,
} from "../../../../../packages/contracts/mux.js";

export async function compatibleRenditionRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: StaticRequest }>(
    "/video/v1/assets/:id/static-renditions",
    {
      schema: {
        tags: ["Compatible Video"],
        params: uploadParams,
        body: staticRequest,
      },
    },
    async (req, reply) => {
      const data = await createRendition(
        req.tenantId,
        req.params.id,
        req.body,
        { compatibleOnly: true },
      );
      return reply.code(201).send({ data });
    },
  );
  app.delete<{ Params: { id: string; renditionId: string } }>(
    "/video/v1/assets/:id/static-renditions/:renditionId",
    {
      schema: {
        tags: ["Compatible Video"],
        params: {
          type: "object",
          required: ["id", "renditionId"],
          properties: {
            ...uploadParams.properties,
            renditionId: { type: "string", format: "uuid" },
          },
        },
      },
    },
    async (req, reply) => {
      await deleteRendition(
        req.tenantId,
        req.params.id,
        req.params.renditionId,
        { compatibleOnly: true },
      );
      return reply.code(204).send();
    },
  );
}
