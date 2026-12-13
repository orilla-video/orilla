import type { FastifyInstance } from "fastify";
import { pool } from "../../../../../packages/core/infrastructure/db.js";
import type {
  ViewProjection,
  MuxEvent,
} from "../../../../../packages/data/src/types.js";
import { DATA_LIMITS } from "../../../../../packages/data/src/types.js";
import { apiError } from "../../shared/auth.js";
import {
  aggregateExpression,
  DATA_DIMENSIONS,
  DATA_METRICS,
  dataDimension,
  dataMetric,
  dataQuery,
  dataCohort,
  errorIdExpression,
  historyTime,
  measurementFor,
} from "./query-contract.js";
import { MONITORING_METRICS } from "./monitoring.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import { DATA_VIEW_CSV_SCHEMA } from "../../../../../packages/data/src/view-export-csv.js";
import { DATA_VIEW_EXPORT_GRANT_SECONDS } from "../../../../../packages/core/data-view-exports.js";
import { ALERT_THRESHOLD_METRICS } from "../../../../../packages/data/src/alert-threshold.js";
import { ALERT_UNIQUE_VIEW_LIMIT } from "./alert-population.js";
import { METRIC_ANALYSIS_POLICY } from "./metric-analysis.js";
import { CDN_TRACE_DIMENSION, readCdnTraces } from "./cdn-traces.js";

const totals =
  "COUNT(*)::int AS total_views,SUM((v.projection->>'watchTimeMs')::double precision) AS total_watch_time,SUM((v.projection->>'playingTimeMs')::double precision) AS total_playing_time";
const nullableNumber = (value: unknown): number | null =>
  value == null ? null : Number(value);
const numeric = (row: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      keys.includes(key) ? nullableNumber(value) : value,
    ]),
  );
const iso = (time: number | null) =>
  time === null ? null : new Date(time).toISOString();
function viewSummary(row: { id: string; projection: ViewProjection }) {
  const p = row.projection,
    error = p.errors.find((e) => e.operational === true) ?? p.errors[0];
  return {
    id: row.id,
    view_id: p.viewId,
    video_id: p.videoId,
    viewer_id: p.viewerId,
    viewer_os_family: p.attributes.viewer_os_family ?? null,
    viewer_application_name: p.attributes.player_name ?? null,
    video_title: p.attributes.video_title ?? null,
    video_cdn_trace: p.cdnTrace ?? null,
    video_cdn_trace_complete: p.cdnTraceComplete === true,
    country_code: null,
    view_start: iso(p.startedAt),
    view_end: iso(p.endedAt ?? p.lastOccurredAt),
    viewer_experience_score: null,
    watch_time: p.watchTimeMs,
    playback_failure: p.playbackFailure,
    player_error_message: error?.message ?? null,
    video_startup_failure: p.startupFailure,
    has_fatal_error: p.hasFatalError,
    player_error_code: error?.code ?? null,
    error_type_id: null,
  };
}
const unsupported = [
  "viewer_experience_score",
  "playback_success_score",
  "startup_time_score",
  "rebuffer_score",
  "video_quality_score",
  "alert_email_slack_pagerduty_channels",
  "mux_private_anomaly_algorithm",
  "mux_private_engagement_algorithm",
  "ads",
  "request_analytics",
  "mux_private_insight_algorithm",
  "mobile_sdks",
  "negative_impact",
];

/** Count and page share one statement snapshot, including empty pages beyond the end. */
async function readPage(
  source: string,
  order: string,
  values: unknown[],
  limit: number,
  offset: number,
) {
  const params = [...values, limit, offset];
  const row = (
    await pool.query(
      `WITH matched AS MATERIALIZED (${source}), page AS (
    SELECT * FROM matched ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}
  ) SELECT (SELECT COUNT(*)::int FROM matched) AS n,
    COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY ${order}) FROM page),'[]'::jsonb) AS rows`,
      params,
    )
  ).rows[0];
  return {
    count: row.n as number,
    rows: row.rows as Array<Record<string, unknown>>,
  };
}

