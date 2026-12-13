import { normalizationFilter, audioBitrate } from "../audio/audio.js";
import type { Variant } from "../../core/types.js";
import { config } from "../../core/infrastructure/config.js";
import {
  probeSource,
  runMediaProcess,
  sourceFormats,
  videoTimingArgs,
  cadenceFilter,
  InvalidMediaError,
} from "./encode.js";
/** High-quality editing export from retained source; not the delivery bitrate ladder. */
export async function encodeMaster(
  input: string,
  output: string,
  variants: Variant[],
  signal?: AbortSignal,
  normalizeAudio = false,
) {
  const source = await probeSource(input, signal),
    highest = [...variants].sort(
      (a, b) => b.width * b.height - a.width * a.height,
    )[0];
  if (source.hasVideo && (!highest || !highest.width || !highest.height))
    throw new InvalidMediaError("No stored video geometry");
  const audioFilter =
    source.hasAudio && normalizeAudio
      ? await normalizationFilter(input, signal)
      : undefined;
  const scale = source.hasVideo
    ? Math.min(highest.width / source.width, highest.height / source.height, 1)
    : 1;
  const width = Math.max(2, Math.floor((source.width * scale) / 2) * 2),
    height = Math.max(2, Math.floor((source.height * scale) / 2) * 2);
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
      ...(source.hasVideo
        ? [
            "-map",
            "0:V:0",
            "-vf",
            `scale=${width}:${height},setsar=1${cadenceFilter(highest)}`,
            ...videoTimingArgs,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-threads",
            "4",
            "-crf",
            "16",
            "-pix_fmt",
            "yuv420p",
          ]
        : ["-vn"]),
      ...(source.hasAudio ? ["-map", "0:a:0"] : []),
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
            String(Math.max(256000, audioBitrate(source.audioChannels))),
            "-ar",
            "48000",
            ...(audioFilter ? ["-af", audioFilter] : []),
          ]
        : ["-an"]),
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
      ...(source.hasVideo ? ["-map", "0:v:0"] : []),
      ...(source.hasAudio ? ["-map", "0:a:0"] : []),
      "-threads",
      "2",
      "-f",
      "null",
      "-",
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
}
