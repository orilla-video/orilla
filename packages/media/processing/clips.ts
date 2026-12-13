import { config } from "../../core/infrastructure/config.js";
import { audioBitrate } from "../audio/audio.js";
import { normalizeCaptions } from "./captions.js";
import {
  probeSource,
  runMediaProcess,
  sourceFormats,
  videoTimingArgs,
  InvalidMediaError,
} from "./encode.js";
export function validateClipRange(
  start: number,
  end: number,
  duration = Infinity,
) {
  const tolerance =
    4 * Number.EPSILON * Math.max(1, Math.abs(start), Math.abs(end));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end - start + tolerance < 0.5 ||
    end > duration
  )
    throw new InvalidMediaError("Invalid clip range");
}
const seconds = (time: string) =>
  time.split(":").reduce((value, part) => value * 60 + Number(part), 0);
const stamp = (time: number) => {
  const ms = Math.max(0, Math.round(time * 1000));
  return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
/** Input is normalized/bounded VTT or SRT; empty output remains a valid track. */
export function clipCaptions(bytes: Uint8Array, start: number, end: number) {
  validateClipRange(start, end);
  const normalized = normalizeCaptions(bytes, { allowEmpty: true });
  const blocks = normalized.text
      .trimEnd()
      .split(/\n[ \t]*\n/)
      .slice(1),
    output: string[] = [];
  let cues = 0;
  for (const block of blocks) {
    if (/^(NOTE(?:[ \t]|\n|$)|STYLE(?:\n|$)|REGION(?:\n|$))/.test(block)) {
      output.push(block);
      continue;
    }
    const lines = block.split("\n"),
      index = lines[0].includes("-->") ? 0 : 1;
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/.exec(lines[index])!;
    const from = Math.max(seconds(timing[1]), start),
      to = Math.min(seconds(timing[2]), end);
    const fromMs = Math.round((from - start) * 1000),
      toMs = Math.round((to - start) * 1000);
    if (to <= from || toMs <= fromMs) continue;
    lines[index] =
      `${stamp(fromMs / 1000)} --> ${stamp(toMs / 1000)}${timing[3]}`;
    for (let i = index + 1; i < lines.length; i++)
      lines[i] = lines[i].replace(
        /<((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})>/g,
        (_match, time: string) => {
          const pointMs = Math.round((seconds(time) - start) * 1000);
          return pointMs > fromMs && pointMs < toMs
            ? `<${stamp(pointMs / 1000)}>`
            : "";
        },
      );
    output.push(lines.join("\n"));
    cues++;
  }
  return {
    text:
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n" +
      (output.length ? output.join("\n\n") + "\n" : ""),
    cues,
  };
}
/** Decode through the seek boundary, then encode an independently retained source. */
export async function trimVideo(
  input: string,
  output: string,
  start: number,
  end: number,
  signal?: AbortSignal,
) {
  validateClipRange(start, end);
  const source = await probeSource(input, signal);
  validateClipRange(start, end, source.duration);
  const width = Math.max(2, Math.floor(source.width / 2) * 2),
    height = Math.max(2, Math.floor(source.height / 2) * 2);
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
      "-ss",
      String(start),
      "-i",
      input,
      "-t",
      String(end - start),
      ...(source.hasVideo
        ? [
            "-map",
            "0:V:0",
            "-vf",
            `scale=${width}:${height},setsar=1`,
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
      ...(source.hasAudio
        ? [
            "-c:a",
            "aac",
            "-b:a",
            String(Math.max(256000, audioBitrate(source.audioChannels))),
            "-ar",
            "48000",
          ]
        : ["-an"]),
      "-sn",
      "-dn",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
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
