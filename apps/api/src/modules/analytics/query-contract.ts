import { apiError } from "../../shared/auth.js";
import {
  cdnName,
  MAX_CDN_TRACE_SELECTOR_LENGTH,
} from "../../../../../packages/data/src/cdn.js";

export type Measurement = "avg" | "median" | "95th" | "count" | "sum";
type Metric = {
  id: string;
  unit: string;
  aggregation: "view_start" | "view_end";
  measurement: Measurement;
  measurements: readonly Measurement[];
  expression: string;
};
const number = (field: string) =>
  `(v.projection->>'${field}')::double precision`;
const boolean = (field: string) =>
  `(CASE WHEN v.projection->>'${field}'='true' THEN 1.0 WHEN v.projection->>'${field}'='false' THEN 0.0 END)`;
const distribution: readonly Measurement[] = [
  "avg",
  "median",
  "95th",
  "count",
  "sum",
];
const ratios: readonly Measurement[] = ["avg", "median", "95th"];
export const DATA_METRICS: readonly Metric[] = [
  {
    id: "views",
    unit: "views",
    aggregation: "view_start",
    measurement: "count",
    measurements: ["count"],
    expression: "1",
  },
  {
    id: "unique_viewers",
    unit: "estimated_viewers",
    aggregation: "view_start",
    measurement: "count",
    measurements: ["count"],
    expression: "v.projection->>'viewerId'",
  },
  {
    id: "playing_time",
    unit: "ms",
    aggregation: "view_start",
    measurement: "sum",
    measurements: distribution,
    expression: number("playingTimeMs"),
  },
  {
    id: "video_startup_time",
    unit: "ms",
    aggregation: "view_end",
    measurement: "median",
    measurements: distribution,
    expression: number("startupTimeMs"),
  },
  {
    id: "aggregate_startup_time",
    unit: "ms",
    aggregation: "view_end",
    measurement: "median",
    measurements: distribution,
    expression: number("startupTimeMs"),
  },
  {
    id: "rebuffer_count",
    unit: "events",
    aggregation: "view_end",
    measurement: "median",
    measurements: distribution,
    expression: number("rebufferCount"),
  },
  {
    id: "rebuffer_duration",
    unit: "ms",
    aggregation: "view_end",
    measurement: "median",
    measurements: distribution,
    expression: number("rebufferTimeMs"),
  },
  {
    id: "rebuffer_percentage",
    unit: "ratio",
    aggregation: "view_end",
    measurement: "avg",
    measurements: ratios,
    expression: number("rebufferRatio"),
  },
  {
    id: "rebuffer_frequency",
    unit: "events_per_ms",
    aggregation: "view_end",
    measurement: "avg",
    measurements: ratios,
    expression: `${number("rebufferCount")}/NULLIF(${number("watchTimeMs")},0)`,
  },
  {
    id: "seek_latency",
    unit: "ms",
    aggregation: "view_end",
    measurement: "avg",
    measurements: distribution,
    expression: `${number("seekTimeMs")}/NULLIF(${number("seekCount")},0)`,
  },
  {
    id: "weighted_average_bitrate",
    unit: "bps",
    aggregation: "view_end",
    measurement: "median",
    measurements: distribution,
    expression:
      "(v.projection#>>'{quality,weightedBitrateBps}')::double precision",
  },
  {
    id: "playback_failure_percentage",
    unit: "ratio",
    aggregation: "view_end",
    measurement: "avg",
    measurements: ratios,
    expression: boolean("playbackFailure"),
  },
  {
    id: "video_startup_failure_percentage",
    unit: "ratio",
    aggregation: "view_end",
    measurement: "avg",
    measurements: ratios,
    expression: boolean("startupFailure"),
  },
];
const metricMap = new Map(DATA_METRICS.map((metric) => [metric.id, metric]));
export function dataMetric(id: string): Metric {
  const metric = metricMap.get(id);
  if (!metric)
    throw apiError(
      400,
      "unsupported_metric",
      "This analytics metric is not implemented. Consult capabilities.",
    );
  return metric;
}
export function measurementFor(
  metric: Metric,
  value: string | null,
): Measurement {
  const measurement = value ?? metric.measurement;
  if (!metric.measurements.includes(measurement as Measurement))
    throw apiError(
      400,
      "unsupported_measurement",
      "Unsupported metric measurement.",
    );
  return measurement as Measurement;
}
export function aggregateExpression(
  metric: Metric,
  measurement: Measurement,
): string {
  const value = metric.expression;
  if (metric.id === "views") return "COUNT(*)::double precision";
  if (metric.id === "unique_viewers")
    return `CASE WHEN COUNT(*)=0 THEN 0 WHEN COUNT(${value})=0 THEN NULL ELSE COUNT(DISTINCT ${value})::double precision END`;
  if (measurement === "median" || measurement === "95th")
    return `percentile_cont(${measurement === "median" ? "0.5" : "0.95"}) WITHIN GROUP(ORDER BY ${value})`;
  return `${measurement.toUpperCase()}(${value})::double precision`;
}

