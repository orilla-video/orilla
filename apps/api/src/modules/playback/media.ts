import { loadClipWindow } from "../assets/instant-clips.js";
import {
  clipMediaPlaylist,
  clipWebVtt,
  type ClipWindow,
} from "../../../../../packages/core/assets/instant-clips.js";
import { serveAssetImage } from "./image-response.js";
import {
  ImageParameterError,
  type ImageKind,
} from "../../../../../packages/media/processing/images.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import { s3 } from "../../../../../packages/core/infrastructure/storage.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import type { Asset } from "../../../../../packages/core/types.js";
import { Readable } from "node:stream";
import { sendMeteredMedia } from "./delivery-response.js";
import {
  createPlaybackSigner,
  rewritePlaylist,
  parseRange,
} from "../../../../../packages/core/assets/playback.js";
import { apiError } from "../../shared/auth.js";
import {
  modifyMasterPlaylist,
  type PlaybackModifiers,
} from "../../../../../packages/core/assets/playback-modifiers.js";
import {
  addAudioRenditions,
  type PrimaryAudio,
} from "../../../../../packages/core/assets/audio-playlist.js";
export async function mediaRoutes(app: FastifyInstance) {
  const signer = createPlaybackSigner(config.signingSecret);
  app.route<{
    Params: { playbackId: string; generation: string; "*": string };
    Querystring: { token: string };
  }>({
    method: ["GET", "HEAD"],
    url: "/media/:playbackId/:generation/*",
    schema: { hide: true },
    handler: async (req, reply) => {
      let grant;
      try {
        grant = await signer.verify(req.query.token ?? "");
      } catch {
        throw apiError(
          401,
          "INVALID_GRANT",
          "Video access has expired or is invalid.",
        );
      }
      if (
        grant.playbackId !== req.params.playbackId ||
        String(grant.generation) !== req.params.generation
      )
        throw apiError(
          403,
          "GRANT_SCOPE",
          "Access outside the authorized video.",
        );
      const r = await pool.query<Asset>(
        "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND playback_id=$3 AND generation=$4 AND status='ready'",
        [grant.assetId, grant.tenantId, grant.playbackId, grant.generation],
      );
      if (!r.rowCount) throw apiError(404, "NOT_FOUND", "Video unavailable.");
      const a = r.rows[0];
      const filename = req.params["*"];
      const image =
        /^images\/(thumbnail|storyboard)\.(jpg|png|webp|json|vtt)$/.exec(
          filename,
        );
      if (grant.clip && filename === "poster.jpg")
        throw apiError(403, "GRANT_SCOPE", "Image outside clip.");
      if (!image && Object.keys(req.query).some((key) => key !== "token"))
        throw apiError(
          400,
          "invalid_parameters",
          "Native playback parameters belong in the grant.",
        );
      if (image) {
        const { token, ...options } = req.query as Record<string, unknown>;
        if (grant.clip) {
          if (Object.keys(options).some((key) => key.startsWith("asset_")))
            throw apiError(
              400,
              "invalid_parameters",
              "Clip parameters belong in the grant.",
            );
          if (image[1] === "storyboard") {
            options.asset_start_time = grant.clip.start;
            options.asset_end_time = Math.min(
              grant.clip.end,
              Number(a.duration),
            );
          } else {
            options.time ??= Math.min(
              Number(a.duration) - 0.001,
              (grant.clip.start + grant.clip.end) / 2,
            );
            const time = Number(options.time);
            if (
              !Number.isFinite(time) ||
              time < grant.clip.start ||
              time >= Math.min(grant.clip.end, Number(a.duration))
            )
              throw apiError(403, "GRANT_SCOPE", "Image outside clip.");
          }
        }
        try {
          return await serveAssetImage(req, reply, {
            asset: a,
            kind: image[1] as ImageKind,
            extension: image[2],
            params: options,
            imageUrl: (format) =>
              `${config.publicUrl}/media/${grant.playbackId}/${grant.generation}/images/storyboard.${format}?token=${encodeURIComponent(String(token))}`,
            reauthorize: async () => {
              try {
                await signer.verify(String(token));
              } catch {
                throw apiError(
                  401,
                  "INVALID_GRANT",
                  "Video access has expired or is invalid.",
                );
              }
              const latest = await pool.query<Asset>(
                "SELECT * FROM assets WHERE id=$1 AND tenant_id=$2 AND generation=$3 AND status='ready'",
                [grant.assetId, grant.tenantId, grant.generation],
              );
              if (!latest.rowCount)
                throw apiError(404, "NOT_FOUND", "Video unavailable.");
              return latest.rows[0];
            },
          });
        } catch (error) {
          if (error instanceof ImageParameterError)
            throw apiError(400, "INVALID_IMAGE", "Invalid image parameters.");
          throw error;
        }
      }
      return serveMedia(
        req,
        reply,
        a,
        filename,
        (file) =>
          `${config.publicUrl}/media/${grant.playbackId}/${grant.generation}/${file.split("/").map(encodeURIComponent).join("/")}?token=${encodeURIComponent(req.query.token)}`,
        undefined,
        async () => {
          try {
            await signer.verify(req.query.token);
          } catch {
            throw apiError(
              401,
              "INVALID_GRANT",
              "Video access has expired or is invalid.",
            );
          }
          const live = await pool.query(
            "SELECT 1 FROM assets WHERE id=$1 AND tenant_id=$2 AND playback_id=$3 AND generation=$4 AND status='ready'",
            [grant.assetId, grant.tenantId, grant.playbackId, grant.generation],
          );
          if (!live.rowCount)
            throw apiError(404, "NOT_FOUND", "Video unavailable.");
        },
        undefined,
        grant.clip,
      );
    },
  });
}

