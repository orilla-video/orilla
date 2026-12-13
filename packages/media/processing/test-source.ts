import { stat } from "node:fs/promises";
import { config } from "../../core/infrastructure/config.js";
import { audioBitrate } from "../audio/audio.js";
import {
  probeSource,
  runMediaProcess,
  sourceFormats,
  videoTimingArgs,
  InvalidMediaError,
} from "./encode.js";

// Fixed bitmap glyphs make the burned-in Orilla mark independent of host fonts.
const glyphs: Record<string, string[]> = {
  O: ["111", "101", "101", "101", "111"],
  R: ["110", "101", "110", "101", "101"],
  I: ["111", "010", "010", "010", "111"],
  L: ["100", "100", "100", "100", "111"],
  A: ["010", "101", "111", "101", "101"],
  T: ["111", "010", "010", "010", "010"],
  E: ["111", "100", "110", "100", "111"],
  S: ["111", "100", "111", "001", "111"],
};
function mark(width: number, height: number) {
  const label = "ORILLA TEST",
    units = label.length * 4 + 2;
  if (width < units || height < 9)
    return `drawbox=x=0:y=0:w=${Math.max(1, Math.floor(width / 2))}:h=${Math.max(1, Math.floor(height / 2))}:color=white:t=fill`;
  const scale = Math.max(1, Math.floor(Math.min(width / units, height / 12))),
    filters = [
      `drawbox=x=0:y=0:w=${units * scale}:h=${7 * scale}:color=black:t=fill`,
    ];
  [...label].forEach((letter, index) =>
    glyphs[letter]?.forEach((row, y) =>
      [...row].forEach((pixel, x) => {
        if (pixel === "1")
          filters.push(
            `drawbox=x=${(index * 4 + x + 1) * scale}:y=${(y + 1) * scale}:w=${scale}:h=${scale}:color=white:t=fill`,
          );
      }),
    ),
  );
  return filters.join(",");
}
/** Produces the private canonical input used by every test asset derivative. */
export async function prepareTestSource(
  input: string,
  output: string,
  signal?: AbortSignal,
) {
  const source = await probeSource(input, signal),
    width = Math.max(2, Math.floor(source.width / 2) * 2),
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
      "-i",
      input,
      "-t",
      String(Math.min(source.duration, 10)),
      ...(source.hasVideo
        ? [
            "-map",
            "0:V:0",
            "-vf",
            `scale=${width}:${height},setsar=1,fps=30,${mark(width, height)}`,
            ...videoTimingArgs,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-threads",
            "4",
            "-crf",
            "16",
            "-pix_fmt",
            "yuv420p",
          ]
        : ["-vn"]),
      ...(source.hasAudio
        ? [
            "-map",
            "0:a:0",
            "-c:a",
            "aac",
            "-b:a",
            String(audioBitrate(source.audioChannels)),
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
      "-movflags",
      "+faststart",
      output,
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
  if (!(await stat(output)).size) throw new Error("Empty test source.");
  // Sparse input packets may extend past -t even when their start timestamp fits.
  // The fixed test cadence bounds the final packet; reject an unbounded result.
  const actual = await probeSource(output, signal);
  if (actual.duration > Math.min(source.duration, 10) + 1 / 30 + 0.001)
    throw new InvalidMediaError("Test source exceeds duration cap.");
  return { sourceDuration: source.duration, inputFile: source.inputFile };
}
