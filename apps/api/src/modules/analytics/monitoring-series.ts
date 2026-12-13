import type { FastifyInstance } from "fastify";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import { dataQuery } from "./query-contract.js";
import { readMonitoring } from "./monitoring.js";

/** New series use complete grid buckets; existing snapshot/alert semantics stay unchanged. */
export async function readMonitoringBreakdownSeries(
  url: string,
  tenant: string,
  metric: string,
  now = Date.now(),
) {
  const params = new URL(url, "http://local").searchParams;
  const allowed = [
    "dimension",
    "timeframe[]",
    "filters[]",
    "limit",
    "order_by",
    "order_direction",
  ];
  for (const key of params.keys())
    if (!allowed.includes(key))
      throw apiError(
        400,
        "unsupported_option",
        "Unsupported monitoring series option.",
      );
  const frame = params.getAll("timeframe[]");
  const endDefault = Math.floor((now - 15000) / 5000) * 5;
  if (!frame.length) {
    params.append("timeframe[]", String(endDefault - 60));
    params.append("timeframe[]", String(endDefault));
  }
  const q = dataQuery("/?" + params, tenant, allowed, "view_end", now, false);
  // The shared duration parser uses ceil seconds; resolve relative windows from a completed second.
  const currentSecond = Math.floor(now / 1000);
  const timeframe =
    frame.length === 1
      ? [currentSecond - (q.timeframe[1] - q.timeframe[0]), currentSecond]
      : q.timeframe;
  if (
    timeframe[0] * 1000 < now - 86400000 ||
    timeframe[1] * 1000 > now ||
    timeframe[1] - timeframe[0] > 600
  )
    throw apiError(
      400,
      "invalid_timeframe",
      "Monitoring series require at most10 minutes within24 hours.",
    );
  const start = Math.ceil(timeframe[0] / 5) * 5000,
    end = Math.floor(timeframe[1] / 5) * 5000;
  if (start >= end)
    throw apiError(
      400,
      "invalid_timeframe",
      "No complete five-second buckets in the requested period.",
    );
  const order = params.get("order_by") ?? "value";
  if (!["value", "views", "field"].includes(order))
    throw apiError(
      400,
      "unsupported_order",
      "Unsupported monitoring series order.",
    );
  const scalar = new URLSearchParams();
  scalar.set("timestamp", String(start / 1000));
  scalar.set("dimension", params.get("dimension") ?? "");
  for (const value of params.getAll("filters[]"))
    scalar.append("filters[]", value);
  const snapshot = await readMonitoring(
    "/?" + scalar,
    tenant,
    metric,
    true,
    now,
    undefined,
    false,
    { start, end: end - 5000 },
  );
  type Row = {
    date: string;
    value: string | null;
    metric_value: number | null;
    concurrent_viewers: number;
    [key: string]: unknown;
  };
  const rows = snapshot.data as unknown as Row[];
  const limit = params.has("limit") ? q.limit : 10;
  const field =
    order === "value"
      ? "metric_value"
      : order === "views"
        ? "concurrent_viewers"
        : "value";
  const label = (a: string | null, b: string | null) =>
    a === null
      ? b === null
        ? 0
        : 1
      : b === null
        ? -1
        : a < b
          ? -1
          : a > b
            ? 1
            : 0;
  const compare = (a: Row, b: Row) => {
    const x = a[field],
      y = b[field];
    if (x == null || y == null)
      return x == null ? (y == null ? label(a.value, b.value) : 1) : -1;
    const n =
      typeof x === "number" && typeof y === "number"
        ? x - y
        : String(x) < String(y)
          ? -1
          : String(x) > String(y)
            ? 1
            : 0;
    return n ? (q.direction === "ASC" ? n : -n) : label(a.value, b.value);
  };
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const list = groups.get(row.date) ?? [];
    list.push(row);
    groups.set(row.date, list);
  }
  const data = [];
  for (let t = start; t < end; t += 5000) {
    const date = new Date(t).toISOString();
    data.push({
      date,
      values: (groups.get(date) ?? [])
        .sort(compare)
        .slice(0, limit)
        .map(({ date: _, ...value }) => value),
    });
  }
  return {
    data,
    total_row_count: data.length,
    timeframe: [start / 1000, end / 1000],
    meta: snapshot.meta,
    orilla: {
      algorithm: "orilla.monitoring-groups.v1",
      selection: "topN_per_bucket",
      limit,
      default_lag_seconds: 15,
      private_mux_parity: false,
    },
  };
}

