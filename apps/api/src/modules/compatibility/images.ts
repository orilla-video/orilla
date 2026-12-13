import { clipParameterKeys } from "../../../../../packages/core/assets/instant-clips.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../../packages/core/types.js";
import {
  ImageParameterError,
  type ImageKind,
} from "../../../../../packages/media/processing/images.js";
import { verifyPlaybackToken } from "./signing.js";
import { serveAssetImage } from "../playback/image-response.js";
import { apiError } from "../../shared/auth.js";
async function authorize(
  req: FastifyRequest,
  id: string,
  audience: "t" | "g" | "s",
) {
  const row = (
    await pool.query<Asset & { policy: "public" | "signed" }>(
      "SELECT a.*,p.policy FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.status='ready'",
      [id],
    )
  ).rows[0];
  if (!row) throw apiError(404, "not_found", "Not Found");
  const query = req.query as Record<string, unknown>,
    { token, "embed-context": context, ...params } = query;
  if (
    context !== undefined &&
    (typeof context !== "string" || !context || context.length > 4096)
  )
    throw new ImageParameterError("Invalid embed context");
  if (row.policy === "public") {
    if (token !== undefined || context !== undefined)
      throw new ImageParameterError("Invalid parameter");
    return { asset: row, params, token: undefined };
  }
  if (Object.keys(params).length)
    throw new ImageParameterError("Invalid parameter");
  const grant = await verifyPlaybackToken(
    typeof token === "string" ? token : "",
    row.tenant_id,
    id,
    audience,
    req.headers,
    context as string | undefined,
  );
  return { asset: row, params: grant.imageOptions, token: token as string };
}
export async function compatibleImageRoutes(app: FastifyInstance) {
  app.route<{ Params: { id: string; file: string } }>({
    method: ["GET", "HEAD"],
    url: "/image/:id/:file",
    schema: { hide: true },
    handler: async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff");
      try {
        const match =
          /^(thumbnail|animated|storyboard)\.(jpg|png|webp|gif|vtt|json)$/.exec(
            req.params.file,
          );
        if (!match) throw apiError(404, "not_found", "Not Found");
        const kind = match[1] as ImageKind,
          extension = match[2],
          audience =
            kind === "thumbnail" ? "t" : kind === "animated" ? "g" : "s";
        const { asset, params, token } = await authorize(
          req,
          req.params.id,
          audience,
        );
        return await serveAssetImage(req, reply, {
          asset,
          kind,
          extension,
          params,
          imageUrl: (format) =>
            `${config.publicUrl}/image/${req.params.id}/storyboard.${format}${
              token
                ? "?token=" +
                  encodeURIComponent(token) +
                  ((req.query as Record<string, string>)["embed-context"]
                    ? "&embed-context=" +
                      encodeURIComponent(
                        (req.query as Record<string, string>)["embed-context"],
                      )
                    : "")
                : Object.keys(params).some((key) =>
                      clipParameterKeys.includes(
                        key as (typeof clipParameterKeys)[number],
                      ),
                    )
                  ? "?" +
                    new URLSearchParams(
                      Object.entries(params)
                        .filter(([key]) =>
                          clipParameterKeys.includes(
                            key as (typeof clipParameterKeys)[number],
                          ),
                        )
                        .map(([key, value]) => [key, String(value)]),
                    ).toString()
                  : ""
            }`,
          reauthorize: async () =>
            (await authorize(req, req.params.id, audience)).asset,
        });
      } catch (error) {
        if (error instanceof ImageParameterError)
          return reply.code(400).send({ code: 3, message: error.message });
        const e = error as { statusCode?: number; message?: string };
        if (e.statusCode === 404)
          return reply.code(404).send({ code: 5, message: "Not Found" });
        throw error;
      }
    },
  });
}
