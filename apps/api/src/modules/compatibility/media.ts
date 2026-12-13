import {
  clipParameterKeys,
  hasClip,
} from "../../../../../packages/core/assets/instant-clips.js";
import { languageTag } from "../../../../../packages/core/assets/language.js";
import {
  parsePlaybackModifiers,
  playbackModifierKeys,
  type PlaybackModifiers,
} from "../../../../../packages/core/assets/playback-modifiers.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../../packages/core/types.js";
import { serveMedia } from "../playback/media.js";
import { apiError } from "../../shared/auth.js";
import { verifyPlaybackToken } from "./signing.js";
export async function compatibleMediaRoutes(app: FastifyInstance) {
  const serve = async (
    req: FastifyRequest,
    reply: FastifyReply,
    id: string,
    file: string,
    audience: "v" | "t",
  ) => {
    const r = await pool.query<Asset & { policy: "public" | "signed" }>(
      "SELECT a.*,p.policy FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.status='ready'",
      [id],
    );
    if (!r.rowCount)
      throw apiError(404, "not_found", "Playback not available.");
    const staticFile =
      /^(highest|\d+p|capped-1080p|high|medium|low)\.mp4$|^audio\.m4a$/.test(
        file,
      );
    if (
      Object.keys(req.query as object).some(
        (key) =>
          key !== "token" &&
          key !== "embed-context" &&
          !(staticFile && key === "download") &&
          !(
            (file === "master.m3u8" ||
              clipParameterKeys.includes(
                key as (typeof clipParameterKeys)[number],
              )) &&
            (key === "default_subtitles_lang" ||
              playbackModifierKeys.includes(
                key as (typeof playbackModifierKeys)[number],
              ))
          ),
      )
    )
      throw apiError(
        400,
        "invalid_parameters",
        "Unsupported playback parameters.",
      );
    const token = (req.query as { token?: string }).token;
    const context = (req.query as { "embed-context"?: unknown })[
      "embed-context"
    ];
    if (
      context !== undefined &&
      (typeof context !== "string" || !context || context.length > 4096)
    )
      throw apiError(400, "invalid_parameters", "Invalid embed context.");
    let subtitleLanguage: string | undefined;
    let modifiers: PlaybackModifiers = {};
    const modifierQuery = playbackModifierKeys.some((key) =>
      Object.hasOwn(req.query as object, key),
    );
    const requested = (req.query as { default_subtitles_lang?: unknown })
      .default_subtitles_lang;
    if (r.rows[0].policy === "signed") {
      if (modifierQuery)
        throw apiError(
          400,
          "invalid_parameters",
          "Signed playback modifiers belong in the token.",
        );
      const grant = await verifyPlaybackToken(
        typeof token === "string" ? token : "",
        r.rows[0].tenant_id,
        id,
        audience,
        req.headers,
        context as string | undefined,
      );
      subtitleLanguage = grant.subtitleLanguage;
      modifiers = grant.playbackModifiers ?? {};
      if (requested !== undefined) {
        let canonical: string;
        try {
          canonical = languageTag(requested);
        } catch {
          throw apiError(
            400,
            "invalid_parameters",
            "Invalid subtitle language.",
          );
        }
        if (canonical !== subtitleLanguage)
          throw apiError(
            400,
            "invalid_parameters",
            "Subtitle language must match the signed token.",
          );
      }
    } else if (token !== undefined || context !== undefined) {
      throw apiError(
        400,
        "invalid_parameters",
        "Public playback does not accept tokens.",
      );
    } else if (requested !== undefined) {
      try {
        subtitleLanguage = languageTag(requested);
      } catch {
        throw apiError(400, "invalid_parameters", "Invalid subtitle language.");
      }
    }
    if (r.rows[0].policy === "public" && modifierQuery) {
      try {
        modifiers = parsePlaybackModifiers(
          req.query as Record<string, unknown>,
        );
      } catch {
        throw apiError(
          400,
          "invalid_parameters",
          "Invalid playback modifiers.",
        );
      }
    }
    let reauthorize = async () => {
      const live = await pool.query(
        "SELECT 1 FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.id=$2 AND a.generation=$3 AND a.status='ready'",
        [id, r.rows[0].id, r.rows[0].generation],
      );
      if (!live.rowCount)
        throw apiError(404, "not_found", "Playback not available.");
      if (r.rows[0].policy === "signed")
        await verifyPlaybackToken(
          typeof token === "string" ? token : "",
          r.rows[0].tenant_id,
          id,
          audience,
          req.headers,
          context as string | undefined,
        );
    };
    if (staticFile && hasClip(modifiers))
      throw apiError(403, "forbidden", "Full downloads are outside this clip.");
    if (staticFile) {
      const rendition = await pool.query(
        "SELECT output_prefix,generation AS export_generation,false AS legacy FROM static_renditions WHERE asset_id=$1 AND name=$2 AND status='ready' UNION ALL SELECT output_prefix,generation,true FROM legacy_mp4_exports WHERE asset_id=$1 AND mode<>'none' AND status='ready' AND asset_generation=$3 AND EXISTS(SELECT 1 FROM jsonb_array_elements(files) f WHERE f->>'name'=$2)",
        [r.rows[0].id, file, r.rows[0].generation],
      );
      if (!rendition.rowCount)
        throw apiError(404, "not_found", "Static rendition not ready.");
      r.rows[0].output_prefix = rendition.rows[0].output_prefix;
      r.rows[0].output_files = [file];
      const authorizeParent = reauthorize;
      reauthorize = async () => {
        await authorizeParent();
        if (!rendition.rows[0].legacy) {
          const live = await pool.query(
            "SELECT 1 FROM static_renditions WHERE asset_id=$1 AND name=$2 AND generation=$3 AND output_prefix=$4 AND status='ready'",
            [
              r.rows[0].id,
              file,
              rendition.rows[0].export_generation,
              rendition.rows[0].output_prefix,
            ],
          );
          if (!live.rowCount)
            throw apiError(404, "not_found", "Static rendition not available.");
          return;
        }
        const live = await pool.query(
          `SELECT 1 FROM playback_ids p JOIN assets a ON a.id=p.asset_id JOIN legacy_mp4_exports m ON m.asset_id=a.id
          WHERE p.id=$1 AND a.id=$2 AND a.generation=$3 AND a.status='ready' AND m.asset_generation=a.generation AND m.generation=$4 AND m.output_prefix=$5 AND m.status='ready' AND m.mode<>'none'
          AND EXISTS(SELECT 1 FROM jsonb_array_elements(m.files) f WHERE f->>'name'=$6)`,
          [
            id,
            r.rows[0].id,
            r.rows[0].generation,
            rendition.rows[0].export_generation,
            rendition.rows[0].output_prefix,
            file,
          ],
        );
        if (!live.rowCount)
          throw apiError(404, "not_found", "Legacy MP4 not available.");
      };
      const download = (req.query as { download?: unknown }).download;
      if (download !== undefined) {
        if (typeof download !== "string" || download.length > 200)
          throw apiError(
            400,
            "invalid_parameters",
            "Invalid download filename.",
          );
        const filename =
          (download.replace(/[^a-zA-Z0-9._-]/g, "_") || "video") +
          (file.endsWith(".m4a") ? ".m4a" : ".mp4");
        reply.header(
          "Content-Disposition",
          `attachment; filename="${filename}"`,
        );
      }
    }
    return serveMedia(
      req,
      reply,
      r.rows[0],
      file,
      (child) =>
        (() => {
          const url = new URL(
            `${config.publicUrl}/stream/${id}/${child.split("/").map(encodeURIComponent).join("/")}`,
          );
          if (token) {
            url.searchParams.set("token", String(token));
            if (context) url.searchParams.set("embed-context", String(context));
          } else
            for (const key of clipParameterKeys)
              if (modifiers[key] !== undefined)
                url.searchParams.set(
                  key,
                  String((req.query as Record<string, unknown>)[key]),
                );
          return url.href;
        })(),
      subtitleLanguage,
      reauthorize,
      modifiers,
    );
  };
  app.route<{ Params: { id: string } }>({
    method: ["GET", "HEAD"],
    url: "/stream/:id.m3u8",
    schema: { hide: true },
    handler: (req, reply) =>
      serve(req, reply, req.params.id, "master.m3u8", "v"),
  });
  app.route<{ Params: { id: string; "*": string } }>({
    method: ["GET", "HEAD"],
    url: "/stream/:id/*",
    schema: { hide: true },
    handler: (req, reply) => {
      if (!/\.(m3u8|mp4|m4a|m4s|vtt)$/.test(req.params["*"]))
        throw apiError(404, "not_found", "Media not found.");
      return serve(req, reply, req.params.id, req.params["*"], "v");
    },
  });
}
