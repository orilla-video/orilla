import { normalizationFilter, audioBitrate } from "../audio/audio.js";
import { encodeAudioHls } from "../audio/audio-hls.js";
import { measuredAudioDuration } from "../audio/audio-duration.js";
import {
  runMediaProcess,
  InvalidMediaError,
  MediaProcessError,
  sourceFormats,
} from "./process.js";
export {
  runMediaProcess,
  InvalidMediaError,
  MediaProcessError,
  sourceFormats,
} from "./process.js";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../../core/infrastructure/config.js";
import type { MediaOutput, Variant } from "../../core/types.js";
import type { InputFile } from "../../core/assets/inputs.js";

async function probe(path: string, signal?: AbortSignal, allowHls = false) {
  const raw = await runMediaProcess(
    config.ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      allowHls ? `${sourceFormats},hls` : sourceFormats,
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      path,
    ],
    { signal, timeout: 90_000 },
  );
  let data: {
    streams?: Array<{
      codec_type: string;
      codec_name?: string;
      bits_per_sample?: number;
      bits_per_raw_sample?: string;
      channels?: number;
      sample_rate?: string;
      width?: number;
      height?: number;
      sample_aspect_ratio?: string;
      time_base?: string;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      duration?: string;
      disposition?: { attached_pic?: number };
      tags?: { rotate?: string };
      side_data_list?: Array<{ rotation?: number }>;
    }>;
    format?: {
      duration?: string;
      format_name?: string;
      tags?: { major_brand?: string };
    };
  };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InvalidMediaError("Invalid probe result");
  }
  const video = data.streams?.find(
    (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
  );
  const audio = data.streams?.find((s) => s.codec_type === "audio");
  const duration =
    !video && audio
      ? await measuredAudioDuration(
          path,
          Number(audio.sample_rate),
          signal,
          allowHls,
        )
      : Number(data.format?.duration ?? video?.duration ?? audio?.duration);
  const audioChannels = Number(audio?.channels ?? 0);
  if (
    (!video && !audio) ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > config.maxDuration ||
    (audio &&
      (!Number.isInteger(audioChannels) ||
        audioChannels < 1 ||
        audioChannels > 8))
  )
    throw new InvalidMediaError(
      "Valid audio or video within duration and channel limits is required",
    );
  const number = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const format = data.format?.format_name;
  const brand = data.format?.tags?.major_brand?.trim() ?? "";
  // FFprobe groups several containers under one demuxer; use the observed brand where known.
  const container =
    format === "mov,mp4,m4a,3gp,3g2,mj2"
      ? brand === "qt"
        ? "mov"
        : /^3gp/.test(brand)
          ? "3gp"
          : /^3g2/.test(brand)
            ? "3g2"
            : /^(mjp2|mj2)/.test(brand)
              ? "mj2"
              : /^(iso|mp4|avc1|M4|f4|MSNV|cmf|dash)/.test(brand)
                ? "mp4"
                : format
      : format;
  const inputFile: InputFile = {
    ...(container ? { container_format: container } : {}),
    tracks: (data.streams ?? [])
      .filter(
        (s) =>
          s.codec_type === "audio" ||
          s.codec_type === "subtitle" ||
          (s.codec_type === "video" && !s.disposition?.attached_pic),
      )
      .map((s) => {
        const track: NonNullable<InputFile["tracks"]>[number] = {
          type: s.codec_type === "subtitle" ? "text" : s.codec_type,
        };
        const d = !video && s === audio ? duration : number(s.duration);
        if (d !== undefined) track.duration = d;
        if (s.codec_name)
          track.encoding =
            ({ h264: "h.264", hevc: "h.265" } as Record<string, string>)[
              s.codec_name
            ] ?? s.codec_name;
        if (s.codec_type === "video") {
          if (number(s.width)) track.width = number(s.width);
          if (number(s.height)) track.height = number(s.height);
          const fps = rational(s.avg_frame_rate) || rational(s.r_frame_rate);
          if (fps) track.frame_rate = fps;
        } else if (s.codec_type === "audio") {
          if (number(s.channels)) track.channels = number(s.channels);
          if (number(s.sample_rate)) track.sample_rate = number(s.sample_rate);
          const bits =
            number(s.bits_per_raw_sample) ?? number(s.bits_per_sample);
          if (bits) track.sample_size = bits;
        }
        return track;
      }),
  };
  if (!video)
    return {
      duration,
      width: 0,
      height: 0,
      timeBase: 0,
      nominalFrameRate: 0,
      hasVideo: false,
      hasAudio: true,
      audioChannels,
      inputFile,
    };
  let width = Number(video?.width),
    height = Number(video?.height);
  if (width * height > 33_177_600)
    throw new InvalidMediaError("Source dimensions exceed limits");
  const sarParts = video?.sample_aspect_ratio?.split(":").map(Number);
  const sar =
    sarParts?.length === 2 && sarParts[0] > 0 && sarParts[1] > 0
      ? sarParts[0] / sarParts[1]
      : 1;
  // Normalize display geometry to square pixels by reducing one dimension, never enlarging coded pixels.
  if (sar >= 1) height /= sar;
  else width *= sar;
  const rotation = Number(
    video?.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ??
      video?.tags?.rotate ??
      0,
  );
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  if (
    !video ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > config.maxDuration ||
    !width ||
    !height ||
    width < 2 ||
    height < 2 ||
    width * height > 33_177_600
  )
    throw new InvalidMediaError(
      "A valid video track within duration and dimension limits is required",
    );
  return {
    duration,
    hasVideo: true,
    width,
    height,
    timeBase: rational(video.time_base),
    nominalFrameRate:
      rational(video.r_frame_rate) || rational(video.avg_frame_rate),
    hasAudio: Boolean(audio),
    audioChannels,
    inputFile,
  };
}
export function probeSource(path: string, signal?: AbortSignal) {
  return probe(path, signal);
}
export async function inspectInputFile(path: string, signal?: AbortSignal) {
  return (await probeSource(path, signal)).inputFile;
}
export function probeVideo(path: string): Promise<{
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
}> {
  return probe(path, undefined, true);
}

