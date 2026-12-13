import { posix } from "node:path";
import type { DeliveryTier } from "./usage.js";

export interface DeliveryCatalogEntry {
  objectKey: string;
  durationMs: number;
  tier: DeliveryTier | null;
}
export function deliveryResolution(
  width: number | null,
  height: number | null,
): DeliveryTier | null {
  if (
    width === null ||
    height === null ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 0 ||
    height < 0
  )
    return null;
  if (width === 0 && height === 0) return "audio-only";
  const pixels = width * height;
  if (!width || !height || !Number.isSafeInteger(pixels)) return null;
  return pixels <= 921600
    ? "720p"
    : pixels <= 2073600
      ? "1080p"
      : pixels <= 4194304
        ? "1440p"
        : "2160p";
}
/** A full segment's duration comes from EXTINF, never from its byte length or request Range. */
export function deliveryPlaylist(
  playlistKey: string,
  text: string,
  tier: DeliveryTier | null,
): DeliveryCatalogEntry[] {
  if (
    Buffer.byteLength(text) > 1024 * 1024 ||
    !text.trimStart().startsWith("#EXTM3U") ||
    text.includes("#EXT-X-BYTERANGE:")
  )
    return [];
  const result: DeliveryCatalogEntry[] = [],
    seen = new Set<string>();
  let duration: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const match = /^#EXTINF:(\d+(?:\.\d+)?),/.exec(line);
      if (!match) return [];
      duration = Math.round(Number(match[1]) * 1000);
      if (
        !Number.isSafeInteger(duration) ||
        duration <= 0 ||
        duration > 7200000
      )
        return [];
    } else if (!line.startsWith("#") && duration !== null) {
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.m4s$/.test(line)) return [];
      const objectKey = posix.join(posix.dirname(playlistKey), line);
      if (seen.has(objectKey) || result.length >= 50000) return [];
      seen.add(objectKey);
      result.push({ objectKey, durationMs: duration, tier });
      duration = null;
    }
  }
  return result;
}
