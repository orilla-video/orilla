import {
  parseClipParameters,
  clipParameterKeys,
  type ClipParameters,
} from "./instant-clips.js";
export const playbackResolutions = [
  "270p",
  "360p",
  "480p",
  "540p",
  "720p",
  "1080p",
  "1440p",
  "2160p",
] as const;
export interface PlaybackModifiers extends ClipParameters {
  max_resolution?: (typeof playbackResolutions)[number];
  min_resolution?: (typeof playbackResolutions)[number];
  rendition_order?: "desc";
}
export const playbackModifierKeys = [
  "max_resolution",
  "min_resolution",
  "rendition_order",
  ...clipParameterKeys,
] as const;
export function parsePlaybackModifiers(
  input: Record<string, unknown>,
): PlaybackModifiers {
  const result: PlaybackModifiers = parseClipParameters(input);
  for (const key of ["max_resolution", "min_resolution"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (
      typeof value !== "string" ||
      !playbackResolutions.includes(
        value as (typeof playbackResolutions)[number],
      )
    )
      throw new TypeError("Invalid playback resolution.");
    result[key] = value as (typeof playbackResolutions)[number];
  }
  if (input.rendition_order !== undefined) {
    if (input.rendition_order !== "desc")
      throw new TypeError("Invalid rendition order.");
    result.rendition_order = "desc";
  }
  if (
    result.min_resolution &&
    result.max_resolution &&
    parseInt(result.min_resolution) > parseInt(result.max_resolution)
  )
    throw new TypeError("Minimum resolution exceeds maximum.");
  return result;
}

/** Selects manifest entries only; does not grant or restrict access to child resources. */
export function modifyMasterPlaylist(
  text: string,
  modifiers: PlaybackModifiers,
): string {
  if (!Object.keys(modifiers).length) return text;
  const lines = text.split(/\r?\n/);
  const entries: Array<{
    start: number;
    end: number;
    resolution?: number;
    bandwidth: number;
  }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const attributes = new Map(
      Array.from(
        lines[i].slice(18).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g),
        (match) => [match[1], match[2]],
      ),
    );
    const dimensions = /^(\d+)x(\d+)$/.exec(attributes.get("RESOLUTION") ?? "");
    let end = i + 1;
    while (
      end < lines.length &&
      (!lines[end].trim() || lines[end].startsWith("#"))
    )
      end++;
    if (end === lines.length) throw new Error("Missing HLS rendition URI.");
    entries.push({
      start: i,
      end,
      resolution: dimensions
        ? Math.min(Number(dimensions[1]), Number(dimensions[2]))
        : undefined,
      bandwidth: Number(attributes.get("BANDWIDTH")) || 0,
    });
    i = end;
  }
  if (!entries.length) return text;
  const min = modifiers.min_resolution ? parseInt(modifiers.min_resolution) : 0;
  const max = modifiers.max_resolution
    ? parseInt(modifiers.max_resolution)
    : Infinity;
  const videos = entries.filter((e) => e.resolution !== undefined);
  let selected = videos.filter(
    (e) => e.resolution! >= min && e.resolution! <= max,
  );
  if (videos.length && !selected.length) {
    const below = videos.filter((e) => e.resolution! <= max);
    const fallback = below.length
      ? Math.max(...below.map((e) => e.resolution!))
      : Math.min(...videos.map((e) => e.resolution!));
    selected = videos.filter((e) => e.resolution === fallback);
  }
  const chosen = new Set(selected);
  const kept = entries.filter(
    (e) => e.resolution === undefined || chosen.has(e),
  );
  if (modifiers.rendition_order === "desc")
    kept.sort(
      (a, b) =>
        (b.resolution ?? 0) - (a.resolution ?? 0) || b.bandwidth - a.bandwidth,
    );
  const blocks = kept.flatMap((e) => lines.slice(e.start, e.end + 1));
  const starts = new Map(entries.map((e) => [e.start, e]));
  const output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const entry = starts.get(i);
    if (!entry) {
      output.push(lines[i]);
      continue;
    }
    if (i === entries[0].start) output.push(...blocks);
    i = entry.end;
  }
  return output.join("\n");
}
