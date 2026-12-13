import { readFile, stat } from "node:fs/promises";
import { config } from "../../core/infrastructure/config.js";
import type { OverlaySettings } from "../../contracts/mux.js";
import { validateOverlaySettings } from "../../core/assets/overlays.js";
import {
  probeSource,
  runMediaProcess,
  sourceFormats,
  videoTimingArgs,
  InvalidMediaError,
} from "./encode.js";
const invalid = () =>
  new InvalidMediaError("Invalid overlay image or geometry.");
const dimensions = (width: number, height: number) => {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    width * height > 16777216
  )
    throw invalid();
  return { width, height };
};
/** Validate one complete bounded raster before any decoder sees its dimensions. */
export function inspectOverlayImage(bytes: Uint8Array) {
  if (bytes.length > 10 * 1024 ** 2) throw invalid();
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    b.length >= 33 &&
    b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    if (b.readUInt32BE(8) !== 13 || b.toString("ascii", 12, 16) !== "IHDR")
      throw invalid();
    const size = dimensions(b.readUInt32BE(16), b.readUInt32BE(20));
    let at = 8,
      idat = false;
    while (at + 12 <= b.length) {
      const n = b.readUInt32BE(at),
        end = at + 12 + n;
      if (end > b.length) throw invalid();
      const type = b.toString("ascii", at + 4, at + 8);
      if (
        (type === "IHDR" && at !== 8) ||
        ["acTL", "fcTL", "fdAT"].includes(type)
      )
        throw invalid();
      if (type === "IDAT") idat = true;
      if (type === "IEND") {
        if (n !== 0 || end !== b.length || !idat) throw invalid();
        return { ...size, format: "png" as const };
      }
      at = end;
    }
    throw invalid();
  }
  if (
    b.length >= 4 &&
    b[0] === 255 &&
    b[1] === 216 &&
    b.at(-2) === 255 &&
    b.at(-1) === 217
  ) {
    let at = 2,
      entropy = false,
      scans = 0,
      size: ReturnType<typeof dimensions> | undefined;
    const components = new Set<number>();
    while (at < b.length) {
      if (entropy) {
        while (at < b.length && b[at] !== 255) at++;
      }
      if (b[at++] !== 255) throw invalid();
      while (b[at] === 255) at++;
      if (at >= b.length) throw invalid();
      const marker = b[at++];
      // Stuffing and restart markers belong only to entropy-coded scan data.
      if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)))
        continue;
      entropy = false;
      if (marker === 0xd9) {
        if (!size || !scans || at !== b.length) throw invalid();
        return { ...size, format: "jpeg" as const };
      }
      // Reject extra SOI/SOF, DNL and hierarchical/arithmetic variants; skip bounded
      // APP/COM payloads as segments (embedded JPEG thumbnails are legitimate).
      if (
        ![0xc0, 0xc1, 0xc2, 0xc4, 0xdb, 0xdd, 0xda, 0xfe].includes(marker) &&
        !(marker >= 0xe0 && marker <= 0xef)
      )
        throw invalid();
      if (at + 2 > b.length) throw invalid();
      const n = b.readUInt16BE(at);
      if (n < 2 || at + n > b.length) throw invalid();
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (size || n < 8) throw invalid();
        const count = b[at + 7],
          precision = b[at + 2];
        if (
          count < 1 ||
          count > 4 ||
          n !== 8 + 3 * count ||
          !(precision === 8 || (marker !== 0xc0 && precision === 12))
        )
          throw invalid();
        size = dimensions(b.readUInt16BE(at + 5), b.readUInt16BE(at + 3));
        for (let i = 0; i < count; i++) {
          const id = b[at + 8 + 3 * i];
          if (components.has(id)) throw invalid();
          components.add(id);
        }
      }
      if (marker === 0xda) {
        if (!size || n < 6) throw invalid();
        const count = b[at + 2];
        if (count < 1 || count > components.size || n !== 6 + 2 * count)
          throw invalid();
        const selected = new Set<number>();
        for (let i = 0; i < count; i++) {
          const id = b[at + 3 + 2 * i];
          if (!components.has(id) || selected.has(id)) throw invalid();
          selected.add(id);
        }
        entropy = true;
        scans++;
      }
      at += n;
    }
  }
  throw invalid();
}
export function overlayGeometry(
  settings: OverlaySettings,
  video: { width: number; height: number },
  image: { width: number; height: number },
) {
  validateOverlaySettings(settings);
  const W = video.width,
    H = video.height;
  if (!Number.isFinite(W) || !Number.isFinite(H) || W <= 0 || H <= 0)
    throw invalid();
  const ref = Math.min((W >= H ? 1920 : 1080) / W, (W >= H ? 1080 : 1920) / H);
  const measure = (text: string, axis: number) =>
    text.endsWith("%")
      ? (parseFloat(text) * axis) / 100
      : parseFloat(text) / ref;
  let width = settings.width ? measure(settings.width, W) : undefined,
    height = settings.height ? measure(settings.height, H) : undefined;
  if (width === undefined && height === undefined) {
    width = image.width / ref;
    height = image.height / ref;
  } else if (width === undefined)
    width = (height! * image.width) / image.height;
  else if (height === undefined) height = (width * image.height) / image.width;
  const size = dimensions(
    Math.max(1, Math.round(width!)),
    Math.max(1, Math.round(height!)),
  );
  const mx = measure(settings.horizontal_margin ?? "0px", W),
    my = measure(settings.vertical_margin ?? "0px", H);
  return {
    ...size,
    x: Math.round(
      settings.horizontal_align === "right"
        ? W - size.width - mx
        : settings.horizontal_align === "center"
          ? (W - size.width) / 2 + mx
          : mx,
    ),
    y: Math.round(
      settings.vertical_align === "bottom"
        ? H - size.height - my
        : settings.vertical_align === "middle"
          ? (H - size.height) / 2 + my
          : my,
    ),
    opacity: parseFloat(settings.opacity ?? "100%") / 100,
  };
}
/** Canonical composition before any derivative: only local bounded raster inputs. */
export async function prepareOverlaySource(
  input: string,
  output: string,
  images: Array<{ path: string; settings: OverlaySettings }>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (images.length < 1 || images.length > 5) throw invalid();
  const source = await probeSource(input, signal);
  if (!source.hasVideo) throw invalid();
  const W = Math.max(2, Math.floor(source.width / 2) * 2),
    H = Math.max(2, Math.floor(source.height / 2) * 2);
  const overlays = [];
  for (const image of images) {
    signal?.throwIfAborted();
    if ((await stat(image.path)).size > 10 * 1024 ** 2) throw invalid();
    overlays.push({
      ...image,
      geometry: overlayGeometry(
        image.settings,
        { width: W, height: H },
        inspectOverlayImage(await readFile(image.path)),
      ),
    });
  }
  const filters = [`[0:V:0]scale=${W}:${H},setsar=1[base]`];
  let previous = "base";
  for (const [at, image] of overlays.entries()) {
    const g = image.geometry,
      name = `wm${at}`,
      next = `base${at}`;
    filters.push(
      `[${at + 1}:v:0]scale=${g.width}:${g.height},format=rgba,colorchannelmixer=aa=${g.opacity}[${name}]`,
      `[${previous}][${name}]overlay=x=${g.x}:y=${g.y}:eof_action=repeat:repeatlast=1:format=auto[${next}]`,
    );
    previous = next;
  }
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
      ...overlays.flatMap((image) => [
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "png_pipe,jpeg_pipe,image2",
        "-i",
        image.path,
      ]),
      "-filter_complex_threads",
      "1",
      "-filter_complex",
      filters.join(";"),
      "-map",
      `[${previous}]`,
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
      ...(source.hasAudio
        ? ["-map", "0:a:0", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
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
  if (!(await stat(output)).size) throw invalid();
  return { sourceDuration: source.duration, inputFile: source.inputFile };
}
