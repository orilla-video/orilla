import type { FastifyInstance } from "fastify";
import {
  reserveAudioUpload,
  type AudioUploadRequest,
} from "./audio-upload-service.js";
import { ensureMultipart } from "./upload-service.js";
import { describeUpload } from "./upload-description.js";
import { uploadParams } from "../../../../../packages/contracts/mux.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { apiError } from "../../shared/auth.js";
export async function audioUploadRoutes(app: FastifyInstance) {
  for (const path of [
    "/v1/assets/:id/audio-uploads",
    "/video/v1/assets/:id/audio-uploads",
  ]) {
    const basic = path.startsWith("/video/");
    app.post<{ Params: { id: string }; Body: AudioUploadRequest }>(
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
                "language_code",
                "name",
              ] as const
            ).some((key) => b[key] !== undefined && typeof b[key] !== "string")
          )
            throw apiError(
              400,
              "invalid_parameters",
              "Check the file details and language.",
            );
          if (b?.sizeBytes !== undefined && typeof b.sizeBytes !== "number")
            throw apiError(400, "invalid_parameters", "Invalid file size.");
        },
        schema: {
          tags: ["audio tracks"],
          description:
            "Owned audio file reservation; not a public Mux endpoint.",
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
              "language_code",
            ],
            properties: {
              filename: { type: "string", minLength: 1, maxLength: 255 },
              sizeBytes: {
                type: "integer",
                minimum: 1,
                maximum: config.maxBytes,
              },
              contentType: { type: "string", maxLength: 100 },
              fingerprint: { type: "string", pattern: "^[a-f0-9]{64}$" },
              language_code: { type: "string", minLength: 1, maxLength: 64 },
              name: { type: "string", minLength: 1, maxLength: 256 },
            },
          },
        },
      },
      async (req, reply) => {
        const u = await reserveAudioUpload(
          req.tenantId,
          req.params.id,
          req.body,
          req.headers["idempotency-key"] as string,
        );
        if (u.status === "completed")
          return reply
            .code(200)
            .send(
              basic
                ? { data: { ...describeUpload(u), trackType: "audio" } }
                : describeUpload(u),
            );
        if (!["creating", "uploading"].includes(u.status))
          throw apiError(
            409,
            "UPLOAD_CLOSED",
            "This upload is no longer active.",
          );
        const data = describeUpload(await ensureMultipart(u.id));
        return reply
          .code(201)
          .send(basic ? { data: { ...data, trackType: "audio" } } : data);
      },
    );
  }
}
