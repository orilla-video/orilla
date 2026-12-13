import type { SubviewBreakdownRow } from "../../../../../packages/sdk/src/data-subviews";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
export const subviewPercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 1,
});
export const subviewDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
export const qualityGroups = {
  resolution: {
    label: "Resolution",
    keys: ["video_source_width", "video_source_height"],
  },
  fps: { label: "FPS", keys: ["video_source_fps"] },
  codec: { label: "Codec", keys: ["video_source_codec"] },
  bitrate: { label: "Bitrate", keys: ["video_source_bitrate"] },
  name: { label: "Rendition name", keys: ["video_source_rendition_name"] },
  width: { label: "Width", keys: ["video_source_width"] },
} as const;
export const subviewDimensionLabels: Record<string, string> = {
  video_id: "Video",
  video_title: "Video title",
  video_series: "Series",
  player_name: "Player",
  player_version: "Player version",
  player_software_version: "Software version",
  viewer_device_category: "Device type",
  viewer_device_name: "Device",
  viewer_connection_type: "Connection",
  browser: "Browser",
  browser_version: "Browser version",
  operating_system: "Operating system",
  operating_system_version: "System version",
  player_software: "Player software",
  stream_type: "Content type",
  viewer_user_id: "Viewer",
  view_session_id: "Session",
  playback_failure: "Playback failure",
  video_startup_failure: "Startup failure",
  video_source_bitrate: "Bitrate",
  video_source_width: "Width",
  video_source_height: "Height",
  video_source_fps: "FPS",
  video_source_codec: "Codec",
  video_source_rendition_name: "Rendition name",
  player_playback_mode: "Playback mode",
};
export function formatSubviewTime(ms: number): string {
  if (ms > 0 && ms < 0.001) return "<0.001 ms";
  if (ms < 1000) return number.format(ms) + " ms";
  if (ms < 60000) return number.format(ms / 1000) + " s";
  const minutes = Math.floor(ms / 60000),
    seconds = Math.floor((ms % 60000) / 1000);
  return minutes < 60
    ? `${minutes} min ${seconds} s`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
export function subviewGroupLabel(
  row: SubviewBreakdownRow,
  keys: readonly string[],
): string {
  if (row.orilla.synthetic_other) return "Other groups";
  const values = row.group_by_values ?? [];
  if (
    keys.length === 2 &&
    keys[0] === "video_source_width" &&
    keys[1] === "video_source_height"
  ) {
    if (values.every((v) => v == null)) return "Unknown resolution";
    return `${values[0] ?? "Unknown width"} × ${values[1] ?? "unknown height"}`;
  }
  const key = keys[0],
    value = values[0];
  if (value == null)
    return key === "video_source_fps"
      ? "Unknown FPS"
      : key === "player_playback_mode"
        ? "Unknown mode"
        : `${subviewDimensionLabels[key] ?? "Value"} unknown`;
  if (key === "player_playback_mode")
    return (
      (
        {
          standard: "Normal",
          fullscreen: "Fullscreen",
          pip: "Picture in picture",
        } as Record<string, string>
      )[String(value)] ?? JSON.stringify(value)
    );
  if (key === "video_source_fps") return number.format(Number(value)) + " FPS";
  if (key === "video_source_bitrate")
    return number.format(Number(value)) + " bit/s";
  if (key === "video_source_width" || key === "video_source_height")
    return number.format(Number(value)) + " px";
  return JSON.stringify(value);
}
/** Escape only when a literal would collide with the owned missing selector. */
export function subviewLiteral(value: string) {
  return value === "" || value === "__empty__" || value.startsWith("\\")
    ? "\\" + value
    : value;
}
export function subviewFailure(error: unknown) {
  const value = error as { status?: number };
  if (value.status === 413)
    return "There is too much data. Choose a shorter period and try again.";
  if (value.status === 403 || value.status === 401)
    return "You do not have access to this data. Check the environment or sign in again.";
  return "Could not load this information. Try again.";
}
