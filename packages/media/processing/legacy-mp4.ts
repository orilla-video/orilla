import { join } from "node:path";
import type { Variant } from "../../core/types.js";
import type { MP4Support } from "../../core/assets/legacy-mp4.js";
import { probeSource, InvalidMediaError } from "./encode.js";
import { encodeStatic } from "./static.js";
export interface LegacyMP4File {
  name: string;
  ext: "mp4" | "m4a";
  width?: number;
  height?: number;
  bitrate: number;
  filesize: string;
}
/** Standard boxes and bitrate are owned policies; cadence, audio and encoding reuse the existing pipeline. */
export async function encodeLegacyMP4(
  input: string,
  directory: string,
  mode: MP4Support,
  variants: Variant[],
  signal?: AbortSignal,
  normalizeAudio = false,
): Promise<LegacyMP4File[]> {
  const source = await probeSource(input, signal),
    highest = [...variants].sort(
      (a, b) => b.width * b.height - a.width * a.height,
    )[0],
    files: LegacyMP4File[] = [];
  const audio = async () => {
    const meta = await encodeStatic(
      input,
      join(directory, "audio.m4a"),
      "audio-only",
      variants,
      signal,
      normalizeAudio,
    );
    files.push({
      name: "audio.m4a",
      ext: "m4a",
      bitrate: meta.bitrate,
      filesize: String(meta.filesize),
    });
  };
  if (mode === "none") return files;
  if (!source.hasVideo) {
    await audio();
    return files;
  }
  if (mode === "audio-only") {
    if (!source.hasAudio) throw new InvalidMediaError("NO_AUDIO_TRACK");
    await audio();
    return files;
  }
  if (!highest?.width || !highest.height)
    throw new InvalidMediaError("NO_VIDEO_RENDITION");
  const video = async (name: string, long: number, short: number) => {
    const portrait = highest.height > highest.width,
      ratio = Math.min(
        1,
        (portrait ? short : long) / highest.width,
        (portrait ? long : short) / highest.height,
      );
    const width = Math.max(2, Math.floor((highest.width * ratio) / 2) * 2),
      height = Math.max(2, Math.floor((highest.height * ratio) / 2) * 2);
    const variant = {
      ...highest,
      width,
      height,
      bandwidth: Math.min(
        6000000,
        Math.max(800000, Math.round(width * height * 3)),
      ),
    };
    const meta = await encodeStatic(
      input,
      join(directory, name),
      "highest",
      [variant],
      signal,
      normalizeAudio,
    );
    files.push({
      name,
      ext: "mp4",
      width: meta.width!,
      height: meta.height!,
      bitrate: meta.bitrate,
      filesize: String(meta.filesize),
    });
  };
  if (mode === "standard") {
    await video("low.mp4", 480, 270);
    if (highest.width >= 640 || highest.height >= 360)
      await video("medium.mp4", 640, 360);
    if (highest.width >= 960 || highest.height >= 540)
      await video("high.mp4", 960, 540);
  } else await video("capped-1080p.mp4", 1920, 1080);
  if (mode === "audio-only,capped-1080p" && source.hasAudio) await audio();
  return files;
}
