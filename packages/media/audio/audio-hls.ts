import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../../core/infrastructure/config.js";
import type { MediaOutput } from "../../core/types.js";
import { audioBitrate } from "./audio.js";
import {
  runMediaProcess,
  sourceFormats,
  InvalidMediaError,
} from "../processing/process.js";

/** Audio has its own HLS variant; no invented video geometry or poster. */
export async function encodeAudioHls(
  source: { duration: number; audioChannels: number },
  input: string,
  directory: string,
  filter?: string,
  signal?: AbortSignal,
): Promise<MediaOutput> {
  const name = "audio",
    folder = join(directory, name),
    bandwidth = audioBitrate(source.audioChannels);
  await mkdir(folder, { recursive: true });
  const playlist = join(folder, "index.m3u8");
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
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-c:a",
      "aac",
      "-b:a",
      String(bandwidth),
      "-ar",
      "48000",
      ...(filter ? ["-af", filter] : []),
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
      playlist,
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
  const text = await readFile(playlist, "utf8"),
    segments = text
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("#"));
  if (
    !text.includes("#EXT-X-ENDLIST") ||
    !text.includes('#EXT-X-MAP:URI="init.mp4"') ||
    !segments.length ||
    !(await stat(join(folder, "init.mp4"))).size
  )
    throw new InvalidMediaError("Incomplete audio HLS");
  for (const ref of segments)
    if (
      !/^segment-\d+\.m4s$/.test(ref) ||
      !(await stat(join(folder, ref))).size
    )
      throw new InvalidMediaError("Invalid audio HLS segment");
  await runMediaProcess(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-protocol_whitelist",
      "file,crypto,data",
      "-i",
      playlist,
      "-map",
      "0:a:0",
      "-f",
      "null",
      "-",
    ],
    { signal, timeout: 3 * 60 * 60 * 1000 },
  );
  await writeFile(
    join(directory, "master.m3u8"),
    `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="mp4a.40.2"\naudio/index.m3u8\n`,
  );
  return {
    directory,
    files: [
      "master.m3u8",
      ...(await readdir(folder)).map((f) => `${name}/${f}`),
    ],
    duration: source.duration,
    variants: [{ name, width: 0, height: 0, bandwidth }],
    hasAudio: true,
    audioChannels: source.audioChannels,
  };
}
