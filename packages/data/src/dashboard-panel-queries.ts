export const analyticsMetricIds = [
  "views",
  "unique_viewers",
  "playing_time",
  "video_startup_time",
  "aggregate_startup_time",
  "rebuffer_count",
  "rebuffer_duration",
  "rebuffer_percentage",
  "rebuffer_frequency",
  "seek_latency",
  "weighted_average_bitrate",
  "playback_failure_percentage",
  "video_startup_failure_percentage",
] as const;
export const analyticsComparisonDimensions = [
  "browser",
  "browser_version",
  "operating_system",
  "operating_system_version",
  "cdn",
  "video_id",
  "video_title",
  "video_series",
  "player_name",
  "player_version",
  "player_software",
  "player_software_version",
  "stream_type",
  "viewer_device_category",
  "viewer_device_name",
  "viewer_connection_type",
] as const;
const viewDimensions = [
  ...analyticsComparisonDimensions,
  "viewer_user_id",
  "view_session_id",
  "playback_failure",
  "video_startup_failure",
];
const renditionDimensions = [
  "video_source_bitrate",
  "video_source_width",
  "video_source_height",
  "video_source_fps",
  "video_source_codec",
  "video_source_rendition_name",
];
export type AnalyticsPanelQueries = {
  analysis: {
    metric: (typeof analyticsMetricIds)[number];
    measurement: "avg" | "median" | "95th" | "count" | "sum";
    comparison: { dimension: string; a: string; b: string };
  };
  subviews: {
    type: "rendition" | "playback_mode";
    group: "resolution" | "fps" | "codec" | "bitrate" | "name" | "width";
    granularity: "hour" | "day";
    compareOpen: boolean;
    comparison: { dimension: string; search: string; values: string[] };
  };
  engagement: { measure: "intensity" | "retention"; direction: "asc" | "desc" };
  annotations: { mode: "selected" | "all" };
  alerts: { status: "open" | "all" | "closed" | "expired" };
};
export const defaultAnalyticsPanelQueries = (): AnalyticsPanelQueries => ({
  analysis: {
    metric: "video_startup_time",
    measurement: "median",
    comparison: { dimension: "browser", a: "all", b: "" },
  },
  subviews: {
    type: "rendition",
    group: "resolution",
    granularity: "hour",
    compareOpen: false,
    comparison: { dimension: "video_id", search: "", values: [] },
  },
  engagement: { measure: "intensity", direction: "desc" },
  annotations: { mode: "selected" },
  alerts: { status: "open" },
});
function object(v: unknown, keys: string[]): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.keys(v).sort().join(",") === [...keys].sort().join(",")
  );
}
const member = (v: unknown, values: readonly string[]) =>
  typeof v === "string" && values.includes(v);
/** Canonical literal group tokens retain the distinction between all, missing and literal text. */
function cohort(token: string) {
  if (token === "all" || token === "") return token;
  const value: unknown = JSON.parse(token);
  if (
    !Array.isArray(value) ||
    value.length !== 1 ||
    (value[0] !== null &&
      (typeof value[0] !== "string" || value[0].length > 512))
  )
    throw Error("Invalid cohort");
  return JSON.stringify(value);
}
/** Same literal/missing selector protocol as the existing subview query API. */
export function canonicalSubviewQueryValue(value: string) {
  const literal = value.startsWith("\\")
    ? value.slice(1)
    : value === "__empty__"
      ? null
      : value;
  if (value.length > 513 || (literal !== null && literal.length > 512))
    throw Error("Invalid subview value");
  return literal === null
    ? "__empty__"
    : literal === "" || literal === "__empty__" || literal.startsWith("\\")
      ? "\\" + literal
      : literal;
}
export function validAnalyticsPanelQueries(
  value: unknown,
): value is AnalyticsPanelQueries {
  if (
    !object(value, [
      "analysis",
      "subviews",
      "engagement",
      "annotations",
      "alerts",
    ])
  )
    return false;
  const {
    analysis: a,
    subviews: s,
    engagement: e,
    annotations: n,
    alerts: l,
  } = value;
  if (
    !object(a, ["metric", "measurement", "comparison"]) ||
    !member(a.metric, analyticsMetricIds) ||
    !object(a.comparison, ["dimension", "a", "b"]) ||
    !member(a.comparison.dimension, analyticsComparisonDimensions)
  )
    return false;
  const measurements =
    a.metric === "views" || a.metric === "unique_viewers"
      ? ["count"]
      : a.metric === "playing_time"
        ? ["count", "sum", "avg", "median", "95th"]
        : ["avg", "median", "95th"];
  if (!member(a.measurement, measurements)) return false;
  try {
    for (const [name, token] of Object.entries(a.comparison)) {
      if (name === "dimension") continue;
      if (
        typeof token !== "string" ||
        token.length > 4096 ||
        (name === "a" && !token) ||
        (name === "b" && token === "all")
      )
        return false;
      cohort(token);
    }
    if (
      !object(s, [
        "type",
        "group",
        "granularity",
        "compareOpen",
        "comparison",
      ]) ||
      !member(s.type, ["rendition", "playback_mode"]) ||
      !member(s.group, [
        "resolution",
        "fps",
        "codec",
        "bitrate",
        "name",
        "width",
      ]) ||
      !member(s.granularity, ["hour", "day"]) ||
      typeof s.compareOpen !== "boolean" ||
      !object(s.comparison, ["dimension", "search", "values"]) ||
      !member(s.comparison.dimension, [
        ...viewDimensions,
        ...(s.type === "rendition"
          ? renditionDimensions
          : ["player_playback_mode"]),
      ]) ||
      typeof s.comparison.search !== "string" ||
      s.comparison.search.length > 512 ||
      !Array.isArray(s.comparison.values) ||
      s.comparison.values.length > 4 ||
      !s.comparison.values.every((v) => typeof v === "string")
    )
      return false;
    const selected = s.comparison.values.map(canonicalSubviewQueryValue);
    if (new Set(selected).size !== selected.length) return false;
  } catch {
    return false;
  }
  return (
    object(e, ["measure", "direction"]) &&
    member(e.measure, ["intensity", "retention"]) &&
    member(e.direction, ["asc", "desc"]) &&
    object(n, ["mode"]) &&
    member(n.mode, ["selected", "all"]) &&
    object(l, ["status"]) &&
    member(l.status, ["open", "all", "closed", "expired"])
  );
}
/** Field order and equivalent literal encodings cannot change a write replay hash. */
export function canonicalAnalyticsPanelQueries(
  v: AnalyticsPanelQueries,
): AnalyticsPanelQueries {
  return {
    analysis: {
      metric: v.analysis.metric,
      measurement: v.analysis.measurement,
      comparison: {
        dimension: v.analysis.comparison.dimension,
        a: cohort(v.analysis.comparison.a),
        b: cohort(v.analysis.comparison.b),
      },
    },
    subviews: {
      type: v.subviews.type,
      group: v.subviews.group,
      granularity: v.subviews.granularity,
      compareOpen: v.subviews.compareOpen,
      comparison: {
        dimension: v.subviews.comparison.dimension,
        search: v.subviews.comparison.search,
        values: v.subviews.comparison.values.map(canonicalSubviewQueryValue),
      },
    },
    engagement: {
      measure: v.engagement.measure,
      direction: v.engagement.direction,
    },
    annotations: { mode: v.annotations.mode },
    alerts: { status: v.alerts.status },
  };
}
