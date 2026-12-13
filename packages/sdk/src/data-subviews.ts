import type { DataRequest } from "./data.js";
import type { RequestOptions } from "./types.js";

const renditionDimensions = [
  "video_source_bitrate",
  "video_source_width",
  "video_source_height",
  "video_source_fps",
  "video_source_codec",
  "video_source_rendition_name",
] as const;
const viewDimensions = [
  "video_id",
  "video_title",
  "video_series",
  "player_name",
  "player_version",
  "player_software_version",
  "viewer_device_category",
  "viewer_device_name",
  "viewer_connection_type",
  "browser",
  "browser_version",
  "operating_system",
  "operating_system_version",
  "player_software",
  "stream_type",
  "viewer_user_id",
  "view_session_id",
  "playback_failure",
  "video_startup_failure",
] as const;
export type SubviewType = "rendition" | "playback_mode";
export type SubviewRenditionDimension = (typeof renditionDimensions)[number];
export type SubviewViewDimension = (typeof viewDimensions)[number];
export type SubviewDimension<T extends SubviewType = SubviewType> =
  | SubviewViewDimension
  | (T extends "rendition"
      ? SubviewRenditionDimension
      : "player_playback_mode");
export interface SubviewWindow {
  timeframe?:
    | readonly [number, number]
    | readonly [string]
    | readonly [string, string];
  /** Same-dimension includes are OR; dimensions and exclusions are AND. __empty__ selects missing; prefix a backslash for a literal. */
  filters?: readonly string[];
}
type Grouping<T extends SubviewType> = T extends "rendition"
  ? { group_by?: readonly SubviewRenditionDimension[] }
  : { group_by?: never };
export type SubviewBreakdownQuery<T extends SubviewType = SubviewType> =
  SubviewWindow & Grouping<T> & { limit?: number; page?: number };
export type SubviewComparisonQuery<T extends SubviewType = SubviewType> =
  SubviewWindow &
    Grouping<T> & {
      dimension: SubviewDimension<T>;
      values: readonly string[];
      breakdown_value_limit?: number;
    };
export type SubviewTimeseriesQuery<T extends SubviewType = SubviewType> =
  SubviewWindow &
    Grouping<T> & {
      time_granularity?: "hour" | "day";
      breakdown_value_limit?: number;
    };
export interface SubviewDimensionValuesQuery extends SubviewWindow {
  limit?: number;
  page?: number;
  order_by?: "playing_time" | "value";
  order_direction?: "asc" | "desc";
  query?: string;
}
export interface SubviewMeta {
  subview_type: SubviewType;
  metric: "playing_time";
  unit: "ms";
  group_by?: readonly string[];
  dimension?: string;
  dimension_name?: string;
  time_granularity?: "hour" | "day";
  complete_through?: string;
}
export interface SubviewCoverage {
  algorithm: "orilla.subview-counters.v1";
  status: "ready" | "no_views" | "coverage_unavailable";
  overall_ms: number;
  coverage: {
    selected_views: number;
    usable_views: number;
    excluded_views: number;
    unplaced_views: number;
    unknown_group_ms: number;
  };
}
export interface SubviewEnvelope<T> {
  data: T;
  meta: SubviewMeta;
  timeframe: [number, number];
  total_row_count: number | null;
  orilla: SubviewCoverage;
}
export interface SubviewBreakdownRow {
  breakdown_value: string;
  metric_value: number;
  group_by_values: (string | number | null)[] | null;
  orilla: { percentage: number | null; synthetic_other: boolean };
}
export interface SubviewDimensionValue {
  value: string;
  playing_time: number;
  orilla: { display_value: string | null; is_missing: boolean };
}
export interface SubviewComparisonGroup {
  dimension_value: string;
  values: SubviewBreakdownRow[];
}
export interface SubviewTimeseriesBucket {
  date: string;
  status: "complete" | "partial";
  values: SubviewBreakdownRow[];
}
export interface SubviewTimeseriesResponse
  extends SubviewEnvelope<SubviewTimeseriesBucket[]> {
  meta: SubviewMeta & {
    group_by: string[];
    time_granularity: "hour" | "day";
    complete_through: string;
  };
  orilla: SubviewCoverage & { breakdown: SubviewBreakdownRow[] };
}
export interface SubviewDimensionsResponse {
  data: {
    view: SubviewViewDimension[];
    subview: (SubviewRenditionDimension | "player_playback_mode")[];
  };
  total_row_count: null;
}
export interface SubviewPage<T> extends SubviewEnvelope<T[]>, AsyncIterable<T> {
  total_row_count: number;
  hasNextPage(): boolean;
  getNextPage(): Promise<SubviewPage<T>>;
}
export interface SubviewPagePromise<T>
  extends Promise<SubviewPage<T>>,
    AsyncIterable<T> {}