const attribute = (name: string) => `v.projection#>>'{attributes,${name}}'`;
export const DATA_DIMENSIONS = new Map<string, string>([
  ...[
    "video_id",
    "video_title",
    "video_series",
    "player_name",
    "player_version",
    "player_software_version",
    "viewer_device_category",
    "viewer_device_name",
    "viewer_connection_type",
  ].map((name) => [name, attribute(name)] as [string, string]),
  ["browser", attribute("viewer_browser_name")],
  ["browser_version", attribute("viewer_browser_version")],
  ["operating_system", attribute("viewer_os_family")],
  ["operating_system_version", attribute("viewer_os_version")],
  ["player_software", attribute("player_software_name")],
  ["stream_type", attribute("video_stream_type")],
  ["viewer_user_id", "v.projection->>'viewerId'"],
  ["view_session_id", attribute("session_id")],
  ["playback_failure", "v.projection->>'playbackFailure'"],
  ["video_startup_failure", "v.projection->>'startupFailure'"],
  ["cdn", "v.projection->'cdnTrace'->>-1"],
]);
export function dataDimension(id: string): string {
  const sql = DATA_DIMENSIONS.get(id);
  if (!sql)
    throw apiError(
      400,
      "unsupported_dimension",
      "This analytics dimension is not collected.",
    );
  return sql;
}

/** Literal cohort selector shared by comparison and view drilldown; separate from filter sentinels. */
export function dataCohort(params: URLSearchParams, values: unknown[]): string {
  const dimension = params.get("dimension"),
    hasValue = params.has("value"),
    hasMissing = params.has("missing");
  if (
    (dimension === null && (hasValue || hasMissing)) ||
    (dimension !== null && Number(hasValue) + Number(hasMissing) !== 1) ||
    (hasMissing && params.get("missing") !== "true")
  )
    throw apiError(
      400,
      "invalid_parameters",
      "Cohort requires dimension with either a literal value or missing=true.",
    );
  if (dimension === null) return "";
  const field = dataDimension(dimension);
  if (hasMissing) return `(${field}) IS NULL`;
  const value = params.get("value")!;
  if (value.length > 1024)
    throw apiError(400, "invalid_parameters", "Cohort value is too long.");
  values.push(value);
  return `(${field})=$${values.length}`;
}

/** Stable local 48-bit ID; public Mux's private error grouping algorithm is not known. */
export const errorIdExpression = (alias = "e") =>
  `('x'||substr(md5(jsonb_build_array(${alias}->>'code',${alias}->>'message',${alias}->>'severity',${alias}->>'businessException')::text),1,12))::bit(48)::bigint`;
export const historyTime = (aggregation: Metric["aggregation"]) =>
  aggregation === "view_start"
    ? "(v.projection->>'startedAt')::bigint"
    : "COALESCE((v.projection->>'endedAt')::bigint,(v.projection->>'lastOccurredAt')::bigint)";

