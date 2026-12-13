import { apiError } from "../../shared/auth.js";
import { DATA_DIMENSIONS, dataQuery } from "./query-contract.js";
import {
  RENDITION_DIMENSIONS,
  type SubviewDimension,
  type SubviewType,
} from "../../../../../packages/data/src/subviews.js";

export type SubviewOperation =
  | "overall"
  | "breakdown"
  | "comparison"
  | "timeseries"
  | "dimensions"
  | "values";
export interface SubviewFilter {
  dimension: string;
  negative: boolean;
  value: string | null;
}
const invalid = (message: string) =>
  apiError(400, "invalid_parameters", message);
export const subviewDimensions = (
  type: SubviewType,
): readonly SubviewDimension[] =>
  type === "rendition" ? RENDITION_DIMENSIONS : ["player_playback_mode"];
export function subviewValue(selector: string): string | null {
  if (selector.length > 513)
    throw invalid("Subview dimension value exceeds its limit.");
  const value = selector.startsWith("\\")
    ? selector.slice(1)
    : selector === "__empty__"
      ? null
      : selector;
  if (value !== null && value.length > 512)
    throw invalid("Subview dimension value exceeds its limit.");
  return value;
}
export function subviewSelector(value: string | null): string {
  return value === null
    ? "__empty__"
    : value === "" || value === "__empty__" || value.startsWith("\\")
      ? "\\" + value
      : value;
}
/** Includes within one dimension are OR; dimensions and all exclusions are AND. */
export function matchesSubviewFilters(
  filters: readonly SubviewFilter[],
  resolve: (dimension: string) => string | null,
): boolean {
  const positives = new Map<string, (string | null)[]>();
  for (const filter of filters) {
    if (filter.negative) {
      if (resolve(filter.dimension) === filter.value) return false;
    } else {
      const list = positives.get(filter.dimension) ?? [];
      list.push(filter.value);
      positives.set(filter.dimension, list);
    }
  }
  for (const [dimension, values] of positives)
    if (!values.includes(resolve(dimension))) return false;
  return true;
}
export interface SubviewQuery {
  operation: SubviewOperation;
  type: SubviewType;
  timeframe: [number, number];
  groupBy: readonly SubviewDimension[];
  viewFilters: SubviewFilter[];
  subviewFilters: SubviewFilter[];
  viewWhere: string;
  values: unknown[];
  limit: number;
  offset: number;
  topN: number;
  direction: "asc" | "desc";
  orderBy: "playing_time" | "value";
  query: string;
  dimension?: string;
  comparisonValues: { selector: string; value: string | null }[];
  granularity: "hour" | "day";
}
export function subviewQuery(
  url: string,
  tenant: string,
  operation: string,
  type: string,
  now = Date.now(),
): SubviewQuery {
  if (type !== "rendition" && type !== "playback_mode")
    throw invalid("Unsupported subview type.");
  const options: Record<SubviewOperation, string[]> = {
    overall: ["timeframe[]", "filters[]"],
    breakdown: ["timeframe[]", "filters[]", "group_by[]", "limit", "page"],
    comparison: [
      "timeframe[]",
      "filters[]",
      "group_by[]",
      "dimension",
      "values[]",
      "breakdown_value_limit",
    ],
    timeseries: [
      "timeframe[]",
      "filters[]",
      "group_by[]",
      "time_granularity",
      "breakdown_value_limit",
    ],
    dimensions: [],
    values: [
      "timeframe[]",
      "filters[]",
      "limit",
      "page",
      "order_by",
      "order_direction",
      "query",
    ],
  };
  if (!Object.hasOwn(options, operation))
    throw invalid("Unsupported subview operation.");
  const op = operation as SubviewOperation,
    params = new URL(url, "http://local").searchParams;
  for (const key of params.keys())
    if (
      !options[op].includes(key) ||
      (!key.endsWith("[]") && params.getAll(key).length !== 1)
    )
      throw apiError(
        400,
        "unsupported_option",
        "Unsupported subview query option.",
      );
  const time = new URLSearchParams();
  for (const value of params.getAll("timeframe[]"))
    time.append("timeframe[]", value);
  const { timeframe } = dataQuery(
    "/?" + time,
    tenant,
    [],
    "view_end",
    now,
    false,
  );
  if (timeframe[1] - timeframe[0] > 30 * 86400)
    throw invalid("Subview timeframe cannot exceed thirty days.");
  const dimensions = subviewDimensions(type),
    group = params.getAll("group_by[]");
  if (
    params.has("group_by[]") &&
    (type === "playback_mode" ||
      group.length === 0 ||
      group.length > 6 ||
      new Set(group).size !== group.length ||
      group.some((g) => !dimensions.includes(g as SubviewDimension)))
  )
    throw invalid("Unsupported subview grouping.");
  const viewFilters: SubviewFilter[] = [],
    subviewFilters: SubviewFilter[] = [],
    filters = params.getAll("filters[]");
  if (filters.length > 20) throw invalid("Too many subview filters.");
  for (const filter of filters) {
    const match = filter.match(/^(!?)([a-z][a-z0-9_]*):(.*)$/s);
    if (
      !match ||
      (!DATA_DIMENSIONS.has(match[2]) &&
        !dimensions.includes(match[2] as SubviewDimension))
    )
      throw invalid("Unsupported subview filter.");
    (DATA_DIMENSIONS.has(match[2]) ? viewFilters : subviewFilters).push({
      dimension: match[2],
      negative: match[1] === "!",
      value: subviewValue(match[3]),
    });
  }
  const positive = (name: string, fallback: number, max: number) => {
    const raw = params.get(name);
    if (raw === null) return fallback;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > max)
      throw invalid("Invalid subview pagination or limit.");
    return Number(raw);
  };
  const limit = positive("limit", 25, op === "values" ? 250 : 100),
    page = positive("page", 1, 1000000),
    topN = positive("breakdown_value_limit", 10, 100);
  const direction = params.get("order_direction") ?? "desc",
    orderBy = params.get("order_by") ?? "playing_time",
    granularity = params.get("time_granularity") ?? "hour",
    query = params.get("query") ?? "";
  if (
    (direction !== "asc" && direction !== "desc") ||
    (orderBy !== "playing_time" && orderBy !== "value") ||
    (granularity !== "hour" && granularity !== "day") ||
    query.length > 512
  )
    throw invalid("Invalid subview sorting, query or granularity.");
  const dimension = params.get("dimension") ?? undefined,
    comparisonValues = params
      .getAll("values[]")
      .map((selector) => ({ selector, value: subviewValue(selector) }));
  if (
    op === "comparison" &&
    (!dimension ||
      (!DATA_DIMENSIONS.has(dimension) &&
        !dimensions.includes(dimension as SubviewDimension)) ||
      !comparisonValues.length ||
      comparisonValues.length > 4 ||
      new Set(comparisonValues.map((v) => v.value)).size !==
        comparisonValues.length)
  )
    throw invalid(
      "Provide one supported comparison dimension and one to four unique values.",
    );
  const values: unknown[] = [tenant, timeframe[0] * 1000, timeframe[1] * 1000];
  const terms = [
    "v.tenant_id=$1",
    "v.projection->>'attempted'='true'",
    "COALESCE((v.subviews->>'firstOccurredAt')::double precision,EXTRACT(EPOCH FROM v.first_event_at)*1000)<$3",
    "COALESCE((v.subviews->>'lastOccurredAt')::double precision,EXTRACT(EPOCH FROM v.last_event_at)*1000)>=$2",
  ];
  const bind = (value: unknown) => {
    values.push(value);
    return "$" + values.length;
  };
  const included = new Map<string, (string | null)[]>();
  for (const f of viewFilters) {
    const sql = DATA_DIMENSIONS.get(f.dimension)!;
    if (f.negative)
      terms.push(`(${sql}) IS DISTINCT FROM ${bind(f.value)}::text`);
    else {
      const list = included.get(f.dimension) ?? [];
      list.push(f.value);
      included.set(f.dimension, list);
    }
  }
  for (const [dimension, items] of included) {
    const sql = DATA_DIMENSIONS.get(dimension)!;
    terms.push(
      "(" +
        items
          .map((value) => `(${sql}) IS NOT DISTINCT FROM ${bind(value)}::text`)
          .join(" OR ") +
        ")",
    );
  }
  return {
    operation: op,
    type,
    timeframe,
    groupBy: group.length ? (group as SubviewDimension[]) : dimensions,
    viewFilters,
    subviewFilters,
    viewWhere: terms.join(" AND "),
    values,
    limit,
    offset: (page - 1) * limit,
    topN,
    direction,
    orderBy,
    query,
    dimension,
    comparisonValues,
    granularity,
  };
}