function rational(value?: string) {
  const [n, d] = (value ?? "").split("/").map(Number);
  return n > 0 && d > 0 && Number.isFinite(n / d) ? n / d : 0;
}

/** Scan decoded presentation timestamps in bounded memory; container averages hide VFR peaks. */
async function measuredCadence(
  path: string,
  metadata: { timeBase: number; nominalFrameRate: number },
  signal?: AbortSignal,
  allowHls = false,
) {
  let pending = "",
    first: number | undefined,
    previous: number | undefined,
    lastDuration = 0,
    minDelta = Infinity,
    count = 0;
  const line = (value: string) => {
    const fields = value.split(","),
      field = fields[0].trim();
    if (!/^-?\d+$/.test(field)) return; // ffprobe may append SEI side-data or blank records.
    const pts = Number(field);
    if (!Number.isSafeInteger(pts))
      throw new InvalidMediaError("Invalid video timestamp");
    if (previous !== undefined) {
      if (pts <= previous)
        throw new InvalidMediaError("Video timestamps must increase");
      minDelta = Math.min(minDelta, pts - previous);
    }
    first ??= pts;
    previous = pts;
    lastDuration = Number(fields[1]) || 0;
    count++;
  };
  await runMediaProcess(
    config.ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      allowHls ? `${sourceFormats},hls` : sourceFormats,
      "-select_streams",
      "V:0",
      "-show_frames",
      "-show_entries",
      "frame=best_effort_timestamp,duration",
      "-of",
      "csv=p=0",
      path,
    ],
    {
      signal,
      timeout: 3 * 60 * 60 * 1000,
      onStdout(chunk) {
        pending += chunk;
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          line(pending.slice(0, end));
          pending = pending.slice(end + 1);
        }
        if (pending.length > 8192)
          throw new InvalidMediaError("Invalid timestamp record");
      },
    },
  );
  if (pending) line(pending);
  if (!count || !(metadata.timeBase > 0))
    throw new InvalidMediaError("Video has no usable timestamps");
  const measured = Number.isFinite(minDelta)
    ? 1 / (minDelta * metadata.timeBase)
    : metadata.nominalFrameRate;
  // Millisecond containers round frame intervals. Snap only within one tick of a declared cadence.
  const nominal = metadata.nominalFrameRate;
  const rate =
    nominal > 0 &&
    Math.abs(1 / measured - 1 / nominal) <= metadata.timeBase * 1.001
      ? nominal
      : measured;
  if (!Number.isFinite(rate) || rate <= 0)
    throw new InvalidMediaError("Invalid video cadence");
  const span = (previous! - first!) * metadata.timeBase;
  const tail = lastDuration > 0 ? lastDuration * metadata.timeBase : 1 / rate;
  const measuredDuration = span + tail;
  // A 120 fps Matroska source can otherwise measure 120.04 because its last
  // frame duration was rounded to milliseconds. Only snap within one source tick.
  const average =
    nominal > 0 &&
    Math.abs(count / nominal - measuredDuration) <= metadata.timeBase * 1.001
      ? nominal
      : count / measuredDuration;
  return { max: rate, average };
}

