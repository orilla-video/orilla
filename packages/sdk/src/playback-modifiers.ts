export type PlaybackResolution =
  | "270p"
  | "360p"
  | "480p"
  | "540p"
  | "720p"
  | "1080p"
  | "1440p"
  | "2160p";
export interface InstantClip {
  assetStartTime?: number;
  assetEndTime?: number;
}
export interface PlaybackModifiers extends InstantClip {
  maxResolution?: PlaybackResolution;
  minResolution?: PlaybackResolution;
  renditionOrder?: "desc";
}
export function modifierClaims(options: PlaybackModifiers = {}) {
  const result: Record<string, string | number> = {};
  for (const [key, wire] of [
    ["assetStartTime", "asset_start_time"],
    ["assetEndTime", "asset_end_time"],
  ] as const) {
    const n = options[key];
    if (n === undefined) continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 7200)
      throw new TypeError("Invalid clip bound.");
    result[wire] = n;
  }
  if (
    options.assetEndTime !== undefined &&
    options.assetEndTime <= (options.assetStartTime ?? 0)
  )
    throw new TypeError("Invalid clip interval.");
  for (const [key, wire] of [
    ["maxResolution", "max_resolution"],
    ["minResolution", "min_resolution"],
    ["renditionOrder", "rendition_order"],
  ] as const) {
    const value = options[key];
    if (value === undefined) continue;
    if (
      typeof value !== "string" ||
      !(
        key === "renditionOrder"
          ? ["desc"]
          : ["270p", "360p", "480p", "540p", "720p", "1080p", "1440p", "2160p"]
      ).includes(value)
    )
      throw new TypeError("Invalid playback modifiers.");
    result[wire] = value;
  }
  if (
    result.min_resolution &&
    result.max_resolution &&
    parseInt(String(result.min_resolution)) >
      parseInt(String(result.max_resolution))
  )
    throw new TypeError("Minimum resolution exceeds maximum.");
  return result;
}