const edges = [0, 100, 500, 1000, 2000, 5000, 10000, 15000] as const;
function percentile(sorted: number[], ratio: number) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * ratio,
    lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo);
}
export async function readMonitoringHistogram(
  url: string,
  tenant: string,
  metric: string,
  now = Date.now(),
) {
  if (metric !== "video-startup-time")
    throw apiError(
      400,
      "unsupported_metric",
      "Unknown monitoring histogram metric.",
    );
  const params = new URL(url, "http://local").searchParams;
  for (const key of params.keys())
    if (key !== "filters[]")
      throw apiError(
        400,
        "unsupported_option",
        "Histogram accepts filters only.",
      );
  const q = dataQuery(url, tenant, [], "view_end", now, false),
    end = Math.floor(now / 60000) * 60000,
    start = end - 1800000;
  const values = [...q.values, start, end],
    from = "$" + (values.length - 1) + "::bigint",
    to = "$" + values.length + "::bigint";
  let result;
  try {
    result = await transaction(async (db) => {
      await db.query("SET LOCAL statement_timeout='5000ms'");
      return (
        await db.query(
          `WITH candidates AS MATERIALIZED (
   SELECT v.id,v.projection FROM data_views v WHERE ${q.where}
    AND v.first_event_at<to_timestamp(${to}/1000.0) AND v.last_event_at>=to_timestamp(${from}/1000.0)
    ORDER BY v.id LIMIT 5001
  ),bounded AS MATERIALIZED(SELECT * FROM candidates WHERE(SELECT count(*) FROM candidates)<=5000),
  observed AS MATERIALIZED(
   SELECT b.id,b.projection,(b.projection->>'startupTimeMs')::double precision AS duration,s.frame_at
   FROM bounded b LEFT JOIN LATERAL(
    SELECT min((e.monitor->>'firstFrameAt')::double precision) AS frame_at FROM data_events e WHERE e.view_id=b.id AND e.monitor->>'firstFrame'='true'
   )s ON true WHERE b.projection->>'attempted'='true' AND b.projection->>'firstFrame'='true'
  )SELECT(SELECT count(*)>5000 FROM candidates) AS over_limit,
   COALESCE((SELECT jsonb_agg(jsonb_build_object('frame_at',frame_at,'duration',duration) ORDER BY frame_at,id)
    FROM observed WHERE frame_at>=${from} AND frame_at<${to} AND duration>=0),'[]'::jsonb) AS samples,
   (SELECT count(*)::int FROM observed WHERE frame_at>=${from} AND frame_at<${to} AND duration IS NULL) AS unknown_duration,
   (SELECT count(*)::int FROM observed WHERE frame_at IS NULL) AS unplaced`,
          values,
        )
      ).rows[0];
    });
  } catch (error) {
    if ((error as { code?: string }).code === "57014")
      throw apiError(429, "query_cost_limit", "Narrow histogram filters.");
    throw error;
  }
  if (result.over_limit)
    throw apiError(
      429,
      "query_population_limit",
      "Use filters to monitor fewer than5000 candidate views.",
    );
  const samples = result.samples as Array<{
    frame_at: number;
    duration: number;
  }>;
  const groups = new Map<number, number[]>();
  for (const sample of samples) {
    const t = Math.floor(sample.frame_at / 60000) * 60000,
      list = groups.get(t) ?? [];
    list.push(sample.duration);
    groups.set(t, list);
  }
  const data = [];
  for (let t = start; t < end; t += 60000) {
    const durations = (groups.get(t) ?? []).sort((a, b) => a - b),
      count = durations.length;
    const bucket_values = edges.map((lo, i) => {
      const n = durations.filter(
        (d) => d >= lo && (i === edges.length - 1 || d < edges[i + 1]),
      ).length;
      return { count: n, percentage: count ? n / count : 0 };
    });
    data.push({
      timestamp: new Date(t).toISOString(),
      average: count ? durations.reduce((a, b) => a + b, 0) / count : null,
      median: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      sum: count,
      bucket_values,
      max_percentage: Math.max(...bucket_values.map((b) => b.percentage)),
    });
  }
  return {
    data,
    total_row_count: data.length,
    timeframe: [start / 1000, end / 1000],
    meta: {
      bucket_unit: "milliseconds",
      buckets: edges.map((start, i) => ({ start, end: edges[i + 1] ?? null })),
    },
    orilla: {
      algorithm: "orilla.monitoring-startup.v1",
      coverage: {
        eligible_views: samples.length,
        unknown_startup_time_views: result.unknown_duration,
        unplaced_first_frame_views: result.unplaced,
      },
      population:
        "successful observed first frame; latest recorded startupTimeMs; unknown duration/placement excluded",
      interval: "[start,end)",
      percentiles: "linear_interpolation",
      max_candidate_views: 5000,
      sql_timeout_ms: 5000,
      private_mux_parity: false,
    },
  };
}
export async function dataMonitoringSeriesRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    for (const kind of [
      "breakdown-timeseries",
      "histogram-timeseries",
    ] as const)
      app.get<{ Params: { metric: string } }>(
        prefix + "/monitoring/metrics/:metric/" + kind,
        {
          schema: {
            tags: ["Monitoring"],
            description:
              kind === "breakdown-timeseries"
                ? "Five-second grouped monitoring, per-bucket topN and bounded windows."
                : "Recorded startup time distributions over30 complete UTC minutes, with unknown coverage.",
            security:
              prefix === "/data/v1" ? [{ muxToken: [] }] : [{ apiKey: [] }],
          },
        },
        (req) =>
          kind === "breakdown-timeseries"
            ? readMonitoringBreakdownSeries(
                req.url,
                req.tenantId,
                req.params.metric,
              )
            : readMonitoringHistogram(req.url, req.tenantId, req.params.metric),
      );
  }
}