export async function dataQueryRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    app.get(prefix + "/capabilities", async () => ({
      data: {
        subviews: {
          algorithm: "orilla.subview-counters.v1",
          metrics: ["playing_time"],
          types: ["rendition", "playback_mode"],
          default_timeframe_hours: 24,
          max_timeframe_days: 30,
          max_views: 100000,
          max_segments: 1000000,
          max_groups: 10000,
          max_hour_buckets: 721,
          sql_timeout_ms: 5000,
          query_budget_ms: 15000,
          watermark_delay_seconds: 60,
          interval: "temporal overlap; proportional clipped counter deltas",
          filters:
            "OR within one included dimension; AND across dimensions and exclusions",
          private_mux_parity: false,
        },
        engagement: {
          algorithm: "orilla.playback-ranges.v1",
          default_timeframe_days: 7,
          retention_days: 30,
          max_views: 100000,
          max_ranges: 1000000,
          sql_timeout_ms: 5000,
          query_budget_ms: 15000,
          bucket_count: { min: 10, max: 1000 },
          hotspots_min_views: 5,
          max_hotspot_limit: 1000,
          max_ranges_per_snapshot: DATA_LIMITS.playbackRanges,
          max_range_snapshot_bytes: DATA_LIMITS.playbackRangeBytes,
          max_stored_range_bytes_per_view: DATA_LIMITS.viewPlaybackRangeBytes,
          intensity: "mean content passes including replays; may exceed one",
          retention:
            "per-view union coverage; zero to one; unknown views excluded",
        },
        annotations: {
          max_active: 10000,
          max_note_characters: 4000,
          max_sub_property_characters: 255,
          date_unit: "unix_seconds",
          response_date: "utc_iso_string",
          past_calendar_months: 13,
          future_days: 14,
          default_limit: 25,
          max_limit: 100,
          default_order: "date_desc_id_desc",
          version_preconditions: true,
          creation_request_keys:
            "owned environment-scoped UUID; server-generated resource identity",
        },
        alerts: {
          metrics: ALERT_THRESHOLD_METRICS,
          max_rules: 50,
          max_unique_views: ALERT_UNIQUE_VIEW_LIMIT,
          cadence_seconds: 5,
          watermark_seconds: 20,
          audience_average_seconds: 60,
          interval_seconds: { min: 60, max: 3600, multiple: 5 },
          cooldown_seconds: { min: 0, max: 3600, multiple: 5 },
          anomaly_algorithm: "orilla.failure-buckets.v1",
          anomaly_default_enabled: false,
          channels: ["owned_signed_webhook"],
          population:
            "unique eligible monitored views during violating samples; anomalous completed buckets",
        },
        metric_analysis: METRIC_ANALYSIS_POLICY,
        retention_days: 30,
        monitoring_retention_hours: 24,
        metrics: DATA_METRICS.map(
          ({ expression: _expression, ...metric }) => metric,
        ),
        monitoring_metrics: MONITORING_METRICS.map(([id, name, unit]) => ({
          id,
          name,
          unit,
        })),
        dimensions: [...DATA_DIMENSIONS.keys()],
        trace_dimensions: {
          dimensions: [CDN_TRACE_DIMENSION],
          max_views: 100000,
          max_trace_entries: 1000000,
          sql_timeout_ms: 5000,
          algorithm: "orilla.cdn-trace.v1",
        },
        exports: {
          schema_id: DATA_VIEW_CSV_SCHEMA.id,
          compression: "gzip",
          generation_days: 7,
          retention_days_after_generation: 7,
          download_grant_seconds: DATA_VIEW_EXPORT_GRANT_SECONDS,
          max_rows: config.dataExportMaxRows,
          max_uncompressed_bytes: config.dataExportMaxUncompressedBytes,
          max_compressed_bytes: config.dataExportMaxCompressedBytes,
          streaming: false,
        },
        unsupported,
        policies: {
          interval: "inclusive start, exclusive end",
          repeated_filters:
            "scalar AND; positive trace filters OR; negative trace filters AND",
          unknown: "null",
          viewer_identity:
            "environment-bound opaque hash; anonymous viewers are estimates",
          rebuffer_percentage: "mean of per-view rebuffer/watch ratios for avg",
          error_percentage: "ratio 0..1",
          negative_impact: "unavailable; sorting rejected",
          aggregate_startup_time:
            "same as video_startup_time for supported content-only VOD",
          monitoring:
            "5s aligned points;30s stale/recent failure window;buffer over300s excluded;failure rates exclude unknown states from both numerator and eligible population;no eligible views returns null",
          monitoring_intervals:
            "counter deltas distributed linearly between adjacent samples at most30s apart;unknown intervals excluded,bitratecoverage exposed",
          monitoring_window:
            "up to30minutes from requested timestamp within24h;max5000candidateviews and5squerytimeout",
        },
      },
    }));
    app.get(prefix + "/video-views", async (req) => {
      const params = new URL(req.url, "http://local").searchParams,
        aggregation = params.get("aggregation") ?? "view_end";
      if (aggregation !== "view_start" && aggregation !== "view_end")
        throw apiError(400, "invalid_parameters", "Invalid view aggregation.");
      // Explicit aggregation allows a bounded insight drilldown delay at the
      // thirty-day retention edge without moving either timeframe bound.
      const q = dataQuery(
        req.url,
        req.tenantId,
        [
          "limit",
          "page",
          "viewer_id",
          "error_id",
          "order_direction",
          "dimension",
          "value",
          "missing",
          "aggregation",
        ],
        aggregation,
        Date.now(),
        true,
        params.has("aggregation") ? 60 : 0,
      );
      const cohort = dataCohort(q.params, q.values);
      if (cohort) q.where += " AND " + cohort;
      const result = await readPage(
        `SELECT v.id,v.projection,${historyTime(aggregation)} AS sort_time FROM data_views v WHERE ${q.where}`,
        `sort_time ${q.direction},id ${q.direction}`,
        q.values,
        q.limit,
        q.offset,
      );
      return {
        data: result.rows.map((row) =>
          viewSummary({
            id: row.id as string,
            projection: row.projection as ViewProjection,
          }),
        ),
        total_row_count: result.count,
        timeframe: q.timeframe,
        meta: { aggregation },
      };
    });
    app.get<{ Params: { id: string } }>(
      prefix + "/video-views/:id",
      async (req) => {
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            req.params.id,
          )
        )
          throw apiError(404, "not_found", "View not found.");
        const row = (
          await pool.query(
            `SELECT v.id,v.projection,COALESCE((SELECT jsonb_agg(jsonb_build_object('payload',e.payload,'occurred_at_ms',extract(epoch from e.occurred_at)*1000) ORDER BY e.sequence)
        FROM data_events e WHERE e.view_id=v.id AND e.tenant_id=v.tenant_id),'[]'::jsonb) AS events FROM data_views v WHERE v.id=$1 AND v.tenant_id=$2`,
            [req.params.id, req.tenantId],
          )
        ).rows[0];
        if (!row) throw apiError(404, "not_found", "View not found.");
        const events = row.events as Array<{
          payload: MuxEvent;
          occurred_at_ms: number;
        }>;
        const p = row.projection as ViewProjection;
        let playhead: number | null = null;
        const timeline = events.map((event) => {
          const payload = event.payload as MuxEvent;
          if (Object.hasOwn(payload, "player_playhead_time"))
            playhead = payload.player_playhead_time ?? null;
          return {
            viewer_time: payload.viewer_time,
            playback_time: playhead,
            name: payload.event,
            event_time: Number(event.occurred_at_ms),
            details: payload,
          };
        });
        return {
          data: {
            ...viewSummary(row),
            view_playing_time:
              p.playingTimeMs === null ? null : String(p.playingTimeMs),
            video_startup_time:
              p.startupTimeMs === null ? null : String(p.startupTimeMs),
            rebuffer_duration:
              p.rebufferTimeMs === null ? null : String(p.rebufferTimeMs),
            rebuffer_percentage:
              p.rebufferRatio === null ? null : String(p.rebufferRatio),
            events: timeline,
            projection: p,
          },
          total_row_count: 1,
          timeframe: [
            Math.floor(p.firstOccurredAt / 1000),
            Math.ceil(p.lastOccurredAt / 1000),
          ],
        };
      },
    );
    for (const resource of ["/dimensions", "/filters"])
      app.get(
        prefix + resource,
        {
          schema: { tags: ["Dimensions"], deprecated: resource === "/filters" },
        },
        async (req) => {
          const q = dataQuery(req.url, req.tenantId, []);
          return {
            data: {
              basic: [...DATA_DIMENSIONS.keys()],
              advanced: [CDN_TRACE_DIMENSION],
            },
            total_row_count: DATA_DIMENSIONS.size + 1,
            timeframe: q.timeframe,
          };
        },
      );
    for (const resource of ["/dimensions/:id", "/filters/:id"])
      app.get<{ Params: { id: string } }>(
        prefix + resource,
        {
          schema: {
            tags: ["Dimensions"],
            deprecated: resource.startsWith("/filters"),
          },
        },
        async (req) => {
          if (req.params.id === CDN_TRACE_DIMENSION)
            return readCdnTraces(req.url, req.tenantId, false);
          const dimension = dataDimension(req.params.id),
            q = dataQuery(req.url, req.tenantId, ["limit", "page"]);
          // Owned additive label: identify a recorded video without changing its stable filter value.
          const label =
            req.params.id === "video_id"
              ? ", (array_agg(NULLIF(v.projection#>>'{attributes,video_title}','') ORDER BY v.last_event_at DESC,v.id DESC) FILTER (WHERE NULLIF(v.projection#>>'{attributes,video_title}','') IS NOT NULL))[1] AS display_value"
              : "";
          const result = await readPage(
            `SELECT ${dimension} AS value,COUNT(*)::int AS total_count${label} FROM data_views v WHERE ${q.where} GROUP BY 1`,
            "total_count DESC,value ASC NULLS LAST",
            q.values,
            q.limit,
            q.offset,
          );
          return {
            data: result.rows,
            total_row_count: result.count,
            timeframe: q.timeframe,
          };
        },
      );
    for (const kind of ["overall", "timeseries", "breakdown"] as const) {
      app.get<{ Params: { metric: string } }>(
        prefix + "/metrics/:metric/" + kind,
        async (req) => {
          const metric = dataMetric(req.params.metric);
          const extra =
            kind === "overall"
              ? []
              : kind === "timeseries"
                ? ["group_by", "order_direction"]
                : ["group_by", "order_direction", "order_by", "limit", "page"];
          const q = dataQuery(
            req.url,
            req.tenantId,
            ["measurement", ...extra],
            metric.aggregation,
          );
          const measurement = measurementFor(
            metric,
            q.params.get("measurement"),
          );
          const aggregate = aggregateExpression(metric, measurement);
          const meta = {
            unit: metric.unit,
            aggregation: metric.aggregation,
            measurement,
          };
          const select = `${aggregate} AS value,${totals},COUNT(${metric.expression})::int AS valid_metric_views`;
          if (kind === "overall") {
            const row = (
              await pool.query(
                `SELECT ${select} FROM data_views v WHERE ${q.where}`,
                q.values,
              )
            ).rows[0];
            return {
              data: numeric(row, [
                "value",
                "total_watch_time",
                "total_playing_time",
              ]),
              total_row_count: null,
              timeframe: q.timeframe,
              meta,
            };
          }
          if (kind === "timeseries") {
            const granularity =
              q.params.get("group_by") ??
              (q.timeframe[1] - q.timeframe[0] < 5400
                ? "minute"
                : q.timeframe[1] - q.timeframe[0] < 21600
                  ? "ten_minutes"
                  : q.timeframe[1] - q.timeframe[0] <= 15 * 86400
                    ? "hour"
                    : "day");
            const steps = new Map([
              ["minute", 60],
              ["ten_minutes", 600],
              ["hour", 3600],
              ["day", 86400],
            ]);
            const step = steps.get(granularity);
            if (
              !step ||
              Math.ceil((q.timeframe[1] - q.timeframe[0]) / step) > 5000
            )
              throw apiError(
                400,
                "unsupported_granularity",
                "Unsupported analytics granularity or too many buckets.",
              );
            const values = [...q.values, step * 1000];
            const rows = (
              await pool.query(
                `SELECT FLOOR(${historyTime(metric.aggregation)}/$${values.length}::numeric)::bigint AS bucket,${aggregate} AS value,COUNT(${metric.expression})::int AS valid FROM data_views v WHERE ${q.where} GROUP BY 1`,
                values,
              )
            ).rows;
            const byBucket = new Map(
              rows.map((row) => [Number(row.bucket), row]),
            );
            const data: Array<[string, number | null, number]> = [];
            for (
              let bucket = Math.floor(q.timeframe[0] / step);
              bucket < Math.ceil(q.timeframe[1] / step);
              bucket++
            ) {
              const row = byBucket.get(bucket);
              data.push([
                new Date(bucket * step * 1000).toISOString(),
                row
                  ? nullableNumber(row.value)
                  : ["views", "unique_viewers"].includes(metric.id)
                    ? 0
                    : null,
                row?.valid ?? 0,
              ]);
            }
            if (q.direction === "DESC") data.reverse();
            // Historical timeseries defaults chronological, unlike paginated view listing.
            if (!q.params.has("order_direction"))
              data.sort((a, b) => a[0].localeCompare(b[0]));
            return {
              data,
              total_row_count: data.length,
              timeframe: q.timeframe,
              meta: { ...meta, granularity },
            };
          }
          const dimension = dataDimension(q.params.get("group_by") ?? "");
          const order = q.params.get("order_by") ?? "value";
          const sorts = new Map([
            ["field", "field"],
            ["views", "total_views"],
            ["value", "value"],
          ]);
          if (!sorts.has(order))
            throw apiError(
              400,
              "unsupported_order",
              "Unsupported breakdown order; private negative impact is unavailable.",
            );
          const result = await readPage(
            `SELECT ${dimension} AS field,${select} FROM data_views v WHERE ${q.where} GROUP BY 1`,
            `${sorts.get(order)} ${q.direction} NULLS LAST,field ASC NULLS LAST`,
            q.values,
            q.limit,
            q.offset,
          );
          return {
            data: result.rows.map((row) => {
              const { total_views, ...rest } = numeric(row, [
                "value",
                "total_watch_time",
                "total_playing_time",
              ]);
              return { ...rest, views: total_views, negative_impact: null };
            }),
            total_row_count: result.count,
            timeframe: q.timeframe,
            meta,
          };
        },
      );
    }
    app.get(prefix + "/errors", async (req) => {
      const q = dataQuery(req.url, req.tenantId, []);
      const rows = (
        await pool.query(
          `WITH matched AS MATERIALIZED (SELECT v.id,v.projection FROM data_views v WHERE ${q.where})
        SELECT ${errorIdExpression()} AS id,e->>'code' AS player_error_code,e->>'message' AS message,e->>'severity' AS severity,e->>'businessException' AS business_exception,
        COUNT(DISTINCT v.id)::int AS count,MAX((e->>'occurredAt')::bigint) AS last_seen,(SELECT COUNT(*)::int FROM matched) AS population
        FROM matched v CROSS JOIN LATERAL jsonb_array_elements(v.projection->'errors') e
        GROUP BY 1,2,3,4,5 ORDER BY count DESC,id LIMIT 1001`,
          q.values,
        )
      ).rows;
      if (rows.length > 1000)
        throw apiError(
          429,
          "query_result_limit",
          "Narrow the timeframe or filters to inspect errors.",
        );
      return {
        data: rows.map(({ population: total, ...row }) => {
          const number =
            row.player_error_code && /^-?\d+$/.test(row.player_error_code)
              ? Number(row.player_error_code)
              : null;
          return {
            ...row,
            id: Number(row.id),
            code: Number.isSafeInteger(number) ? number : null,
            percentage: total > 0 ? row.count / total : null,
            last_seen: iso(Number(row.last_seen)),
            notes: null,
            description: null,
          };
        }),
        total_row_count: rows.length,
        timeframe: q.timeframe,
      };
    });
  }
}
