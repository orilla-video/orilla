import { normalizationFilter, audioBitrate } from "../audio/audio.js";
import { stat } from "node:fs/promises";
import { config } from "../../core/infrastructure/config.js";
import type { Variant } from "../../core/types.js";
import type { StaticRequest } from "../../contracts/mux.js";
import {
  videoTimingArgs,
  cadenceFilter,
  probeSource,
  runMediaProcess,
  sourceFormats,
} from "./encode.js";

export class SkippedRendition extends Error {}
export async function encodeStatic(
  input: string,
  output: string,
  resolution: StaticRequest["resolution"],
  variants: Variant[],
  signal?: AbortSignal,
  normalizeAudio = false,
) {
  const source = await probeSource(input, signal);
  const audioOnly = resolution === "audio-only";
  const highest = [...variants].sort(
    (a, b) => b.width * b.height - a.width * a.height,
  )[0];
  if (audioOnly && !source.hasAudio)
    throw new SkippedRendition("NO_AUDIO_TRACK");
  if (
    !audioOnly &&
    (!source.hasVideo || !highest || !highest.width || !highest.height)
  )
    throw new SkippedRendition("NO_VIDEO_RENDITION");
  let width = highest?.width ?? 0,
    height = highest?.height ?? 0;
  if (!audioOnly && resolution !== "highest") {
    const short = parseInt(resolution),
      long = Math.round((short * 16) / 9 / 2) * 2;
    const portrait = highest.height > highest.width;
    const boxWidth = portrait ? short : long,
      boxHeight = portrait ? long : short;
    // Explicit resolutions never exceed the available HLS geometry. Nonstandard aspect
    // ratio fitting is a local policy, not a claim about Mux's internal selector.
    if (boxWidth > highest.width || boxHeight > highest.height)
      throw new SkippedRendition("RESOLUTION_UNAVAILABLE");
    const ratio = Math.min(
      boxWidth / source.width,
      boxHeight / source.height,
      1,
    );
    width = Math.max(2, Math.floor((source.width * ratio) / 2) * 2);
    height = Math.max(2, Math.floor((source.height * ratio) / 2) * 2);
  }
  const audioFilter =
    source.hasAudio && normalizeAudio
      ? await normalizationFilter(input, signal)
      : undefined;
  const videoRate =
    resolution === "highest"
      ? Math.max(
          128000,
          (highest?.bandwidth ?? 0) -
            (source.hasAudio ? audioBitrate(source.audioChannels) : 0),
        )
      : Math.min(5000000, Math.max(400000, Math.round(width * height * 2.5)));
  await runMediaProcess(
    config.ffmpeg,
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-xerror",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      "-i",
      input,
      ...(audioOnly
        ? ["-map", "0:a:0", "-vn"]
        : [
            "-map",
            "0:V:0",
            ...(source.hasAudio ? ["-map", "0:a:0"] : []),
            "-vf",
            `scale=${width}:${height},setsar=1${cadenceFilter(highest)}`,
            ...videoTimingArgs,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-threads",
            "4",
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
            "-b:v",
            String(videoRate),
            "-maxrate",
            String(videoRate),
            "-bufsize",
            String(videoRate * 2),
          ]),
      "-sn",
      "-dn",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      ...(source.hasAudio
        ? [
            "-c:a",
            "aac",
            "-b:a",
            String(audioBitrate(source.audioChannels)),
            "-ar",
            "48000",
            ...(audioFilter ? ["-af", audioFilter] : []),
          ]
        : ["-an"]),
      "-movflags",
      "+faststart",
      output,
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
  await runMediaProcess(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      output,
      "-map",
      audioOnly ? "0:a:0" : "0:v:0",
      ...(!audioOnly && source.hasAudio ? ["-map", "0:a:0"] : []),
      "-threads",
      "2",
      "-f",
      "null",
      "-",
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
  const filesize = (await stat(output)).size;
  const resolutionTier = audioOnly
    ? "audio-only"
    : width * height <= 921600
      ? "720p"
      : width * height <= 2073600
        ? "1080p"
        : width * height <= 4194304
          ? "1440p"
          : "2160p";
  return {
    width: audioOnly ? null : width,
    height: audioOnly ? null : height,
    filesize,
    bitrate: Math.round((filesize * 8) / source.duration),
    resolutionTier,
  };
}
