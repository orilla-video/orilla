import { SignJWT, jwtVerify } from "jose";
import type { FastifyInstance } from "fastify";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { s3 } from "../../../../../packages/core/infrastructure/storage.js";
import { DATA_VIEW_EXPORT_GRANT_SECONDS } from "../../../../../packages/core/data-view-exports.js";
import { apiError } from "../../shared/auth.js";

const audience = "orilla-data-view-export";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const signingKey = () => new TextEncoder().encode(config.signingSecret);

export async function dataViewExportLink(fileId: string, tenantId: string) {
  const issuedAt = Math.floor(Date.now() / 1000),
    expires = issuedAt + DATA_VIEW_EXPORT_GRANT_SECONDS;
  const token = await new SignJWT({ fileId, tenantId })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(audience)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expires)
    .sign(signingKey());
  return {
    path: `${config.publicUrl}/data-export/${fileId}.csv.gz?token=${encodeURIComponent(token)}`,
    download_expires_at: new Date(expires * 1000).toISOString(),
  };
}

async function grant(token: string, fileId: string) {
  try {
    const { payload } = await jwtVerify(token, signingKey(), {
      algorithms: ["HS256"],
      audience,
      requiredClaims: ["exp", "iat"],
    });
    if (
      payload.fileId !== fileId ||
      typeof payload.tenantId !== "string" ||
      !uuid.test(payload.tenantId)
    )
      throw Error("Invalid export scope");
    return { fileId, tenantId: payload.tenantId };
  } catch {
    throw apiError(
      401,
      "INVALID_EXPORT_GRANT",
      "The download link has expired or is invalid. Refresh your exports.",
    );
  }
}

async function available(id: string, tenantId: string) {
  const row = (
    await pool.query(
      `SELECT f.*,f.export_date::text AS export_day FROM data_view_export_files f JOIN tenants t ON t.id=f.tenant_id
    WHERE f.id=$1 AND f.tenant_id=$2 AND f.expires_at>now() AND f.generated_at IS NOT NULL
      AND (f.status='published' OR (f.status='obsolete' AND f.retire_at>now()))`,
      [id, tenantId],
    )
  ).rows[0];
  if (!row)
    throw apiError(
      404,
      "EXPORT_FILE_UNAVAILABLE",
      "This revision is no longer available. Refresh your exports.",
    );
  return row;
}

export async function dataViewExportDownloadRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    "/data-export/:id.csv.gz",
    { schema: { security: [], tags: ["Data exports"] } },
    async (req, reply) => {
      reply
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff");
      if (!uuid.test(req.params.id))
        throw apiError(404, "EXPORT_FILE_UNAVAILABLE", "File not found.");
      const query = new URL(req.url, config.publicUrl).searchParams;
      if (
        [...query.keys()].some((key) => key !== "token") ||
        query.getAll("token").length > 1
      )
        throw apiError(
          400,
          "INVALID_EXPORT_PARAMETERS",
          "The download only accepts one access token.",
        );
      const token = query.get("token") ?? "",
        claims = await grant(token, req.params.id),
        file = await available(claims.fileId, claims.tenantId);
      const controller = new AbortController(),
        timeout = setTimeout(() => controller.abort(), 30_000);
      timeout.unref();
      const abort = () => controller.abort();
      req.raw.once("aborted", abort);
      reply.raw.once("close", abort);
      let object;
      try {
        object = await s3.send(
          new GetObjectCommand({ Bucket: config.bucket, Key: file.object_key }),
          { abortSignal: controller.signal },
        );
      } catch (error) {
        controller.abort();
        if (
          (error as { name?: string }).name === "NoSuchKey" ||
          (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode === 404
        )
          throw apiError(
            404,
            "EXPORT_FILE_UNAVAILABLE",
            "The file was not found in storage.",
          );
        throw apiError(
          503,
          "EXPORT_STORAGE_UNAVAILABLE",
          "Storage is temporarily unavailable. Try again.",
        );
      } finally {
        clearTimeout(timeout);
      }
      try {
        // Reauthorize after storage latency: tenant deletion, retirement and expiry take effect before bytes leave the API.
        await grant(token, req.params.id);
        await available(claims.fileId, claims.tenantId);
        if (
          !object.Body ||
          object.ContentLength !== Number(file.compressed_bytes) ||
          object.ContentEncoding
        )
          throw apiError(
            502,
            "EXPORT_FILE_INTEGRITY",
            "The file does not match its published revision.",
          );
        return reply
          .type("application/gzip")
          .header("Content-Length", String(file.compressed_bytes))
          .header(
            "Content-Disposition",
            `attachment; filename="orilla-video-views-${file.export_day}-${file.id}.csv.gz"`,
          )
          .send(object.Body);
      } catch (error) {
        controller.abort();
        (
          object.Body as
            | (NodeJS.ReadableStream & { destroy?: () => void })
            | undefined
        )?.destroy?.();
        throw error;
      }
    },
  );
}