type Operation =
  | "overall"
  | "breakdown"
  | "comparison"
  | "timeseries"
  | "values";
function fail(message: string): never {
  throw new TypeError(message);
}
function validateType(type: SubviewType) {
  if (type !== "rendition" && type !== "playback_mode")
    fail("Unsupported subview type.");
  return type;
}
function validateDimension(type: SubviewType, dimension: string) {
  if (
    typeof dimension !== "string" ||
    ![
      ...viewDimensions,
      ...(type === "rendition"
        ? renditionDimensions
        : ["player_playback_mode"]),
    ].includes(dimension)
  )
    fail("Unsupported subview dimension.");
  return dimension;
}
function selector(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 513)
    fail("Invalid subview dimension value.");
  const decoded = value.startsWith("\\")
    ? value.slice(1)
    : value === "__empty__"
      ? null
      : value;
  if (decoded !== null && decoded.length > 512)
    fail("Invalid subview dimension value.");
  return decoded;
}
function parameters(
  type: SubviewType,
  op: Operation,
  input: object | undefined,
): Record<string, unknown> {
  if (
    input !== undefined &&
    (!input || typeof input !== "object" || Array.isArray(input))
  )
    fail("Invalid subview query.");
  const allowed: Record<Operation, string[]> = {
    overall: ["timeframe", "filters"],
    breakdown: ["timeframe", "filters", "group_by", "limit", "page"],
    comparison: [
      "timeframe",
      "filters",
      "group_by",
      "dimension",
      "values",
      "breakdown_value_limit",
    ],
    timeseries: [
      "timeframe",
      "filters",
      "group_by",
      "time_granularity",
      "breakdown_value_limit",
    ],
    values: [
      "timeframe",
      "filters",
      "limit",
      "page",
      "order_by",
      "order_direction",
      "query",
    ],
  };
  const fields = input as Record<string, unknown> | undefined,
    result: Record<string, unknown> = {};
  for (const key of Object.keys(fields ?? {}))
    if (!allowed[op].includes(key)) fail("Unsupported subview query option.");
  const timeframe = fields?.timeframe;
  if (timeframe !== undefined) {
    if (!Array.isArray(timeframe)) fail("Invalid subview timeframe.");
    if (timeframe.length === 1 && typeof timeframe[0] === "string") {
      const duration = timeframe[0].match(
          /^([1-9]\d*):(seconds|minutes|hours|days)$/,
        ),
        units: Record<string, number> = {
          seconds: 1,
          minutes: 60,
          hours: 3600,
          days: 86400,
        };
      if (!duration || Number(duration[1]) * units[duration[2]] > 2592000)
        fail("Invalid subview timeframe.");
    } else if (
      timeframe.length !== 2 ||
      !timeframe.every((v) =>
        typeof v === "number"
          ? Number.isSafeInteger(v) && v >= 0
          : typeof v === "string" &&
            /^\d+$/.test(v) &&
            Number.isSafeInteger(Number(v)),
      ) ||
      Number(timeframe[0]) >= Number(timeframe[1]) ||
      Number(timeframe[1]) - Number(timeframe[0]) > 2592000
    )
      fail("Invalid subview timeframe.");
    result["timeframe[]"] = timeframe;
  }
  const filters = fields?.filters;
  if (filters !== undefined) {
    if (!Array.isArray(filters) || filters.length > 20)
      fail("Invalid subview filters.");
    for (const filter of filters) {
      const match =
        typeof filter === "string"
          ? filter.match(/^!?([a-z][a-z0-9_]*):(.*)$/s)
          : null;
      if (!match) fail("Invalid subview filter.");
      validateDimension(type, match[1]);
      selector(match[2]);
    }
    result["filters[]"] = filters;
  }
  const group = fields?.group_by;
  if (group !== undefined) {
    if (
      type !== "rendition" ||
      !Array.isArray(group) ||
      !group.length ||
      group.length > 6 ||
      new Set(group).size !== group.length ||
      group.some((v) => !renditionDimensions.includes(v))
    )
      fail("Invalid subview grouping.");
    result["group_by[]"] = group;
  }
  for (const [name, max] of [
    ["limit", op === "values" ? 250 : 100],
    ["page", 1000000],
    ["breakdown_value_limit", 100],
  ] as const) {
    const value = fields?.[name];
    if (value !== undefined) {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > max
      )
        fail("Invalid subview pagination or limit.");
      result[name] = value;
    }
  }
  if (op === "comparison") {
    const dimension = fields?.dimension;
    if (typeof dimension !== "string")
      fail("A comparison dimension is required.");
    validateDimension(type, dimension);
    const values = fields?.values;
    if (!Array.isArray(values) || !values.length || values.length > 4)
      fail("Select one to four comparison values.");
    const decoded = values.map(selector);
    if (new Set(decoded).size !== decoded.length)
      fail("Comparison values must be unique.");
    result.dimension = dimension;
    result["values[]"] = values;
  }
  for (const [name, values] of [
    ["time_granularity", ["hour", "day"]],
    ["order_by", ["playing_time", "value"]],
    ["order_direction", ["asc", "desc"]],
  ] as const) {
    const value = fields?.[name];
    if (value !== undefined) {
      if (
        typeof value !== "string" ||
        !(values as readonly string[]).includes(value)
      )
        fail("Invalid subview ordering or granularity.");
      result[name] = value;
    }
  }
  if (fields?.query !== undefined) {
    if (typeof fields.query !== "string" || fields.query.length > 512)
      fail("Invalid subview search.");
    result.query = fields.query;
  }
  return result;
}

