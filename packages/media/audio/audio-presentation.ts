import type { Variant } from "../../core/types.js";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../../core/infrastructure/config.js";
import { runMediaProcess, InvalidMediaError } from "../processing/process.js";
/** Repackage already encoded HLS; retain the primary's normalization and video samples. */
export async function splitAudioPresentation(
  inputRoot: string,
  variants: Variant[],
  outputRoot: string,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (
    !variants.length ||
    variants.some((v) => !/^[-A-Za-z0-9_]+$/.test(v.name))
  )
    throw new InvalidMediaError("Invalid presentation variants.");
  const files: string[] = [];
  async function copy(source: string, name: string, kind: "audio" | "video") {
    const folder = join(outputRoot, name);
    await mkdir(folder, { recursive: true });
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
        "file,crypto,data",
        "-i",
        join(inputRoot, source, "index.m3u8"),
        "-map",
        kind === "audio" ? "0:a:0" : "0:v:0",
        "-c",
        "copy",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-f",
        "hls",
        "-hls_time",
        "6",
        "-hls_playlist_type",
        "vod",
        "-hls_segment_type",
        "fmp4",
        "-hls_flags",
        "independent_segments",
        "-hls_fmp4_init_filename",
        "init.mp4",
        "-hls_segment_filename",
        join(folder, "segment-%05d.m4s"),
        join(folder, "index.m3u8"),
      ],
      { signal, timeout: 3 * 60 * 60 * 1000 },
    );
    files.push(...(await readdir(folder)).map((file) => `${name}/${file}`));
  }
  await copy(variants[0].name, "audio", "audio");
  for (const variant of variants)
    if (variant.width > 0 && variant.height > 0)
      await copy(variant.name, variant.name, "video");
  return files;
}
