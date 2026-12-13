import type { FastifyInstance } from "fastify";
import {
  reserveTextUpload,
  type TextUploadRequest,
} from "./text-upload-service.js";
import { ensureMultipart } from "./upload-service.js";
import { describeUpload } from "./upload-description.js";
import {
  uploadParams,
  trackMetadata,
} from "../../../../../packages/contracts/mux.js";
import { apiError } from "../../shared/auth.js";

export async function textUploadRoutes(app: FastifyInstance) {
  for (const path of [
    "/v1/assets/:id/text-uploads",
    "/video/v1/assets/:id/text-uploads",
  ]) {
    const basic = path.startsWith("/video/");
    app.post<{ Params: { id: string }; Body: TextUploadRequest }>(
      path,
      {
        preValidation: async (req) => {
          const b = req.body;
          if (
            b &&
            (
              [
                "filename",
                "contentType",
                "fingerprint",
                "text_type",
                "language_code",
                "name",
                "passthrough",
              ] as const
            ).some((k) => b[k] !== undefined && typeof b[k] !== "string")
          )
            throw apiError(
              400,
              "invalid_parameters",
              "Check the file details and language.",
            );
          if (b?.sizeBytes !== undefined && typeof b.sizeBytes !== "number")
            throw apiError(400, "invalid_parameters", "Invalid file size.");
          if (
            b?.closed_captions !== undefined &&
            typeof b.closed_captions !== "boolean"
          )
            throw apiError(
              400,
              "invalid_parameters",
              "Invalid subtitle option.",
            );
        },
        schema: {
          tags: ["Text uploads"],
          description:
            "Owned local SRT/WebVTT file reservation, at most5MiB. Requires a ready parent; processing starts after verified multipart completion. Not a public Mux endpoint.",
          security: basic ? [{ muxToken: [] }] : [{ apiKey: [] }],
          params: uploadParams,
          headers: {
            type: "object",
            required: ["idempotency-key"],
            properties: {
              "idempotency-key": { type: "string", format: "uuid" },
            },
          },
          body: {
            type: "object",
            additionalProperties: false,
            required: [
              "filename",
              "sizeBytes",
              "contentType",
              "fingerprint",
              "text_type",
              "language_code",
            ],
            properties: {
              ...trackMetadata.properties,
              filename: { type: "string", minLength: 1, maxLength: 255 },
              sizeBytes: {
                type: "integer",
                minimum: 1,
                maximum: 5 * 1024 * 1024,
              },
              contentType: { type: "string", maxLength: 100 },
              fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
              text_type: { type: "string", enum: ["subtitles", "chapters"] },
            },
          },
        },
      },
      async (req, reply) => {
        const u = await reserveTextUpload(
          req.tenantId,
          req.params.id,
          req.body,
          req.headers["idempotency-key"] as string,
        );
        if (!["creating", "uploading", "completed"].includes(u.status))
          throw apiError(
            409,
            "UPLOAD_CLOSED",
            "This upload is no longer active.",
          );
        const data = describeUpload(
          u.status === "completed" ? u : await ensureMultipart(u.id),
        );
        return reply
          .code(u.status === "completed" ? 200 : 201)
          .send(basic ? { data: { ...data, trackType: "text" } } : data);
      },
    );
  }
}
