import { createReadStream, createWriteStream } from "node:fs";
import { readFile, writeFile, rm, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { createDecipheriv } from "node:crypto";
import { config } from "../../core/infrastructure/config.js";
import { SourceError, type DownloadOptions } from "../processing/ingest.js";
import {
  unsupported,
  type HlsKey,
  type HlsMedia,
  type HlsResource,
} from "./hls-playlist.js";
import { runMediaProcess, sourceFormats } from "../processing/process.js";
export type HlsFetch = (
  url: string,
  limit?: number,
  extra?: Pick<DownloadOptions, "byteRange">,
) => Promise<{ path: string; size: number; resolved: string }>;
const input = (path: string) => [
  "-fflags",
  "+genpts",
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  sourceFormats,
  "-i",
  path,
];
const copyOutput = (path: string, maxBytes: number) => [
  "-map",
  "0:V:0?",
  "-map",
  "0:a:0?",
  "-c",
  "copy",
  "-sn",
  "-dn",
  "-map_metadata",
  "-1",
  "-map_chapters",
  "-1",
  "-avoid_negative_ts",
  "disabled",
  "-fs",
  String(maxBytes + 1),
  "-f",
  "matroska",
  path,
];
async function append(
  source: string,
  destination: string,
  signal: AbortSignal,
) {
  await pipeline(
    createReadStream(source),
    createWriteStream(destination, { flags: "a", mode: 0o600 }),
    { signal },
  );
}
/** Prove that each whole materialized segment contributes actual packets, not just a recognizable first file. */
async function inspectSegment(path: string, signal: AbortSignal) {
  const text = await runMediaProcess(
    config.ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      "-count_packets",
      "-show_data_hash",
      "sha256",
      "-show_entries",
      "stream=codec_type,codec_name,profile,level,pix_fmt,sample_fmt,channel_layout,width,height,sample_aspect_ratio,channels,sample_rate,extradata_hash,nb_read_packets:format=format_name",
      "-of",
      "json",
      path,
    ],
    { signal, timeout: 90000 },
  );
  const data = JSON.parse(text) as {
    format?: { format_name?: string };
    streams?: Array<{
      codec_type: string;
      codec_name?: string;
      profile?: string;
      level?: number;
      pix_fmt?: string;
      sample_fmt?: string;
      channel_layout?: string;
      extradata_hash?: string;
      width?: number;
      height?: number;
      sample_aspect_ratio?: string;
      channels?: number;
      sample_rate?: string;
      nb_read_packets?: string;
    }>;
  };
  const media =
    data.streams?.filter(
      (s) => s.codec_type === "video" || s.codec_type === "audio",
    ) ?? [];
  if (
    !media.length ||
    !media.some(
      (s) =>
        Number.isSafeInteger(Number(s.nb_read_packets)) &&
        Number(s.nb_read_packets) > 0,
    )
  )
    throw unsupported();
  return JSON.stringify({
    format: data.format?.format_name,
    tracks: media.map(({ nb_read_packets, extradata_hash, ...track }) => ({
      ...track,
      // MP4 initialization carries a stable decoder record. MPEG-TS extracts
      // in-band Annex B data whose trailing zero padding can vary per segment.
      ...(data.format?.format_name?.split(",").includes("mov")
        ? { extradata_hash }
        : {}),
    })),
  });
}
/** Initialization/discontinuity periods become normalized Matroska files, never untrusted concat inputs. */
export async function materializeHlsTrack(
  media: HlsMedia,
  root: string,
  name: string,
  fetch: HlsFetch,
  keys: Map<HlsKey, Buffer>,
  signal: AbortSignal,
  maxBytes: number,
) {
  const clear = async (resource: HlsResource) => {
    let key: Buffer | undefined;
    if (resource.key) {
      key = keys.get(resource.key);
      if (!key) {
        const body = await fetch(resource.key.url, 16);
        key = await readFile(body.path);
        if (key.length !== 16) throw unsupported();
        keys.set(resource.key, key);
        await rm(body.path, { force: true });
      }
    }
    const body = await fetch(resource.url, maxBytes, {
      byteRange: resource.range,
    });
    if (!key) return body.path;
    const output = body.path + ".clear",
      iv = resource.key!.iv
        ? Buffer.from(resource.key!.iv, "hex")
        : Buffer.from(resource.sequence.toString(16).padStart(32, "0"), "hex");
    try {
      await pipeline(
        createReadStream(body.path),
        createDecipheriv("aes-128-cbc", key, iv),
        createWriteStream(output, { flags: "wx", mode: 0o600 }),
        { signal },
      );
    } catch (error) {
      signal.throwIfAborted();
      throw unsupported();
    }
    await rm(body.path, { force: true });
    return output;
  };
  const maps = new Map<HlsResource, string>(),
    periods: string[] = [];
  let period: string | undefined,
    activeMap: HlsResource | undefined,
    signature: string | undefined,
    assembled = 0;
  const appendBounded = async (path: string, target: string) => {
    assembled += (await stat(path)).size;
    if (assembled > maxBytes) throw new SourceError("SOURCE_TOO_LARGE");
    await append(path, target, signal);
  };
  for (const segment of media.segments) {
    signal.throwIfAborted();
    let map: string | undefined;
    if (segment.map) {
      map = maps.get(segment.map);
      if (!map) {
        map = await clear(segment.map);
        maps.set(segment.map, map);
      }
    }
    if (!period || segment.discontinuity || activeMap !== segment.map) {
      period = join(root, `${name}-period-${periods.length}.bin`);
      periods.push(period);
      if (map) await appendBounded(map, period);
    }
    activeMap = segment.map;
    const body = await clear(segment),
      probe = map ? body + ".probe" : body;
    try {
      if (map) {
        await append(map, probe, signal);
        await append(body, probe, signal);
      }
      const current = await inspectSegment(probe, signal);
      if (signature !== undefined && signature !== current) throw unsupported();
      signature = current;
      await appendBounded(body, period);
    } finally {
      await rm(body, { force: true });
      if (map) await rm(probe, { force: true });
    }
  }
  if (periods.length === 1) return periods[0];
  const normalized: string[] = [];
  let stored = 0;
  for (const [at, period] of periods.entries()) {
    const output = join(root, `${name}-period-${at}.mkv`);
    await runMediaProcess(
      config.ffmpeg,
      [
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-xerror",
        ...input(period),
        ...copyOutput(output, maxBytes),
      ],
      { signal, timeout: 15 * 60000 },
    );
    stored += (await stat(output)).size;
    if (stored > maxBytes) throw new SourceError("SOURCE_TOO_LARGE");
    normalized.push(output);
    await rm(period, { force: true });
  }
  // Only generated filenames and Matroska files written above enter this script.
  // Child format_whitelist prevents nested concat/HLS hidden in any child content.
  const list = join(root, name + ".ffconcat");
  await writeFile(
    list,
    "ffconcat version 1.0\n" +
      normalized
        .map(
          (path) =>
            `file '${basename(path)}'\noption format_whitelist matroska\noption protocol_whitelist file,pipe\n`,
        )
        .join(""),
    { mode: 0o600 },
  );
  const result = join(root, name + "-joined.mkv");
  await runMediaProcess(
    config.ffmpeg,
    [
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-xerror",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      "concat,matroska",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      ...copyOutput(result, maxBytes),
    ],
    { signal, timeout: 15 * 60000 },
  );
  if ((await stat(result)).size > maxBytes)
    throw new SourceError("SOURCE_TOO_LARGE");
  return result;
}
