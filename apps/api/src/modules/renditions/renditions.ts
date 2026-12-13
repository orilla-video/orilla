import type { FastifyInstance } from "fastify";
import {
  staticRequest,
  uploadParams,
  type StaticRequest,
} from "../../../../../packages/contracts/mux.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { createDownloadSigner } from "../../../../../packages/core/assets/downloads.js";
import { apiError } from "../../shared/auth.js";
import { serveMedia } from "../playback/media.js";
import {
  listRenditions,
  createRendition,
  deleteRendition,
  retryRendition,
  readyRendition,
  downloadStem,
} from "./rendition-service.js";
type Params = { id: string; renditionId: string };
const params = {
  type: "object",
  required: ["id", "renditionId"],
  properties: {
    ...uploadParams.properties,
    renditionId: { type: "string", format: "uuid" },
  },
};
export async function renditionRoutes(app: FastifyInstance) {
  const base = "/v1/assets/:id/renditions",
    signer = createDownloadSigner(config.signingSecret);
  app.get<{ Params: { id: string } }>(
    base,
    { schema: { params: uploadParams, tags: ["downloads"] } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return { data: await listRenditions(req.tenantId, req.params.id) };
    },
  );
  app.post<{ Params: { id: string }; Body: StaticRequest }>(
    base,
    {
      schema: {
        params: uploadParams,
        tags: ["downloads"],
        body: {
          ...staticRequest,
          properties: { resolution: staticRequest.properties.resolution },
        },
      },
    },
    async (req, reply) => {
      return reply.code(201).send({
        data: await createRendition(req.tenantId, req.params.id, req.body, {
          idempotent: true,
        }),
      });
    },
  );
  app.delete<{ Params: Params }>(
    base + "/:renditionId",
    { schema: { params, tags: ["downloads"] } },
    async (req, reply) => {
      await deleteRendition(
        req.tenantId,
        req.params.id,
        req.params.renditionId,
      );
      return reply.code(204).send();
    },
  );
  app.post<{ Params: Params }>(
    base + "/:renditionId/retry",
    {
      schema: {
        params,
        tags: ["downloads"],
        body: { type: "object", additionalProperties: false, properties: {} },
      },
    },
    async (req) => ({
      data: await retryRendition(
        req.tenantId,
        req.params.id,
        req.params.renditionId,
      ),
    }),
  );
  app.get<{ Params: Params }>(
    base + "/:renditionId/download",
    { schema: { params, tags: ["downloads"] } },
    async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
      const a = await readyRendition(
        req.tenantId,
        req.params.id,
        req.params.renditionId,
      );
      const grant = await signer.sign({
        assetId: a.id,
        tenantId: a.tenant_id,
        generation: a.generation,
        renditionId: a.rendition_id,
        renditionGeneration: a.rendition_generation,
      });
      return {
        url: `${config.publicUrl}/downloads/${a.id}/${a.rendition_id}?token=${encodeURIComponent(grant.token)}`,
        expiresAt: grant.expiresAt,
        filename:
          downloadStem(a.title, a.resolution) +
          (a.rendition_name.endsWith(".m4a") ? ".m4a" : ".mp4"),
      };
    },
  );
  app.route<{ Params: Params; Querystring: { token?: string } }>({
    method: ["GET", "HEAD"],
    url: "/downloads/:id/:renditionId",
    schema: {
      hide: true,
      params,
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: { token: { type: "string", maxLength: 4096 } },
      },
    },
    handler: async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
      const verifyGrant = async () => {
        try {
          return await signer.verify(req.query.token ?? "");
        } catch {
          throw apiError(
            401,
            "INVALID_GRANT",
            "The download link has expired or is invalid.",
          );
        }
      };
      const grant = await verifyGrant();
      if (
        grant.assetId !== req.params.id ||
        grant.renditionId !== req.params.renditionId
      )
        throw apiError(
          403,
          "GRANT_SCOPE",
          "Access outside the authorized file.",
        );
      const a = await readyRendition(
        grant.tenantId,
        grant.assetId,
        grant.renditionId,
      );
      if (
        a.generation !== grant.generation ||
        a.rendition_generation !== grant.renditionGeneration
      )
        throw apiError(404, "not_found", "File unavailable.");
      const filename =
        downloadStem(a.title, a.resolution) +
        (a.rendition_name.endsWith(".m4a") ? ".m4a" : ".mp4");
      const disposition = `attachment; filename="${filename}"`;
      reply.header("Content-Disposition", disposition);
      return serveMedia(
        req,
        reply,
        {
          ...a,
          output_prefix: a.rendition_prefix,
          output_files: [a.rendition_name],
        },
        a.rendition_name,
        () => {
          throw new Error("Static downloads contain no playlist references");
        },
        undefined,
        async () => {
          // Avoid attaching an error response to the previously authorized file.
          reply.removeHeader("Content-Disposition");
          await verifyGrant();
          const live = await readyRendition(
            grant.tenantId,
            grant.assetId,
            grant.renditionId,
          );
          if (
            live.generation !== a.generation ||
            live.rendition_generation !== a.rendition_generation ||
            live.rendition_prefix !== a.rendition_prefix ||
            live.rendition_name !== a.rendition_name
          )
            throw apiError(404, "not_found", "File unavailable.");
          reply.header("Content-Disposition", disposition);
        },
      );
    },
  });
}