/** Each page retains the full envelope. Iteration terminates on an empty page,
 * matching the public client's pagination without discarding coverage metadata. */
function pages<T>(
  load: (params: Record<string, unknown>) => Promise<SubviewEnvelope<T[]>>,
  params: Record<string, unknown>,
): SubviewPagePromise<T> {
  const make = async (
    query: Record<string, unknown>,
  ): Promise<SubviewPage<T>> => {
    const body = await load(query),
      page = Number(query.page ?? 1);
    const result: SubviewPage<T> = {
      ...body,
      total_row_count: body.total_row_count ?? 0,
      hasNextPage: () => body.data.length > 0,
      getNextPage: async () => {
        if (!body.data.length || page >= 1000000)
          throw new RangeError("No next subview page is available.");
        return make({ ...query, page: page + 1 });
      },
      async *[Symbol.asyncIterator]() {
        let current: SubviewPage<T> = result;
        while (true) {
          for (const item of current.data) yield item;
          if (!current.hasNextPage()) return;
          current = await current.getNextPage();
        }
      },
    };
    return result;
  };
  const first = make(params) as SubviewPagePromise<T>;
  first[Symbol.asyncIterator] = async function* () {
    yield* await first;
  };
  return first;
}

export function createSubviewResources(request: DataRequest) {
  const metricPath = (
    metric: "playing_time",
    type: SubviewType,
    route: string,
  ) => {
    validateType(type);
    if (metric !== "playing_time")
      fail("Only playing_time subview metrics are supported.");
    return `data/v1/subview-metrics/${metric}/${type}/${route}`;
  };
  return {
    subviewMetrics: {
      getOverallValues: (
        metric: "playing_time",
        type: SubviewType,
        query?: SubviewWindow,
        options?: RequestOptions,
      ) =>
        request<SubviewEnvelope<{ metric_value: number }>>(
          "GET",
          metricPath(metric, type, "overall"),
          undefined,
          options,
          parameters(type, "overall", query),
          true,
        ),
      listBreakdownValues: <T extends SubviewType>(
        metric: "playing_time",
        type: T,
        query?: SubviewBreakdownQuery<T>,
        options?: RequestOptions,
      ) => {
        const path = metricPath(metric, type, "breakdown"),
          params = parameters(type, "breakdown", query);
        return pages<SubviewBreakdownRow>(
          (q) => request("GET", path, undefined, options, q, true),
          params,
        );
      },
      listComparisonValues: <T extends SubviewType>(
        metric: "playing_time",
        type: T,
        query: SubviewComparisonQuery<T>,
        options?: RequestOptions,
      ) =>
        request<SubviewEnvelope<SubviewComparisonGroup[]>>(
          "GET",
          metricPath(metric, type, "comparison"),
          undefined,
          options,
          parameters(type, "comparison", query),
          true,
        ),
      getBreakdownTimeseries: <T extends SubviewType>(
        metric: "playing_time",
        type: T,
        query?: SubviewTimeseriesQuery<T>,
        options?: RequestOptions,
      ) =>
        request<SubviewTimeseriesResponse>(
          "GET",
          metricPath(metric, type, "breakdown-timeseries"),
          undefined,
          options,
          parameters(type, "timeseries", query),
          true,
        ),
      listDimensions: (type: SubviewType, options?: RequestOptions) =>
        request<SubviewDimensionsResponse>(
          "GET",
          `data/v1/subview-metrics/${validateType(type)}/dimensions`,
          undefined,
          options,
          undefined,
          true,
        ),
      listDimensionValues: <T extends SubviewType>(
        type: T,
        dimension: SubviewDimension<T>,
        query?: SubviewDimensionValuesQuery,
        options?: RequestOptions,
      ) => {
        validateType(type);
        validateDimension(type, dimension);
        const params = parameters(type, "values", query),
          path = `data/v1/subview-metrics/${type}/dimensions/${encodeURIComponent(dimension)}`;
        return pages<SubviewDimensionValue>(
          (q) => request("GET", path, undefined, options, q, true),
          params,
        );
      },
    },
  };
}
