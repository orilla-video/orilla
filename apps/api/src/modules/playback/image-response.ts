import { loadClipWindow } from "../assets/instant-clips.js";
import { createHash } from "node:crypto";
import { isAudioOnly } from "../../../../../packages/core/assets/media.js";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyRequest, FastifyReply } from "fastify";
import {
  pool,
  transaction,
} from "../../../../../packages/core/infrastructure/db.js";
import type { Asset } from "../../../../../packages/core/types.js";
import {
  normalizeImage,
  ImageParameterError,
  type ImageKind,
  type ImageMetadata,
} from "../../../../../packages/media/processing/images.js";
import { serveMedia } from "./media.js";
import { sendMeteredMedia } from "./delivery-response.js";
import { apiError } from "../../shared/auth.js";
function timestamp(seconds: number) {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}
export async function serveAssetImage(
  req: FastifyRequest,
  reply: FastifyReply,
  {
    asset,
    kind,
    extension,
    params,
    imageUrl,
    reauthorize,
  }: {
    asset: Asset;
    kind: ImageKind;
    extension: string;
    params: Record<string, unknown>;
    imageUrl: (format: string) => string;
    reauthorize: () => Promise<Asset>;
  },
) {
  reply
    .header("Cache-Control", "private, no-store")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Content-Type-Options", "nosniff");
  const metadata = extension === "json" || extension === "vtt";
  if (isAudioOnly(asset)) throw apiError(404, "not_found", "Not Found");
  if (metadata && kind !== "storyboard")
    throw new ImageParameterError("Invalid parameter");
  const optionsParams = { ...params };
  let format = extension;
  if (kind === "storyboard") {
    if (metadata)
      format =
        typeof optionsParams.format === "string" ? optionsParams.format : "jpg";
    // The same storyboard JWT may authorize both metadata and its referenced image.
    if (
      optionsParams.format !== undefined &&
      (typeof optionsParams.format !== "string" ||
        !["jpg", "png", "webp"].includes(optionsParams.format) ||
        (!metadata && optionsParams.format !== extension))
    )
      throw new ImageParameterError("Invalid parameter");
    delete optionsParams.format;
  }
  if (kind === "storyboard") {
    try {
      const window = await loadClipWindow(asset, optionsParams);
      if (window) {
        optionsParams.asset_start_time = window.start;
        optionsParams.asset_end_time = Math.min(
          window.end,
          Number(asset.duration),
        );
      }
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 400)
        throw new ImageParameterError("Invalid clip interval");
      throw error;
    }
  }
  const options = normalizeImage(
    kind,
    format,
    optionsParams,
    Number(asset.duration),
    asset.compat_settings.thumbnail_time,
  );
  const cacheKey = createHash("sha256")
    .update(JSON.stringify(options))
    .digest("hex");
  const id = await transaction(async (db) => {
    if (
      !(
        await db.query(
          "SELECT id FROM assets WHERE id=$1 AND generation=$2 AND status='ready' FOR UPDATE",
          [asset.id, asset.generation],
        )
      ).rowCount
    )
      throw apiError(404, "not_found", "Not Found");
    const existing = await db.query(
      "SELECT id,status,error_code,sent_at,processing_token,processing_started_at FROM image_cache WHERE asset_id=$1 AND generation=$2 AND cache_key=$3",
      [asset.id, asset.generation, cacheKey],
    );
    if (existing.rowCount) {
      const previous = existing.rows[0];
      if (
        previous.status === "errored" &&
        ["IMAGE_PROCESSING_FAILED", "ENVIRONMENT_DERIVED_LIMIT"].includes(
          previous.error_code,
        ) &&
        (!previous.processing_token ||
          new Date(previous.processing_started_at).getTime() <
            Date.now() - 300000) &&
        new Date(previous.sent_at).getTime() < Date.now() - 300000
      ) {
        const pending = (
          await db.query(
            "SELECT count(*)::integer AS count FROM image_cache WHERE asset_id=$1 AND status='preparing'",
            [asset.id],
          )
        ).rows[0].count;
        if (pending >= 8)
          throw apiError(429, "rate_limit", "Image generation limit reached.");
        await db.query(
          "UPDATE image_cache SET status='preparing',sent_at=NULL,error_code=NULL,processing_token=NULL,processing_started_at=NULL WHERE id=$1",
          [previous.id],
        );
      }
      return previous.id as string;
    }
    // Local bounded admission, independent of undocumented Mux quota accounting.
    const counts = (
      await db.query(
        "SELECT count(*)::integer AS total,count(*) FILTER(WHERE status='preparing')::integer AS pending FROM image_cache WHERE asset_id=$1",
        [asset.id],
      )
    ).rows[0];
    if (counts.total >= 256 || counts.pending >= 8)
      throw apiError(429, "rate_limit", "Image generation limit reached.");
    return (
      await db.query(
        "INSERT INTO image_cache(asset_id,generation,cache_key,options) VALUES($1,$2,$3,$4) RETURNING id",
        [asset.id, asset.generation, cacheKey, JSON.stringify(options)],
      )
    ).rows[0].id as string;
  });
  let row;
  const deadline = Date.now() + 25000;
  do {
    row = (
      await pool.query(
        "SELECT i.status,i.output_prefix,i.metadata,i.error_code FROM image_cache i JOIN assets a ON a.id=i.asset_id WHERE i.id=$1 AND a.status='ready' AND a.generation=i.generation",
        [id],
      )
    ).rows[0];
    if (!row) throw apiError(404, "not_found", "Not Found");
    if (row.status === "errored") {
      if (row?.error_code === "INVALID_PARAMETER")
        throw new ImageParameterError("Invalid parameter");
      throw apiError(503, "image_unavailable", "Image generation failed.");
    }
    if (row.status === "ready") break;
    if (req.raw.aborted || reply.raw.destroyed) return;
    if (Date.now() >= deadline) {
      reply.header("Retry-After", "2");
      throw apiError(
        503,
        "image_preparing",
        "Image is preparing. Retry shortly.",
      );
    }
    await delay(150);
  } while (true);
  // A render may outlive token expiry, key revocation, playback deletion or asset deletion.
  const latest = await reauthorize();
  if (latest.generation !== asset.generation)
    throw apiError(404, "not_found", "Not Found");
  if (metadata) {
    const url = imageUrl(format);
    const data = row.metadata as ImageMetadata;
    const body =
      extension === "json"
        ? JSON.stringify({
            url,
            tile_width: data.tile_width,
            tile_height: data.tile_height,
            duration: data.duration,
            tiles: data.tiles,
          })
        : "WEBVTT\n\n" +
          data
            .tiles!.map(
              (tile, i) =>
                `${timestamp(tile.start)} --> ${timestamp(data.tiles![i + 1]?.start ?? data.duration!)}\n${url}#xywh=${tile.x},${tile.y},${data.tile_width},${data.tile_height}\n`,
            )
            .join("\n");
    reply
      .type(
        extension === "json" ? "application/json" : "text/vtt; charset=utf-8",
      )
      .header("Content-Length", Buffer.byteLength(body));
    return sendMeteredMedia(
      req,
      reply,
      asset,
      body,
      Buffer.byteLength(body),
      "text",
      {
        authorize: async () => {
          const live = await reauthorize();
          if (live.generation !== asset.generation)
            throw apiError(404, "not_found", "Not Found");
        },
      },
    );
  }
  const filename = `image.${format}`;
  return serveMedia(
    req,
    reply,
    { ...asset, output_prefix: row.output_prefix, output_files: [filename] },
    filename,
    () => "",
    undefined,
    async () => {
      const live = await reauthorize();
      if (live.generation !== asset.generation)
        throw apiError(404, "not_found", "Not Found");
    },
  );
}
