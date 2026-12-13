import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import {
  DATA_METRICS,
  DATA_DIMENSIONS,
  dataMetric,
  dataCohort,
  dataQuery,
  aggregateExpression,
  measurementFor,
  historyTime,
} from "./query-contract.js";

const maxViews = 100000,
  maxGroups = 10000;
export const QUALITY_INSIGHT_METRICS = DATA_METRICS.filter(
  (m) => !["views", "unique_viewers", "playing_time"].includes(m.id),
).map((m) => m.id);
export const VOLUME_INSIGHT_METRICS = [
  "views",
  "unique_viewers",
  "playing_time",
];
export const INSIGHT_DIMENSIONS = [
  "video_id",
  "video_title",
  "video_series",
  "browser",
  "browser_version",
  "operating_system",
  "operating_system_version",
  "viewer_device_category",
  "viewer_device_name",
  "viewer_connection_type",
  "player_name",
  "player_version",
  "player_software",
  "player_software_version",
  "stream_type",
  "cdn",
];
export const METRIC_ANALYSIS_POLICY = {
  max_views: maxViews,
  max_insight_groups: maxGroups,
  sql_timeout_ms: 5000,
  comparison_algorithm: "orilla.metric-snapshot.v1",
  insight_algorithm: "orilla.cohort-impact.v1",
  insight_metrics: DATA_METRICS.map((m) => m.id),
  volume_insight_algorithm: "orilla.volume-distribution.v1",
  volume_insight_metrics: VOLUME_INSIGHT_METRICS,
  insight_dimensions: INSIGHT_DIMENSIONS,
};
const name = (id: string) =>
  id.replaceAll("_", " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
const unit = (raw: string) =>
  raw === "ms"
    ? "milliseconds"
    : raw === "ratio"
      ? "percentage"
      : raw === "bps"
        ? "bits_per_second"
        : raw === "events_per_ms"
          ? raw
          : "number";
async function bounded<T>(
  selected: string,
  values: unknown[],
  consume: (db: PoolClient, count: number) => Promise<T>,
): Promise<T> {
  try {
    return await transaction(async (db) => {
      await db.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      await db.query("SET LOCAL statement_timeout='5000ms'");
      const count = Number(
        (
          await db.query(
            `SELECT count(*) AS n FROM (${selected} LIMIT 100001) limited`,
            values,
          )
        ).rows[0].n,
      );
      if (count > maxViews)
        throw apiError(
          413,
          "metric_analysis_limit",
          "Narrow timeframe or filters to at most100000 views.",
        );
      return consume(db, count);
    });
  } catch (error) {
    if ((error as { code?: string }).code === "57014")
      throw apiError(
        503,
        "metric_analysis_timeout",
        "Narrow timeframe or filters for metric analysis.",
      );
    throw error;
  }
}
export async function readMetricComparison(
  url: string,
  tenant: string,
  now = Date.now(),
) {
  const allowed = ["dimension", "value", "missing"],
    start = dataQuery(url, tenant, allowed, "view_start", now, true, 60),
    end = dataQuery(url, tenant, allowed, "view_end", now, true, 60);
  const values = [...start.values],
    scope = dataCohort(start.params, values);
  const selected = `SELECT v.id,v.projection FROM data_views v WHERE (${start.where} OR ${end.where})${scope ? " AND " + scope : ""}`;
  const inWindow = (aggregation: "view_start" | "view_end") =>
    `${historyTime(aggregation)}>=$2 AND ${historyTime(aggregation)}<$3`;
  return bounded(selected, values, async (db, count) => {
    const queries = DATA_METRICS.map(
      (
        metric,
        i,
      ) => `SELECT ${i} AS rank,jsonb_build_object('id','${metric.id}','unit','${metric.unit}',
   'values',jsonb_build_object(${metric.measurements.map((m) => `'${m}',${aggregateExpression(metric, m)}`).join(",")}),
   'selected_views',count(*),'valid_metric_views',count(${metric.expression}),'total_watch_time',sum((v.projection->>'watchTimeMs')::double precision),
   'total_playing_time',sum((v.projection->>'playingTimeMs')::double precision)) AS item FROM selected v WHERE ${inWindow(metric.aggregation)}`,
    );
    const result = (
      await db.query(
        `WITH selected AS MATERIALIZED (${selected}),metrics AS (${queries.join(" UNION ALL ")})
   SELECT (SELECT count(*)::int FROM selected v WHERE ${inWindow("view_start")}) AS started_views,
    (SELECT count(*)::int FROM selected v WHERE ${inWindow("view_end")}) AS ended_views,
    (SELECT jsonb_agg(item ORDER BY rank) FROM metrics) AS metrics`,
        values,
      )
    ).rows[0];
    const data = (
      result.metrics as Array<{
        id: string;
        unit: string;
        values: Record<string, number | null>;
        selected_views: number;
        valid_metric_views: number;
        total_watch_time: number | null;
        total_playing_time: number | null;
      }>
    ).map((row) => {
      const metric = dataMetric(row.id),
        value = row.values[metric.measurement];
      return {
        name: name(row.id),
        metric: row.id,
        type: unit(row.unit),
        ...(value === null ? {} : { value }),
        items: metric.measurements.map((measurement) => ({
          name: name(row.id) + " (" + measurement + ")",
          metric: row.id,
          type: measurement === "count" ? "number" : unit(row.unit),
          measurement,
          value: row.values[measurement],
        })),
        ...(row.id === "views"
          ? {
              started_views: result.started_views,
              ended_views: result.ended_views,
              view_count: result.started_views,
              watch_time: row.total_watch_time,
              total_playing_time: row.total_playing_time,
            }
          : {}),
        orilla: {
          unit: row.unit,
          measurement: metric.measurement,
          aggregation: metric.aggregation,
          selected_views: row.selected_views,
          valid_metric_views: row.valid_metric_views,
          unknown_metric_views: row.selected_views - row.valid_metric_views,
        },
      };
    });
    return {
      data,
      total_row_count: data.length,
      timeframe: start.timeframe,
      meta: { aggregation: "per_metric" },
      orilla: {
        algorithm: "orilla.metric-snapshot.v1",
        window_grace_seconds: 60,
        max_views: maxViews,
        sql_timeout_ms: 5000,
        selected_union_views: count,
        private_mux_parity: false,
      },
    };
  });
}
export async function readMetricInsights(
  url: string,
  tenant: string,
  id: string,
  now = Date.now(),
) {
  const metric = dataMetric(id);
  const volume = VOLUME_INSIGHT_METRICS.includes(id);
  const q = dataQuery(
      url,
      tenant,
      ["measurement", "order_direction"],
      metric.aggregation,
      now,
    ),
    measurement = measurementFor(metric, q.params.get("measurement"));
  if (!volume && !["avg", "median", "95th"].includes(measurement))
    throw apiError(
      400,
      "unsupported_measurement",
      "Quality insights support avg, median or95th.",
    );
  const selected = `SELECT v.id,v.projection FROM data_views v WHERE ${q.where}`;
  const dimensions = INSIGHT_DIMENSIONS.map(
    (d) => `('${d}',${DATA_DIMENSIONS.get(d)!})`,
  ).join(",");
  const expanded = `SELECT ${metric.expression} AS metric,(v.projection->>'watchTimeMs')::double precision AS watch_time,
  (v.projection->>'playingTimeMs')::double precision AS playing_time,x.dimension,x.field FROM selected v CROSS JOIN LATERAL(VALUES ${dimensions})x(dimension,field)`;
  return bounded(selected, q.values, async (db, count) => {
    const groupCount = Number(
      (
        await db.query(
          `WITH selected AS MATERIALIZED (${selected}) SELECT count(*) AS n FROM (
   SELECT x.dimension,x.field FROM selected v CROSS JOIN LATERAL(VALUES ${dimensions})x(dimension,field) GROUP BY 1,2 LIMIT 10001) groups`,
          q.values,
        )
      ).rows[0].n,
    );
    if (groupCount > maxGroups)
      throw apiError(
        413,
        "metric_group_limit",
        "Narrow timeframe or filters to at most10000 insight groups.",
      );
    const aggregate = aggregateExpression(
      { ...metric, expression: "v.metric" },
      measurement,
    );
    const result = (
      await db.query(
        `WITH selected AS MATERIALIZED (${selected}),expanded AS MATERIALIZED (${expanded}),
   available AS(SELECT dimension FROM expanded GROUP BY dimension HAVING count(field)>0),
   groups AS(SELECT v.dimension AS filter_column,v.field AS filter_value,${aggregate} AS metric,count(*)::int AS total_views,
    count(v.metric)::int AS valid_metric_views,sum(v.watch_time) AS total_watch_time,sum(v.playing_time) AS total_playing_time
    FROM expanded v JOIN available a ON a.dimension=v.dimension GROUP BY v.dimension,v.field HAVING count(v.metric)>0)
   SELECT (SELECT ${aggregateExpression(metric, measurement)} FROM selected v) AS baseline,
    (SELECT count(${metric.expression})::int FROM selected v) AS valid,
    COALESCE((SELECT jsonb_agg(to_jsonb(groups)) FROM groups),'[]'::jsonb) AS groups`,
        q.values,
      )
    ).rows[0];
    const baseline = result.baseline === null ? null : Number(result.baseline),
      known = Number(result.valid),
      higher = id === "weighted_average_bitrate";
    const contribution = volume && ["sum", "count"].includes(measurement),
      valueUnit =
        measurement === "count" && id !== "unique_viewers"
          ? "views"
          : metric.unit;
    type Group = {
      filter_column: string;
      filter_value: string | null;
      metric: number;
      total_views: number;
      valid_metric_views: number;
      total_watch_time: number | null;
      total_playing_time: number | null;
    };
    const data = (result.groups as Group[]).map(
      ({ valid_metric_views, ...row }) => ({
        ...row,
        negative_impact_score: volume
          ? contribution
            ? -row.metric
            : (baseline! - row.metric) * (valid_metric_views / known)
          : (higher ? row.metric - baseline! : baseline! - row.metric) *
            (valid_metric_views / known),
        orilla: {
          valid_metric_views,
          unknown_metric_views: row.total_views - valid_metric_views,
          population_share: valid_metric_views / known,
          ...(volume
            ? {
                metric_share:
                  contribution && baseline !== null && baseline > 0
                    ? row.metric / baseline
                    : null,
              }
            : {}),
        },
      }),
    );
    const direction = q.params.get("order_direction") ?? "asc";
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    data.sort((a, b) => {
      const delta = a.negative_impact_score - b.negative_impact_score;
      return (
        (delta ? (direction === "asc" ? delta : -delta) : 0) ||
        compare(a.filter_column, b.filter_column) ||
        (a.filter_value === null
          ? b.filter_value === null
            ? 0
            : 1
          : b.filter_value === null
            ? -1
            : compare(a.filter_value, b.filter_value))
      );
    });
    return {
      data,
      total_row_count: data.length,
      timeframe: q.timeframe,
      meta: { aggregation: metric.aggregation, measurement, unit: valueUnit },
      orilla: {
        algorithm: volume
          ? "orilla.volume-distribution.v1"
          : "orilla.cohort-impact.v1",
        family: volume ? "volume" : "quality",
        ranking: volume
          ? contribution
            ? "contribution"
            : "cohort_deviation"
          : "quality_impact",
        baseline,
        measurement,
        direction: volume
          ? "neutral"
          : higher
            ? "higher_is_better"
            : "lower_is_better",
        negative_means: volume
          ? contribution
            ? "larger_contribution"
            : "above_baseline"
          : "worse_than_baseline",
        coverage: {
          selected_views: count,
          valid_metric_views: known,
          unknown_metric_views: count - known,
        },
        max_views: maxViews,
        max_groups: maxGroups,
        sql_timeout_ms: 5000,
        dimensions: INSIGHT_DIMENSIONS,
        score_unit: valueUnit,
        causal: false,
        private_mux_parity: false,
      },
    };
  });
}
export async function dataMetricAnalysisRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    app.get(
      prefix + "/metrics/comparison",
      {
        schema: {
          tags: ["Metrics"],
          description:
            "One bounded snapshot of all supported metrics and measurements, with per-metric populations.",
        },
      },
      (req) => readMetricComparison(req.url, req.tenantId),
    );
    app.get<{ Params: { metric: string } }>(
      prefix + "/metrics/:metric/insights",
      {
        schema: {
          tags: ["Metrics"],
          description:
            "Quality cohort deviations and volume contributions using explicit owned algorithms; not causal/private Mux scoring.",
        },
      },
      (req) => readMetricInsights(req.url, req.tenantId, req.params.metric),
    );
  }
}