// Keep decode and presentation order identical, then give muxers each actual frame interval.
// Otherwise x264's nominal packet durations truncate VFR HLS/MP4 timelines.
export const videoTimingArgs = [
  "-fps_mode",
  "passthrough",
  "-enc_time_base:v",
  "filter",
  "-bf",
  "0",
  "-bsf:v",
  String.raw`setts=duration=if(gt(NEXT_PTS\,PTS)\,NEXT_PTS-PTS\,DURATION)`,
];

export function cadenceFilter(
  variant: Pick<Variant, "frameRate" | "normalizedFrameRate">,
): string {
  const rate =
    variant.normalizedFrameRate ??
    (variant.frameRate === undefined ? 30 : undefined);
  return rate === undefined ? "" : `,fps=${rate}`;
}

export async function encodeVideo(
  inputPath: string,
  outputDir: string,
  options: {
    signal?: AbortSignal;
    maxResolutionTier?: "1080p" | "1440p" | "2160p";
    normalizeAudio?: boolean;
  } = {},
): Promise<MediaOutput> {
  const source = await probe(inputPath, options.signal);
  const audioFilter =
    source.hasAudio && options.normalizeAudio
      ? await normalizationFilter(inputPath, options.signal)
      : undefined;
  if (!source.hasVideo)
    return {
      ...(await encodeAudioHls(
        source,
        inputPath,
        outputDir,
        audioFilter,
        options.signal,
      )),
      inputFile: source.inputFile,
    };
  const sourceCadence = await measuredCadence(
    inputPath,
    source,
    options.signal,
  );
  const sourceRate = sourceCadence.max;
  await mkdir(outputDir, { recursive: true });
  const profiles = [
    { width: 640, height: 360, bitrate: 800_000 },
    { width: 854, height: 480, bitrate: 1_400_000 },
    { width: 1280, height: 720, bitrate: 2_800_000 },
    { width: 1920, height: 1080, bitrate: 5_000_000 },
    { width: 2560, height: 1440, bitrate: 9_000_000 },
    { width: 3840, height: 2160, bitrate: 16_000_000 },
  ].filter(
    (profile) =>
      profile.height <= parseInt(options.maxResolutionTier ?? "1080p"),
  );
  const largest = profiles.at(-1)!;
  const maxRatio = Math.min(
    1,
    largest.width / Math.max(source.width, source.height),
    largest.height / Math.min(source.width, source.height),
  );
  const highResolution =
    source.width * source.height * maxRatio * maxRatio > 2_073_600;
  // Own policy: >60 fps at 2K/4K becomes 60; Mux's exact normalization here is not public.
  const averageRate = sourceCadence.average;
  const normalizedFrameRate =
    averageRate < 5 - 0.001 || averageRate > 120 + 0.001
      ? 30
      : highResolution && averageRate > 60 + 0.001
        ? 60
        : undefined;
  const frameRate = normalizedFrameRate ?? sourceRate;
  const variants: Variant[] = [];
  for (const profile of profiles) {
    const portrait = source.height > source.width;
    const boxWidth = portrait ? profile.height : profile.width;
    const boxHeight = portrait ? profile.width : profile.height;
    const ratio = Math.min(
      1,
      boxWidth / source.width,
      boxHeight / source.height,
    );
    const width = Math.max(2, Math.floor((source.width * ratio) / 2) * 2);
    const height = Math.max(2, Math.floor((source.height * ratio) / 2) * 2);
    if (variants.some((v) => v.width === width && v.height === height))
      continue;
    const baseName = `v${Math.min(width, height)}`;
    const name = variants.some((v) => v.name === baseName)
      ? `${baseName}-${width}x${height}`
      : baseName;
    const bitrate = Math.round(
      profile.bitrate * Math.min(2, Math.max(1, frameRate / 30)),
    );
    const bandwidth =
      bitrate + (source.hasAudio ? audioBitrate(source.audioChannels) : 0);
    await mkdir(join(outputDir, name), { recursive: true });
    const args = [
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
      inputPath,
      "-map",
      "0:V:0",
      ...(source.hasAudio ? ["-map", "0:a:0"] : []),
      "-sn",
      "-dn",
      "-vf",
      `scale=${width}:${height},setsar=1${cadenceFilter({ frameRate, normalizedFrameRate })}`,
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
      String(bitrate),
      "-maxrate",
      String(bitrate),
      "-bufsize",
      String(bitrate * 2),
      "-g",
      String(Math.ceil(frameRate * 6)),
      "-keyint_min",
      String(Math.ceil(frameRate * 6)),
      "-sc_threshold",
      "0",
      "-force_key_frames",
      "expr:gte(t,n_forced*6)",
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
      join(outputDir, name, "segment-%05d.m4s"),
      join(outputDir, name, "index.m3u8"),
    ];
    await runMediaProcess(config.ffmpeg, args, {
      signal: options.signal,
      timeout: 3 * 60 * 60 * 1000,
    });
    const playlist = join(outputDir, name, "index.m3u8");
    const actualCadence = await measuredCadence(
      playlist,
      await probe(playlist, options.signal, true),
      options.signal,
      true,
    );
    variants.push({
      name,
      width,
      height,
      bandwidth,
      frameRate: actualCadence.max,
      ...(normalizedFrameRate ? { normalizedFrameRate } : {}),
    });
  }
  const master = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const v of variants)
    master.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth},RESOLUTION=${v.width}x${v.height},FRAME-RATE=${v.frameRate!.toFixed(3)}`,
      `${v.name}/index.m3u8`,
    );
  await writeFile(join(outputDir, "master.m3u8"), master.join("\n") + "\n");
  const posterRatio = Math.min(1, 640 / source.width, 640 / source.height);
  const posterWidth = Math.max(
    2,
    Math.floor((source.width * posterRatio) / 2) * 2,
  );
  const posterHeight = Math.max(
    2,
    Math.floor((source.height * posterRatio) / 2) * 2,
  );
  await runMediaProcess(
    config.ffmpeg,
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      "-ss",
      String(Math.min(1, source.duration / 2)),
      "-i",
      inputPath,
      "-map",
      "0:V:0",
      "-frames:v",
      "1",
      "-vf",
      `scale=${posterWidth}:${posterHeight},setsar=1`,
      "-threads",
      "1",
      join(outputDir, "poster.jpg"),
    ],
    { signal: options.signal },
  );
  const files = ["master.m3u8", "poster.jpg"];
  for (const v of variants) {
    const names = await readdir(join(outputDir, v.name));
    const playlist = await readFile(
      join(outputDir, v.name, "index.m3u8"),
      "utf8",
    );
    if (
      !playlist.includes("#EXT-X-ENDLIST") ||
      !playlist.includes('#EXT-X-MAP:URI="init.mp4"')
    )
      throw new InvalidMediaError("Incomplete HLS playlist");
    for (const ref of playlist
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("#"))) {
      if (
        !/^segment-\d+\.m4s$/.test(ref) ||
        !(await stat(join(outputDir, v.name, ref))).size
      )
        throw new InvalidMediaError("Invalid HLS segment reference");
    }
    // Decode every generated rendition, rather than merely trusting FFmpeg's exit code.
    await runMediaProcess(
      config.ffmpeg,
      [
        "-v",
        "error",
        "-nostdin",
        "-xerror",
        "-i",
        join(outputDir, v.name, "index.m3u8"),
        "-map",
        "0:v:0",
        ...(source.hasAudio ? ["-map", "0:a:0"] : []),
        "-threads",
        "2",
        "-f",
        "null",
        "-",
      ],
      { signal: options.signal, timeout: 3 * 60 * 60 * 1000 },
    );
    files.push(...names.map((name) => `${v.name}/${name}`));
  }
  return {
    directory: outputDir,
    files,
    duration: source.duration,
    variants,
    hasAudio: source.hasAudio,
    audioChannels: source.audioChannels,
    inputFile: source.inputFile,
  };
}