export async function serveMedia(
  req: FastifyRequest,
  reply: FastifyReply,
  a: Asset,
  filename: string,
  fileUrl: (file: string) => string,
  subtitleLanguage?: string,
  reauthorize?: () => Promise<void>,
  modifiers?: PlaybackModifiers,
  clipWindow?: ClipWindow,
) {
  reply
    .header("Cache-Control", "private, no-store")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Content-Type-Options", "nosniff");
  clipWindow ??= await loadClipWindow(
    a,
    (modifiers ?? {}) as Record<string, unknown>,
  );
  if (
    clipWindow &&
    /\.(mp4|m4a)$/.test(filename) &&
    filename !== "init.mp4" &&
    !filename.endsWith("/init.mp4")
  )
    throw apiError(403, "forbidden", "Full downloads are outside this clip.");
  const presentationFile =
    /^presentation\/([-A-Za-z0-9_]+\/(?:index\.m3u8|init\.mp4|segment-\d+\.m4s))$/.exec(
      filename,
    );
  if (presentationFile) {
    const presentation = (
      await pool.query(
        "SELECT output_prefix,output_files FROM audio_presentations WHERE asset_id=$1 AND asset_generation=$2 AND status='ready'",
        [a.id, a.generation],
      )
    ).rows[0];
    if (!presentation)
      throw apiError(404, "not_found", "Audio presentation not available.");
    return serveMedia(
      req,
      reply,
      {
        ...a,
        output_prefix: presentation.output_prefix,
        output_files: presentation.output_files,
      },
      presentationFile[1],
      (file) => fileUrl("presentation/" + file),
      undefined,
      async () => {
        await reauthorize?.();
        const live = await pool.query(
          "SELECT 1 FROM audio_presentations p JOIN assets a ON a.id=p.asset_id WHERE a.id=$1 AND a.generation=$2 AND a.status='ready' AND p.status='ready' AND p.asset_generation=$2 AND p.output_prefix=$3",
          [a.id, a.generation, presentation.output_prefix],
        );
        if (!live.rowCount)
          throw apiError(404, "not_found", "Audio presentation not available.");
      },
      modifiers,
      clipWindow,
    );
  }
  const audioFile =
    /^audio\/([0-9a-f-]{36})\/(index\.m3u8|init\.mp4|segment-\d+\.m4s)$/.exec(
      filename,
    );
  if (audioFile) {
    const track = (
      await pool.query(
        "SELECT generation,output_prefix,output_files FROM text_tracks WHERE id::text=$1 AND asset_id=$2 AND track_type='audio' AND status='ready'",
        [audioFile[1], a.id],
      )
    ).rows[0];
    if (!track) throw apiError(404, "not_found", "Audio track not available.");
    const files = (track.output_files as string[])
      .filter((file) => file.startsWith("audio/"))
      .map((file) => file.slice(6));
    return serveMedia(
      req,
      reply,
      {
        ...a,
        output_prefix: track.output_prefix + "/audio",
        output_files: files,
      },
      audioFile[2],
      (file) => fileUrl(`audio/${audioFile[1]}/${file}`),
      undefined,
      async () => {
        await reauthorize?.();
        const live = await pool.query(
          "SELECT 1 FROM text_tracks WHERE id::text=$1 AND asset_id=$2 AND track_type='audio' AND status='ready' AND generation=$3 AND output_prefix=$4",
          [audioFile[1], a.id, track.generation, track.output_prefix],
        );
        if (!live.rowCount)
          throw apiError(404, "not_found", "Audio track not available.");
      },
      modifiers,
      clipWindow,
    );
  }
  const textFile = /^text\/([0-9a-f-]{36})\.(vtt|m3u8)$/.exec(filename);
  if (textFile) {
    const track = (
      await pool.query(
        "SELECT id,output_prefix FROM text_tracks WHERE id::text=$1 AND asset_id=$2 AND track_type='text' AND status='ready'",
        [textFile[1], a.id],
      )
    ).rows[0];
    if (!track) throw apiError(404, "NOT_FOUND", "Track unavailable.");
    if (textFile[2] === "m3u8") {
      const duration = clipWindow
        ? clipWindow.end - clipWindow.start
        : Number(a.duration);
      const playlist = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(duration))}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:${duration.toFixed(3)},\n${fileUrl(`text/${track.id}.vtt`)}\n#EXT-X-ENDLIST\n`;
      await reauthorize?.();
      reply
        .type("application/vnd.apple.mpegurl")
        .header("Content-Length", Buffer.byteLength(playlist));
      return sendMeteredMedia(
        req,
        reply,
        a,
        playlist,
        Buffer.byteLength(playlist),
        "manifest",
        { authorize: reauthorize },
      );
    }
    return serveMedia(
      req,
      reply,
      { ...a, output_prefix: track.output_prefix, output_files: ["track.vtt"] },
      "track.vtt",
      fileUrl,
      undefined,
      reauthorize,
      modifiers,
      clipWindow,
    );
  }
  if (
    !a.output_prefix ||
    !a.output_files.includes(filename) ||
    filename.includes("..") ||
    filename.includes("\\")
  )
    throw apiError(404, "NOT_FOUND", "File not found.");
  const key = `${a.output_prefix}/${filename}`;
  reply.header("Cache-Control", "private, no-store");
  reply.header("Referrer-Policy", "no-referrer");
  if (filename.endsWith(".m3u8")) {
    const object = await s3.send(
      new GetObjectCommand({ Bucket: config.bucket, Key: key }),
    );
    let text = await object.Body!.transformToString();
    const files = [...a.output_files];
    if (filename === "master.m3u8") {
      if (modifiers) text = modifyMasterPlaylist(text, modifiers);
      // Read both sides of the audio group in one database snapshot. Metadata
      // may change while storage is pending, including a rename between groups.
      const audio = (
        await pool.query(
          "SELECT t.id,t.name,t.language_code,t.audio_channels AS max_channels,a.media_tracks FROM assets a JOIN text_tracks t ON t.asset_id=a.id WHERE a.id=$1 AND a.generation=$2 AND a.status='ready' AND t.track_type='audio' AND t.status='ready' ORDER BY t.created_at,t.id",
          [a.id, a.generation],
        )
      ).rows;
      if (audio.length) {
        const primary = (
          audio[0].media_tracks as NonNullable<Asset["media_tracks"]>
        ).find((track) => track.type === "audio" && track.primary === true) as
          | PrimaryAudio
          | undefined;
        const result = addAudioRenditions(text, primary ?? {}, audio);
        text = result.text;
        files.push(...result.files);
      }
      const tracks = await pool.query(
        "SELECT id,name,language_code,closed_captions FROM text_tracks WHERE asset_id=$1 AND status='ready' AND text_type='subtitles' ORDER BY created_at,id",
        [a.id],
      );
      if (tracks.rowCount) {
        const language = subtitleLanguage?.toLowerCase();
        const selected = language
          ? (tracks.rows.find(
              (t) => t.language_code.toLowerCase() === language,
            ) ??
            (language.split("-")[0].length > 1
              ? tracks.rows.find(
                  (t) =>
                    t.language_code.split("-")[0].toLowerCase() ===
                    language.split("-")[0],
                )
              : undefined))
          : undefined;
        const autoGroups = new Set<string>();
        const media = tracks.rows.map((t) => {
          const file = `text/${t.id}.m3u8`;
          files.push(file);
          const group = t.language_code + ":" + Boolean(t.closed_captions),
            auto = !autoGroups.has(group) || t.id === selected?.id;
          autoGroups.add(group);
          return `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${t.name}",LANGUAGE="${t.language_code}",AUTOSELECT=${auto ? "YES" : "NO"},DEFAULT=${t.id === selected?.id ? "YES" : "NO"},FORCED=NO,URI="${file}"${t.closed_captions ? ',CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound"' : ""}`;
        });
        text = text
          .split("\n")
          .map((line) =>
            line.startsWith("#EXT-X-STREAM-INF:")
              ? line + ',SUBTITLES="subs"'
              : line,
          )
          .join("\n");
        text = text.replace("#EXTM3U\n", "#EXTM3U\n" + media.join("\n") + "\n");
      }
    }
    if (clipWindow && filename !== "master.m3u8")
      text = clipMediaPlaylist(text, clipWindow).text;
    const playlist = rewritePlaylist(text, filename, files, fileUrl);
    await reauthorize?.();
    reply
      .type("application/vnd.apple.mpegurl")
      .header("Content-Length", Buffer.byteLength(playlist));
    return sendMeteredMedia(
      req,
      reply,
      a,
      playlist,
      Buffer.byteLength(playlist),
      "manifest",
      { authorize: reauthorize },
    );
  }
  if (clipWindow && filename.endsWith(".vtt")) {
    const object = await s3.send(
      new GetObjectCommand({ Bucket: config.bucket, Key: key }),
    );
    const text = clipWebVtt(await object.Body!.transformToString(), clipWindow);
    await reauthorize?.();
    const bytes = Buffer.from(text);
    let range: ReturnType<typeof parseRange> | undefined;
    if (req.headers.range)
      try {
        range = parseRange(req.headers.range, bytes.length);
      } catch {
        return reply
          .code(416)
          .header("Content-Range", `bytes */${bytes.length}`)
          .send();
      }
    if (range)
      reply
        .code(206)
        .header(
          "Content-Range",
          `bytes ${range.start}-${range.end}/${bytes.length}`,
        );
    const body = range ? bytes.subarray(range.start, range.end + 1) : bytes;
    reply
      .type("text/vtt; charset=utf-8")
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", body.length);
    return sendMeteredMedia(req, reply, a, body, body.length, "text", {
      authorize: reauthorize,
      partial: !!range,
    });
  }
  if (clipWindow && /\.(m4s|mp4)$/.test(filename)) {
    const parent =
      filename.slice(0, filename.lastIndexOf("/") + 1) + "index.m3u8";
    if (!a.output_files.includes(parent))
      throw apiError(403, "forbidden", "Resource outside clip.");
    const manifest = await s3.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: `${a.output_prefix}/${parent}`,
      }),
    );
    const selected = clipMediaPlaylist(
      await manifest.Body!.transformToString(),
      clipWindow,
    );
    if (!selected.resources.has(filename.slice(filename.lastIndexOf("/") + 1)))
      throw apiError(403, "forbidden", "Resource outside clip.");
  }
  const metadata = await s3.send(
    new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
  );
  const size = metadata.ContentLength!;
  await reauthorize?.();
  reply
    // Range offsets describe these stored bytes, including through intermediaries.
    .header("Cache-Control", "private, no-store, no-transform")
    .header("Accept-Ranges", "bytes")
    .type(
      filename.endsWith(".vtt")
        ? "text/vtt; charset=utf-8"
        : filename.endsWith(".png")
          ? "image/png"
          : filename.endsWith(".webp")
            ? "image/webp"
            : filename.endsWith(".gif")
              ? "image/gif"
              : filename.endsWith(".jpg")
                ? "image/jpeg"
                : filename.endsWith(".m4s")
                  ? "video/iso.segment"
                  : filename.endsWith(".m4a")
                    ? "audio/mp4"
                    : "video/mp4",
    );
  let range: ReturnType<typeof parseRange> | undefined;
  if (req.headers.range) {
    try {
      range = parseRange(req.headers.range, size);
    } catch {
      return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    }
  }
  if (range)
    reply
      .code(206)
      .header("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  reply.header("Content-Length", range?.length ?? size);
  if (req.method === "HEAD") return reply.send();
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Range: range ? `bytes=${range.start}-${range.end}` : undefined,
    }),
  );
  const body = response.Body as NodeJS.ReadableStream & {
    destroy?: () => void;
  };
  const kind = filename.endsWith(".m4s")
    ? "segment"
    : filename.endsWith("init.mp4")
      ? "init"
      : filename === "master.mp4"
        ? "master"
        : /\.(mp4|m4a)$/.test(filename)
          ? "download"
          : /\.(jpg|png|webp|gif)$/.test(filename)
            ? "image"
            : "text";
  return sendMeteredMedia(
    req,
    reply,
    a,
    body as Readable,
    range?.length ?? size,
    kind,
    { objectKey: key, partial: !!range, authorize: reauthorize },
  );
}
