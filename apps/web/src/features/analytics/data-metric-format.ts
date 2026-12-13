import type {
  DataMetric,
  DataMeasurement,
} from "../../../../../packages/sdk/src/data";
export const metricNames: Record<DataMetric, string> = {
  views: "Views",
  unique_viewers: "Estimated viewers",
  playing_time: "Playing time",
  video_startup_time: "Video startup time",
  aggregate_startup_time: "Aggregate startup time",
  rebuffer_count: "Buffering interruptions",
  rebuffer_duration: "Buffering time",
  rebuffer_percentage: "Buffering ratio",
  rebuffer_frequency: "Buffering frequency",
  seek_latency: "Seek latency",
  weighted_average_bitrate: "Weighted average bitrate",
  playback_failure_percentage: "Playback failures",
  video_startup_failure_percentage: "Startup failures",
};
export const dimensionNames: Record<string, string> = {
  browser: "Browser",
  browser_version: "Browser version",
  operating_system: "Operating system",
  operating_system_version: "System version",
  cdn: "CDN",
  video_id: "Video ID",
  video_title: "Video title",
  video_series: "Series",
  player_name: "Player",
  player_version: "Player version",
  player_software: "Player software",
  player_software_version: "Software version",
  stream_type: "Content type",
  viewer_device_category: "Device type",
  viewer_device_name: "Device",
  viewer_connection_type: "Connection",
};
export const measurementNames: Record<DataMeasurement, string> = {
  avg: "mean",
  median: "median",
  "95th": "95th percentile",
  count: "count",
  sum: "total",
};
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }),
  percent = new Intl.NumberFormat("en-US", {
    style: "percent",
    maximumFractionDigits: 2,
  });
export function metricValue(
  value: number | null | undefined,
  unit: string,
): string {
  if (value == null || !Number.isFinite(value)) return "No data";
  if (unit === "ratio") return percent.format(value);
  if (unit === "ms")
    return Math.abs(value) >= 1000
      ? number.format(value / 1000) + " s"
      : number.format(value) + " ms";
  if (unit === "bps")
    return Math.abs(value) >= 1e6
      ? number.format(value / 1e6) + " Mbit/s"
      : Math.abs(value) >= 1000
        ? number.format(value / 1000) + " kbit/s"
        : number.format(value) + " bit/s";
  if (unit === "events_per_ms") return number.format(value * 60000) + " /min";
  return number.format(value);
}
export function metricDelta(
  a: number | null | undefined,
  b: number | null | undefined,
  unit: string,
) {
  if (a == null || b == null) return "No data";
  const delta = b - a;
  return (
    (delta < 0 ? "−" : delta > 0 ? "+" : "") +
    metricValue(Math.abs(delta), unit)
  );
}
export const cohortToken = (value: string | null) => JSON.stringify([value]);
export const cohortLabel = (value: string | null) =>
  value === null ? "No data (missing)" : JSON.stringify(value);
export function selectedValue(token: string): string | null {
  const value: unknown = JSON.parse(token);
  if (
    !Array.isArray(value) ||
    value.length !== 1 ||
    (value[0] !== null && typeof value[0] !== "string")
  )
    throw new Error("Choose a valid group.");
  return value[0];
}
export function withCohort(
  params: URLSearchParams,
  dimension: string,
  token: string,
) {
  if (token === "all") return;
  params.set("dimension", dimension);
  const value = selectedValue(token);
  if (value === null) params.set("missing", "true");
  else params.set("value", value);
}
export function analysisFailure(error: unknown) {
  const e = error as { status?: number; message?: string };
  return e.status === 413
    ? "The query is too broad. Shorten the period or select a video."
    : (e.message ?? "Could not load the analysis. Try again.");
}
export function analysisScope(range: string, videoId: string | null) {
  const q = new URLSearchParams([["timeframe[]", range]]);
  if (videoId !== null) q.append("filters[]", "video_id:" + videoId);
  return q.toString();
}
