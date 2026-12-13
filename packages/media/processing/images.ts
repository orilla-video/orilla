import {
  parseClipParameters,
  hasClip,
  clipParameterKeys,
} from "../../core/assets/instant-clips.js";
import { stat } from "node:fs/promises";
import { config } from "../../core/infrastructure/config.js";
import { probeSource, runMediaProcess, sourceFormats } from "./encode.js";
export type ImageKind = "thumbnail" | "animated" | "storyboard";
export interface ImageOptions {
  kind: ImageKind;
  format: string;
  time?: number;
  width?: number;
  height?: number;
  rotate?: number;
  fit_mode?: string;
  flip_h?: boolean;
  flip_v?: boolean;
  start?: number;
  end?: number;
  fps?: number;
  duration: number;
}
export interface ImageMetadata {
  width: number;
  height: number;
  duration?: number;
  tile_width?: number;
  tile_height?: number;
  tiles?: Array<{ start: number; x: number; y: number }>;
}
export class ImageParameterError extends Error {}
export const imageClaims = {
  t: ["time", "width", "height", "rotate", "fit_mode", "flip_h", "flip_v"],
  g: ["start", "end", "width", "height", "fps"],
  s: ["format", ...clipParameterKeys],
} as const;
/** Bounds and rounding below are local admission policies, not inferred Mux internals. */
export function normalizeImage(
  kind: ImageKind,
  format: string,
  params: Record<string, unknown>,
  duration: number,
  defaultTime?: number,
): ImageOptions {
  const fail = () => {
    throw new ImageParameterError("Invalid parameter");
  };
  if (!Number.isFinite(duration) || duration <= 0) fail();
  const allowed =
    kind === "thumbnail"
      ? imageClaims.t
      : kind === "animated"
        ? imageClaims.g
        : clipParameterKeys;
  if (
    Object.keys(params).some((k) => !(allowed as readonly string[]).includes(k))
  )
    fail();
  if (
    !(kind === "animated" ? ["gif", "webp"] : ["jpg", "png", "webp"]).includes(
      format,
    )
  )
    fail();
  const number = (
    key: string,
    min: number,
    max: number,
    integer = false,
  ): number | undefined => {
    const raw = params[key];
    if (raw === undefined) return;
    if (
      typeof raw !== "number" &&
      (typeof raw !== "string" || !/^\d+(?:\.\d+)?$/.test(raw))
    )
      return fail();
    const n = Number(raw);
    if (
      !Number.isFinite(n) ||
      n < min ||
      n > max ||
      (integer && !Number.isInteger(n))
    )
      return fail();
    return n;
  };
  const bool = (key: string) => {
    const raw = params[key];
    if (raw === undefined) return false;
    if (raw === true || raw === "true") return true;
    if (raw === false || raw === "false") return false;
    return fail();
  };
  const result: ImageOptions = { kind, format, duration };
  if (kind === "storyboard") {
    try {
      const clip = parseClipParameters(params);
      if (hasClip(clip)) {
        result.start = clip.asset_start_time ?? 0;
        result.end = Math.min(clip.asset_end_time ?? duration, duration);
        if (result.start >= result.end) fail();
        result.duration = result.end - result.start;
      }
    } catch {
      fail();
    }
    return result;
  }
  result.width = number("width", 1, kind === "animated" ? 640 : 4096, true);
  result.height = number("height", 1, kind === "animated" ? 640 : 4096, true);
  if (kind === "animated") {
    result.start = number("start", 0, duration) ?? 0;
    result.end =
      number("end", 0, duration) ?? Math.min(duration, result.start + 5);
    if (result.end - result.start < 0.25 || result.end - result.start > 10)
      fail();
    result.fps = number("fps", 1, 30, true) ?? 15;
    if (!result.width && !result.height) result.width = 320;
    return result;
  }
  result.time = number("time", 0, duration) ?? defaultTime ?? duration / 2;
  if (result.time >= duration || result.time < 0) fail();
  result.rotate = number("rotate", 90, 270, true);
  if (result.rotate !== undefined && ![90, 180, 270].includes(result.rotate))
    fail();
  const fit = params.fit_mode ?? "preserve";
  if (
    typeof fit !== "string" ||
    !["preserve", "stretch", "crop", "pad"].includes(fit)
  )
    throw new ImageParameterError("Unrecognized fit-mode");
  if (fit !== "preserve" && (!result.width || !result.height)) fail();
  result.fit_mode = fit;
  result.flip_h = bool("flip_h");
  result.flip_v = bool("flip_v");
  return result;
}
class MissingImageFrame extends Error {}
export async function renderImage(
  input: string,
  output: string,
  options: ImageOptions,
  signal?: AbortSignal,
): Promise<ImageMetadata> {
  try {
    return await renderImageAttempt(input, output, options, signal, false);
  } catch (error) {
    if (!(error instanceof MissingImageFrame) || options.kind !== "thumbnail")
      throw error;
    // Sparse/VFR or audio-longer-than-video inputs can have no frame after the fast
    // seek. Decode from the start only in that case, retaining the last video frame.
    return renderImageAttempt(input, output, options, signal, true);
  }
}
async function renderImageAttempt(
  input: string,
  output: string,
  options: ImageOptions,
  signal: AbortSignal | undefined,
  fromStart: boolean,
): Promise<ImageMetadata> {
  const source = await probeSource(input, signal);
  let sw = Math.floor(source.width),
    sh = Math.floor(source.height);
  const seek =
    options.kind === "thumbnail"
      ? fromStart
        ? 0
        : Math.max(0, options.time! - 1)
      : options.start;
  const filters = [
    ...(options.kind === "thumbnail"
      ? [
          `tpad=stop_mode=clone:stop_duration=${fromStart ? options.duration : 1}`,
          `trim=start=${options.time! - seek!}`,
        ]
      : []),
    `scale=${sw}:${sh}`,
    "setsar=1",
  ];
  if (options.rotate === 90) {
    filters.push("transpose=clock");
    [sw, sh] = [sh, sw];
  }
  if (options.rotate === 180) filters.push("hflip", "vflip");
  if (options.rotate === 270) {
    filters.push("transpose=cclock");
    [sw, sh] = [sh, sw];
  }
  let width = options.width,
    height = options.height,
    metadata: ImageMetadata;
  if (options.kind === "storyboard") {
    const ratio = Math.min(160 / sw, 160 / sh);
    const tw = Math.max(1, Math.floor(sw * ratio)),
      th = Math.max(1, Math.floor(sh * ratio));
    const count = options.duration < 900 ? 50 : 100,
      columns = 10,
      rows = count / columns,
      interval = options.duration / count;
    width = tw * columns;
    height = th * rows;
    filters.push(
      "setpts=PTS-STARTPTS",
      `scale=${tw}:${th}`,
      `tpad=stop_mode=clone:stop_duration=${interval}`,
      `fps=${count / options.duration}:start_time=0:round=down`,
      `tile=${columns}x${rows}:nb_frames=${count}`,
    );
    metadata = {
      width,
      height,
      tile_width: tw,
      tile_height: th,
      duration: options.duration,
      tiles: Array.from({ length: count }, (_, i) => ({
        start: i * interval,
        x: (i % columns) * tw,
        y: Math.floor(i / columns) * th,
      })),
    };
  } else {
    if (width && height && (options.fit_mode ?? "preserve") === "preserve") {
      const ratio = Math.min(width / sw, height / sh);
      width = Math.max(1, Math.floor(sw * ratio));
      height = Math.max(1, Math.floor(sh * ratio));
    } else if (width && !height)
      height = Math.max(1, Math.floor((width * sh) / sw));
    else if (height && !width)
      width = Math.max(1, Math.floor((height * sw) / sh));
    width ??= sw;
    height ??= sh;
    if (
      width > 4096 ||
      height > 4096 ||
      width * height > 16777216 ||
      (options.kind === "animated" && (width > 640 || height > 640))
    )
      throw new ImageParameterError("Invalid parameter");
    if (options.fit_mode === "crop") {
      // Crop before resizing so extreme aspect ratios cannot create a huge intermediate frame.
      const cw = Math.max(1, Math.min(sw, Math.floor((sh * width) / height))),
        ch = Math.max(1, Math.min(sh, Math.floor((sw * height) / width)));
      filters.push(`crop=${cw}:${ch}:exact=1`, `scale=${width}:${height}`);
    } else if (options.fit_mode === "pad") {
      const ratio = Math.min(width / sw, height / sh);
      filters.push(
        `scale=${Math.max(1, Math.floor(sw * ratio))}:${Math.max(1, Math.floor(sh * ratio))}`,
        "format=rgb24",
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
      );
    } else filters.push(`scale=${width}:${height}`);
    if (options.flip_h) filters.push("hflip");
    if (options.flip_v) filters.push("vflip");
    if (options.kind === "animated") filters.push(`fps=${options.fps}`);
    metadata = { width, height };
  }
  const animated = options.kind === "animated";
  const codec =
    options.format === "jpg"
      ? ["-c:v", "mjpeg", "-q:v", "2"]
      : options.format === "webp"
        ? [
            "-c:v",
            animated ? "libwebp_anim" : "libwebp",
            "-quality",
            "80",
            "-loop",
            "0",
          ]
        : options.format === "gif"
          ? ["-loop", "0"]
          : ["-c:v", "png"];
  await runMediaProcess(
    config.ffmpeg,
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-threads",
      "2",
      "-filter_threads",
      "1",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      sourceFormats,
      ...(options.kind === "thumbnail"
        ? ["-ss", String(seek)]
        : animated ||
            (options.kind === "storyboard" && options.start !== undefined)
          ? ["-ss", String(options.start)]
          : []),
      "-i",
      input,
      "-map",
      "0:V:0",
      "-an",
      "-sn",
      "-dn",
      "-map_metadata",
      "-1",
      "-vf",
      filters.join(","),
      ...(animated
        ? ["-t", String(options.end! - options.start!)]
        : ["-frames:v", "1"]),
      ...codec,
      "-threads",
      "2",
      output,
    ],
    { signal, timeout: 180_000 },
  );
  let size: number;
  try {
    size = (await stat(output)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new MissingImageFrame();
    throw error;
  }
  if (!size) throw new MissingImageFrame();
  return metadata;
}