export interface DataQuery {
  params: URLSearchParams;
  timeframe: [number, number];
  values: unknown[];
  where: string;
  limit: number;
  offset: number;
  direction: "ASC" | "DESC";
}
const common = ["timeframe[]", "filters[]", "metric_filters[]"];
function positive(value: string | null, fallback: number, max: number) {
  if (value === null) return fallback;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max)
    throw apiError(400, "invalid_parameters", "Invalid analytics pagination.");
  return Number(value);
}
export function dataQuery(
  url: string,
  tenant: string,
  allowed: string[],
  aggregation: Metric["aggregation"] = "view_end",
  now = Date.now(),
  historical = true,
  retentionGraceSeconds = 0,
): DataQuery {
  const params = new URL(url, "http://local").searchParams;
  const accepts = new Set([...common, ...allowed]);
  for (const key of params.keys())
    if (
      !accepts.has(key) ||
      (!key.endsWith("[]") && params.getAll(key).length > 1)
    )
      throw apiError(
        400,
        "unsupported_option",
        "Unsupported analytics query option.",
      );
  const end = Math.ceil(now / 1000),
    parts = params.getAll("timeframe[]");
  let timeframe: [number, number] = [end - 86400, end];
  if (parts.length === 1) {
    const duration = parts[0].match(
      /^([1-9]\d*):(seconds|minutes|hours|days)$/,
    );
    const units: Record<string, number> = {
      seconds: 1,
      minutes: 60,
      hours: 3600,
      days: 86400,
    };
    if (!duration)
      throw apiError(400, "invalid_timeframe", "Invalid analytics timeframe.");
    timeframe = [end - Number(duration[1]) * units[duration[2]], end];
  } else if (parts.length === 2 && parts.every((value) => /^\d+$/.test(value)))
    timeframe = [Number(parts[0]), Number(parts[1])];
  else if (parts.length)
    throw apiError(400, "invalid_timeframe", "Invalid analytics timeframe.");
  if (
    !timeframe.every(Number.isSafeInteger) ||
    timeframe[0] < 0 ||
    timeframe[0] >= timeframe[1] ||
    timeframe[0] < end - 30 * 86400 - retentionGraceSeconds ||
    timeframe[1] > end + 60
  )
    throw apiError(
      400,
      "invalid_timeframe",
      "Timeframe must be within retained analytics (30 days).",
    );
  const values: unknown[] = historical
    ? [tenant, timeframe[0] * 1000, timeframe[1] * 1000]
    : [tenant];
  const terms = historical
    ? [
        "v.tenant_id=$1",
        "v.finalized_at IS NOT NULL",
        "v.projection->>'attempted'='true'",
        `${historyTime(aggregation)}>=$2`,
        `${historyTime(aggregation)}<$3`,
      ]
    : ["v.tenant_id=$1"];
  const bind = (value: unknown) => {
    values.push(value);
    return "$" + values.length;
  };
  const filters = params.getAll("filters[]"),
    metricFilters = params.getAll("metric_filters[]");
  if (filters.length > 20 || metricFilters.length > 20)
    throw apiError(400, "invalid_parameters", "Too many analytics filters.");
  const traceIncludes: string[] = [];
  for (const value of filters) {
    const match = value.match(/^([!+-]?)([a-z][a-z0-9_]*):(.*)$/s);
    if (
      !match ||
      match[3].length >
        (match[2] === "video_cdn_trace" ? MAX_CDN_TRACE_SELECTOR_LENGTH : 512)
    )
      throw apiError(
        400,
        "invalid_filter",
        "Unsupported analytics filter syntax.",
      );
    if (match[2] === "video_cdn_trace") {
      const expression = "v.projection->'cdnTrace'",
        known = `jsonb_typeof(${expression})='array'`,
        complete = "v.projection->>'cdnTraceComplete'='true'";
      let predicate: string;
      if (["+", "-"].includes(match[1])) {
        const provider = cdnName(match[3]);
        if (provider === null)
          throw apiError(400, "invalid_filter", "Invalid trace element.");
        const member = `(${expression} ? ${bind(provider)})`;
        predicate =
          match[1] === "+"
            ? `(${known} AND ${member})`
            : `(${known} AND ${complete} AND NOT ${member})`;
      } else {
        if (!match[3].startsWith("[") || !match[3].endsWith("]"))
          throw apiError(
            400,
            "invalid_filter",
            "Trace equality requires an ordered array.",
          );
        let members: unknown[];
        try {
          members = match[3].includes('"')
            ? JSON.parse(match[3])
            : match[3].slice(1, -1).trim()
              ? match[3].slice(1, -1).split(",")
              : [];
        } catch {
          throw apiError(400, "invalid_filter", "Invalid trace array.");
        }
        if (
          !Array.isArray(members) ||
          members.some((member) => cdnName(member) === null)
        )
          throw apiError(400, "invalid_filter", "Invalid trace array.");
        const parameter = bind(JSON.stringify(members.map(cdnName)));
        predicate = `(${known} AND ${complete} AND ${expression} ${match[1] === "!" ? "<>" : "="} ${parameter}::jsonb)`;
      }
      if (match[1] === "!" || match[1] === "-") terms.push(predicate);
      else traceIncludes.push(predicate);
      continue;
    }
    if (match[1] === "+" || match[1] === "-")
      throw apiError(
        400,
        "invalid_filter",
        "Membership requires a trace dimension.",
      );
    const dimension = dataDimension(match[2]);
    terms.push(
      `(${dimension}) ${match[1] ? "IS DISTINCT FROM" : "="} ${bind(match[3])}`,
    );
  }
  if (traceIncludes.length) terms.push("(" + traceIncludes.join(" OR ") + ")");
  for (const value of metricFilters) {
    const match = value.match(
      /^([a-z][a-z0-9_]*)(>=|<=|>|<|=)(-?\d+(?:\.\d+)?)$/,
    );
    if (
      !match ||
      !Number.isFinite(Number(match[3])) ||
      Math.abs(Number(match[3])) > 1e12 ||
      ["views", "unique_viewers"].includes(match[1])
    )
      throw apiError(
        400,
        "invalid_filter",
        "Unsupported per-view metric filter.",
      );
    terms.push(
      `(${dataMetric(match[1]).expression})${match[2]}${bind(Number(match[3]))}::double precision`,
    );
  }
  if (params.has("viewer_id"))
    terms.push(`v.projection->>'viewerId'=${bind(params.get("viewer_id"))}`);
  if (params.has("error_id")) {
    const id = params.get("error_id")!;
    if (!/^\d{1,15}$/.test(id) || !Number.isSafeInteger(Number(id)))
      throw apiError(400, "invalid_filter", "Invalid error ID.");
    terms.push(
      `EXISTS(SELECT 1 FROM jsonb_array_elements(v.projection->'errors') e WHERE ${errorIdExpression()}=${bind(id)}::bigint)`,
    );
  }
  const direction = params.get("order_direction") ?? "desc";
  if (!["asc", "desc"].includes(direction))
    throw apiError(400, "invalid_parameters", "Invalid analytics order.");
  const limit = positive(params.get("limit"), 25, 100),
    page = positive(params.get("page"), 1, 100000);
  return {
    params,
    timeframe,
    values,
    where: terms.join(" AND "),
    limit,
    offset: (page - 1) * limit,
    direction: direction === "asc" ? "ASC" : "DESC",
  };
}
