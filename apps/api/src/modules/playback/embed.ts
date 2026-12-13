import { nativePlaybackDescriptor } from "./native-playback.js";
import { loadClipWindow } from "../assets/instant-clips.js";
import {
  parseClipParameters,
  type ClipWindow,
} from "../../../../../packages/core/assets/instant-clips.js";
import { playbackAudioTracks } from "../assets/audio-descriptor.js";
import { playbackAnalytics } from "../analytics/playback.js";
import { collectionOrigin } from "../analytics/keys.js";
import { createPlaybackSigner } from "../../../../../packages/core/assets/playback.js";
import { isAudioOnly } from "../../../../../packages/core/assets/media.js";
import type { FastifyInstance } from "fastify";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { verifyPlaybackToken } from "../compatibility/signing.js";
import { decodeJwt } from "jose";
import { mintEmbedContext } from "../../../../../packages/core/assets/embed-context.js";
import { referrerOrigin } from "../../../../../packages/core/identity/restrictions.js";
import {
  parsePlaybackModifiers,
  playbackModifierKeys,
} from "../../../../../packages/core/assets/playback-modifiers.js";
import { apiError } from "../../shared/auth.js";
import type { Playback } from "../../../../../packages/player/src/VideoPlayer.js";

const bundle = new URL("../../../../../dist/embed/", import.meta.url);
const tokens = [
  "native-token",
  "playback-token",
  "thumbnail-token",
  "storyboard-token",
] as const;
export async function embedRoutes(app: FastifyInstance) {
  // A viewer descriptor: never returns administrative metadata, source keys or signing material.
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/playback/:id",
    { schema: { hide: true } },
    async (req, reply) => {
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
      const query = req.query;
      if (
        Object.keys(query).some(
          (key) =>
            key !== "embed-context" &&
            !tokens.includes(key as (typeof tokens)[number]) &&
            !playbackModifierKeys.includes(
              key as (typeof playbackModifierKeys)[number],
            ),
        ) ||
        Object.values(query).some(
          (value) => typeof value !== "string" || !value || value.length > 8192,
        )
      )
        throw apiError(
          400,
          "invalid_parameters",
          "Invalid playback parameters.",
        );
      if (query["native-token"]) {
        if (Object.keys(query).length !== 1)
          throw apiError(
            400,
            "invalid_parameters",
            "Do not mix native and compatible grants.",
          );
        const token = String(query["native-token"]);
        let grant;
        try {
          grant = await createPlaybackSigner(config.signingSecret).verify(
            token,
          );
        } catch {
          throw apiError(
            401,
            "unauthorized",
            "Invalid or expired playback token.",
          );
        }
        if (grant.playbackId !== req.params.id)
          throw apiError(403, "forbidden", "Grant does not match playback.");
        const asset = (
          await pool.query(
            "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND playback_id=$3 AND generation=$4 AND status='ready'",
            [grant.assetId, grant.tenantId, grant.playbackId, grant.generation],
          )
        ).rows[0];
        if (!asset) throw apiError(404, "not_found", "Playback not available.");
        return nativePlaybackDescriptor(
          asset,
          token,
          grant.expiresAt,
          grant.clip,
        );
      }
      const row = (
        await pool.query(
          "SELECT a.*,p.policy FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.status='ready'",
          [req.params.id],
        )
      ).rows[0];
      if (!row) throw apiError(404, "not_found", "Playback not available.");
      let expiresAt: string | undefined;
      const modifierQuery = playbackModifierKeys.some((key) =>
        Object.hasOwn(query, key),
      );
      let publicModifiers = "";
      let clip: ClipWindow | undefined,
        clipQuery = "";
      if (row.policy === "public") {
        if (
          Object.keys(query).some(
            (key) =>
              !playbackModifierKeys.includes(
                key as (typeof playbackModifierKeys)[number],
              ),
          )
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Public playback does not accept tokens.",
          );
        try {
          clip = await loadClipWindow(row, query);
          clipQuery = new URLSearchParams(
            Object.keys(parseClipParameters(query)).map((key) => [
              key,
              String(query[key]),
            ]),
          ).toString();
          publicModifiers = new URLSearchParams(
            Object.keys(parsePlaybackModifiers(query)).map((key) => [
              key,
              String(query[key]),
            ]),
          ).toString();
        } catch {
          throw apiError(
            400,
            "invalid_parameters",
            "Invalid playback modifiers.",
          );
        }
      } else {
        if (modifierQuery)
          throw apiError(
            400,
            "invalid_parameters",
            "Signed playback modifiers belong in the token.",
          );
        const grant = await verifyPlaybackToken(
          String(query["playback-token"] ?? ""),
          row.tenant_id,
          req.params.id,
          "v",
          req.headers,
          query["embed-context"] as string | undefined,
        );
        expiresAt = grant.expiresAt;
        clip = await loadClipWindow(
          row,
          (grant.playbackModifiers ?? {}) as Record<string, unknown>,
        );
        for (const [name, audience] of [
          ["thumbnail-token", "t"],
          ["storyboard-token", "s"],
        ] as const)
          if (query[name]) {
            const image = await verifyPlaybackToken(
              String(query[name]),
              row.tenant_id,
              req.params.id,
              audience,
              req.headers,
              query["embed-context"] as string | undefined,
            );
            if (audience === "s") {
              const imageClip = await loadClipWindow(row, image.imageOptions);
              if (JSON.stringify(imageClip) !== JSON.stringify(clip))
                throw apiError(
                  400,
                  "invalid_parameters",
                  "Storyboard and playback clip must match.",
                );
            }
          }
      }
      if (clip) {
        const live = await pool.query(
          "SELECT 1 FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND a.id=$2 AND a.generation=$3 AND a.status='ready'",
          [req.params.id, row.id, row.generation],
        );
        if (!live.rowCount)
          throw apiError(404, "not_found", "Playback not available.");
        if (row.policy === "signed")
          await verifyPlaybackToken(
            String(query["playback-token"] ?? ""),
            row.tenant_id,
            req.params.id,
            "v",
            req.headers,
            query["embed-context"] as string | undefined,
          );
      }
      const id = encodeURIComponent(req.params.id);
      const withToken = (path: string, name: (typeof tokens)[number]) =>
        `${config.publicUrl}${path}${query[name] ? "?token=" + encodeURIComponent(String(query[name])) + (query["embed-context"] ? "&embed-context=" + encodeURIComponent(String(query["embed-context"])) : "") : ""}`;
      const tracks = await pool.query(
        "SELECT id,name,language_code,text_type FROM text_tracks WHERE asset_id=$1 AND track_type='text' AND status='ready' ORDER BY created_at,id",
        [row.id],
      );
      const descriptor: Playback = {
        audioTracks: await playbackAudioTracks(row.id),
        ...(await playbackAnalytics(row.tenant_id, row.id, row.title)),
        playbackId: req.params.id,
        ...(clip ? { clip } : {}),
        url:
          withToken(`/stream/${id}.m3u8`, "playback-token") +
          (publicModifiers ? "?" + publicModifiers : ""),
        ...(expiresAt ? { expiresAt } : {}),
        ...(!isAudioOnly(row) &&
        (row.policy === "public" || query["thumbnail-token"])
          ? {
              posterUrl:
                withToken(`/image/${id}/thumbnail.jpg`, "thumbnail-token") +
                (clip && row.policy === "public"
                  ? "?time=" +
                    Math.min(
                      Number(row.duration) - 0.001,
                      (clip.start + clip.end) / 2,
                    )
                  : ""),
            }
          : {}),
        ...(!isAudioOnly(row) &&
        (row.policy === "public" || query["storyboard-token"])
          ? {
              storyboardUrl:
                withToken(`/image/${id}/storyboard.json`, "storyboard-token") +
                (clipQuery ? "?" + clipQuery : ""),
            }
          : {}),
        textTracks: tracks.rows.map((t) => ({
          ...t,
          url:
            withToken(`/stream/${id}/text/${t.id}.vtt`, "playback-token") +
            (clipQuery ? "?" + clipQuery : ""),
        })),
      };
      return descriptor;
    },
  );
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/embed/:id",
    { schema: { hide: true } },
    async (req, reply) => {
      const mediaOrigin = new URL(config.publicUrl).origin;
      const connectOrigins = new Set([mediaOrigin]);
      try {
        connectOrigins.add(collectionOrigin());
      } catch {
        /* Disabled analytics must not prevent playback. */
      }
      reply
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .header(
          "Content-Security-Policy",
          `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${[...connectOrigins].join(" ")}; img-src 'self' blob: ${mediaOrigin}; media-src blob: ${mediaOrigin}; worker-src blob:; base-uri 'none'; form-action 'none'`,
        );
      let embedContext: string | undefined;
      const supplied = (
        ["playback-token", "thumbnail-token", "storyboard-token"] as const
      )
        .map((name) => req.query[name])
        .filter((value): value is string => typeof value === "string");
      const restricted = supplied.some((value) => {
        try {
          return decodeJwt(value).playback_restriction_id !== undefined;
        } catch {
          return false;
        }
      });
      if (restricted) {
        if (
          req.query["native-token"] ||
          req.query["embed-context"] ||
          typeof req.query["playback-token"] !== "string"
        )
          throw apiError(
            400,
            "invalid_parameters",
            "Invalid restricted embed.",
          );
        const parent = (
          await pool.query(
            "SELECT a.tenant_id FROM playback_ids p JOIN assets a ON a.id=p.asset_id WHERE p.id=$1 AND p.policy='signed' AND a.status='ready'",
            [req.params.id],
          )
        ).rows[0];
        if (!parent)
          throw apiError(404, "not_found", "Playback not available.");
        const expiry: string[] = [];
        for (const [name, audience] of [
          ["playback-token", "v"],
          ["thumbnail-token", "t"],
          ["storyboard-token", "s"],
        ] as const) {
          const token = req.query[name];
          if (token === undefined) continue;
          if (typeof token !== "string" || token.length > 8192)
            throw apiError(400, "invalid_parameters", "Invalid embed token.");
          expiry.push(
            (
              await verifyPlaybackToken(
                token,
                parent.tenant_id,
                req.params.id,
                audience,
                req.headers,
              )
            ).expiresAt,
          );
        }
        embedContext = await mintEmbedContext({
          tenantId: parent.tenant_id,
          playbackId: req.params.id,

          tokens: supplied,
          referer: req.headers.referer,
          userAgent: req.headers["user-agent"],
          expiresAt: new Date(
            Math.max(...expiry.map(Date.parse)),
          ).toISOString(),
        });
        const parentOrigin = req.headers.referer
          ? referrerOrigin(req.headers.referer)
          : undefined;
        reply.header("Referrer-Policy", "origin");
        if (parentOrigin)
          reply.header(
            "Content-Security-Policy",
            String(reply.getHeader("Content-Security-Policy")) +
              `; frame-ancestors ${parentOrigin}`,
          );
      }
      try {
        let html = await readFile(new URL("index.html", bundle), "utf8");
        if (embedContext)
          html = html
            .replace(
              /(<meta\s+name="referrer"\s+content=")no-referrer("\s*\/?>)/,
              "$1origin$2",
            )
            .replace(
              "</head>",
              `<meta name="orilla-embed-context" content="${embedContext}"></head>`,
            );
        return reply.type("text/html").send(html);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw apiError(
          503,
          "embed_unavailable",
          "Build the iframe player with pnpm build:embed.",
        );
      }
    },
  );
  app.get<{ Params: { file: string } }>(
    "/embed-assets/:file",
    { schema: { hide: true } },
    async (req, reply) => {
      if (!/^[a-zA-Z0-9_-]+\.(js|css)$/.test(req.params.file))
        throw apiError(404, "not_found", "File not found.");
      try {
        const data = await readFile(
          fileURLToPath(new URL(`embed-assets/${req.params.file}`, bundle)),
        );
        return reply
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .header("X-Content-Type-Options", "nosniff")
          .type(
            req.params.file.endsWith(".css") ? "text/css" : "text/javascript",
          )
          .send(data);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw apiError(404, "not_found", "File not found.");
      }
    },
  );
}
