import { overlaysFromInputInfo } from "../../../../../packages/core/assets/overlays.js";
import {
  overlayList,
  assetSettings,
} from "../../../../../packages/contracts/mux.js";
import { uploadAcceptsBytes } from "../tracks/track-upload-service.js";
import type { FastifyInstance } from "fastify";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { apiError } from "../../shared/auth.js";
import { getUpload, type CreateUploadRequest } from "./upload-repository.js";
import {
  reserveUpload,
  ensureMultipart,
  signUploadOperation,
  completeUpload,
  cancelUpload,
} from "./upload-service.js";
import { describeUpload } from "./upload-description.js";
export { describeUpload } from "./upload-description.js";
export { ensureMultipart } from "./upload-service.js";

const uuidParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
};
export async function uploadRoutes(app: FastifyInstance) {
  app.post<{
    Body: CreateUploadRequest;
  }>(
    "/v1/uploads",
    {
      schema: {
        tags: ["uploads"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["filename", "sizeBytes", "contentType", "title"],
          properties: {
            max_resolution_tier: assetSettings.properties.max_resolution_tier,
            test: assetSettings.properties.test,
            normalize_audio: assetSettings.properties.normalize_audio,
            overlays: overlayList,
            filename: { type: "string", minLength: 1, maxLength: 255 },
            sizeBytes: {
              type: "integer",
              minimum: 1,
              maximum: config.maxBytes,
            },
            contentType: { type: "string", maxLength: 100 },
            title: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const idem = req.headers["idempotency-key"];
      if (typeof idem !== "string" || idem.length < 1 || idem.length > 200)
        throw apiError(
          400,
          "IDEMPOTENCY_REQUIRED",
          "Se necesita Idempotency-Key.",
        );
      const session = await reserveUpload(req.tenantId, req.body, idem);
      if (session.status === "completed")
        return reply.code(200).send(describeUpload(session));
      if (!["creating", "uploading"].includes(session.status))
        throw apiError(
          409,
          "UPLOAD_CLOSED",
          "This upload is no longer active.",
        );
      return reply
        .code(201)
        .send(describeUpload(await ensureMultipart(session.id)));
    },
  );
  for (const base of ["/v1/uploads", "/video/v1/track-uploads"]) {
    const trackOnly = base.startsWith("/video/");
    const security = trackOnly ? [{ muxToken: [] }] : [{ apiKey: [] }];
    const envelope = <T>(data: T) => (trackOnly ? { data } : data);
    app.get<{ Params: { id: string } }>(
      `${base}/:id`,
      { schema: { params: uuidParams, tags: ["uploads"], security } },
      async (req) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        if (trackOnly)
          return envelope({
            ...describeUpload(upload),
            trackType: upload.track_type,
          });
        return {
          ...describeUpload(upload),
          overlays: overlaysFromInputInfo(upload.input_info),
          test: upload.test,
          test_expires_at: upload.test_expires_at,
          normalize_audio: upload.normalize_audio,
          max_resolution_tier: upload.max_resolution_tier,
        };
      },
    );
    app.post<{
      Params: { id: string };
      Body: {
        method: string;
        key: string;
        uploadId?: string;
        partNumber?: number;
      };
    }>(
      `${base}/:id/sign`,
      {
        schema: {
          params: uuidParams,
          tags: ["uploads"],
          security,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["method", "key"],
            properties: {
              method: {
                type: "string",
                enum: ["POST", "PUT", "GET", "DELETE"],
              },
              key: { type: "string" },
              uploadId: { type: "string" },
              partNumber: { type: "integer", minimum: 1, maximum: 10000 },
            },
          },
        },
      },
      async (req) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        return envelope(
          await signUploadOperation(
            upload,
            req.body,
            base,
            req.headers.authorization!,
          ),
        );
      },
    );
    app.post<{ Params: { id: string } }>(
      `${base}/:id/prepare`,
      { schema: { params: uuidParams, tags: ["uploads"], security } },
      async (req) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        const data = describeUpload(await ensureMultipart(upload.id));
        return envelope(
          trackOnly ? { ...data, trackType: upload.track_type } : data,
        );
      },
    );
    app.post<{ Params: { id: string } }>(
      `${base}/:id/s3-create`,
      { schema: { params: uuidParams, hide: true } },
      async (req, reply) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        if (
          upload.status !== "uploading" ||
          new Date(upload.expires_at).getTime() <= Date.now() ||
          !(await uploadAcceptsBytes(upload))
        )
          throw apiError(409, "UPLOAD_CLOSED", "Session closed.");
        return reply
          .type("application/xml")
          .send(
            `<InitiateMultipartUploadResult><Bucket>${config.bucket}</Bucket><Key>${upload.object_key}</Key><UploadId>${upload.s3_id}</UploadId></InitiateMultipartUploadResult>`,
          );
      },
    );
    app.post<{ Params: { id: string } }>(
      `${base}/:id/complete`,
      { schema: { params: uuidParams, tags: ["uploads"], security } },
      async (req, reply) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        await completeUpload(upload);
        return reply.code(202).send(
          trackOnly
            ? {
                data: {
                  assetId: upload.asset_id,
                  trackId: upload.track_id,
                  status: "completed",
                },
              }
            : { assetId: upload.asset_id, status: "processing" },
        );
      },
    );
    app.delete<{ Params: { id: string } }>(
      `${base}/:id`,
      { schema: { params: uuidParams, tags: ["uploads"], security } },
      async (req, reply) => {
        const upload = await getUpload(req.tenantId, req.params.id, trackOnly);
        await cancelUpload(upload);
        return reply.code(202).send(envelope({ status: "deleting" }));
      },
    );
  }
}
