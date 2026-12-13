import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { apiError } from "../../shared/auth.js";
import { DATA_DIMENSIONS, dataDimension, dataQuery } from "./query-contract.js";

export const MONITORING_METRICS = [
  ["current-concurrent-viewers", "Current concurrent viewers", "viewers"],
  ["current-rebuffering-percentage", "Current rebuffering percentage", "ratio"],
  ["current-average-bitrate", "Current average bitrate", "bps"],
  [
    "video-startup-failure-percentage",
    "Video startup failure percentage",
    "ratio",
  ],
  ["playback-failure-percentage", "Playback failure percentage", "ratio"],
  ["exits-before-video-start", "Exits before video start", "ratio"],
] as const;
const metrics = new Map<string, string>([
  ["current-concurrent-viewers", "ccv"],
  ["current-rebuffering-percentage", "buffer_ms/NULLIF(watch_ms,0)"],
  ["current-average-bitrate", "bitrate_product/NULLIF(known_playing_ms,0)"],
  [
    "video-startup-failure-percentage",
    "startup_failures/NULLIF(known_startup_attempts,0)",
  ],
  [
    "playback-failure-percentage",
    "playback_failures/NULLIF(known_playback_views,0)",
  ],
  ["exits-before-video-start", "exits/NULLIF(startup_attempts,0)"],
]);

export async function readMonitoring(
  url: string,
  tenant: string,
  metricId: string,
  breakdown: boolean,
  now = Date.now(),
  client?: PoolClient,
  includePopulation = false,
  window?: { start: number; end: number },
) {
  const metric = metrics.get(metricId);
  if (includePopulation && breakdown)
    throw new Error("Internal populations require series mode.");
  if (!metric)
    throw apiError(400, "unsupported_metric", "Unknown monitoring metric.");
  const params = new URL(url, "http://local").searchParams;
  const allowed = breakdown
    ? ["timestamp", "dimension", "filters[]", "order_by", "order_direction"]
    : ["timestamp", "filters[]"];
  for (const key of params.keys())
    if (!allowed.includes(key))
      throw apiError(
        400,
        "unsupported_option",
        "Unsupported monitoring option.",
      );
  const q = dataQuery(url, tenant, allowed, "view_end", now, false);
  const timestamp = params.get("timestamp");
  if (
    timestamp !== null &&
    (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)))
  )
    throw apiError(400, "invalid_timestamp", "Invalid monitoring timestamp.");
  const requested =
    timestamp === null
      ? now - (breakdown ? 0 : 1_800_000)
      : Number(timestamp) * 1000;
  if (requested < now - 86_400_000 || requested > now)
    throw apiError(
      400,
      "invalid_timestamp",
      "Monitoring timestamps must be within the last 24 hours.",
    );
  const start = window?.start ?? Math.floor(requested / 5000) * 5000;
  const end =
    window?.end ??
    (breakdown
      ? start
      : Math.floor(Math.min(now, start + 1_800_000) / 5000) * 5000);
  const dimension = breakdown
    ? dataDimension(params.get("dimension") ?? "")
    : "NULL::text";
  const order = params.get("order_by") ?? "metric_value";
  if (!["metric_value", "concurrent_viewers", "value"].includes(order))
    throw apiError(
      400,
      "unsupported_order",
      "Monitoring negative impact is unavailable.",
    );
  const values = [...q.values, start, end];
  const from = "$" + (values.length - 1) + "::bigint",
    to = "$" + values.length + "::bigint";
  const statusPopulation: Record<string, string> = {
    "current-concurrent-viewers": "s.active",
    "video-startup-failure-percentage":
      "s.startup_attempt AND s.monitor->>'startupFailure' IS NOT NULL",
    "playback-failure-percentage":
      "s.active AND s.monitor->>'playbackFailure' IS NOT NULL",
    "exits-before-video-start": "s.startup_attempt",
  };
  const population = statusPopulation[metricId]
    ? `SELECT DISTINCT s.id FROM status s WHERE s.t=combined.t AND (${statusPopulation[metricId]})`
    : `SELECT DISTINCT s.id FROM overlap_samples s WHERE s.t=combined.t AND (${
        metricId === "current-average-bitrate"
          ? "s.dk>0 AND s.dq>=0"
          : "s.dw>0 AND s.db>=0 AND s.db<=s.dw"
      })`;
  const sql = `WITH candidates AS MATERIALIZED (
    SELECT v.id,v.projection,${dimension} AS field FROM data_views v WHERE ${q.where}
      AND v.first_event_at<=to_timestamp(${to}/1000.0) AND v.last_event_at>=to_timestamp((${from}-30000)/1000.0)
      ORDER BY v.id LIMIT 5001
  ), bounded AS MATERIALIZED (SELECT * FROM candidates WHERE (SELECT count(*) FROM candidates)<=5000),
  points AS (SELECT generate_series(${from},${to},5000) AS t),
  samples AS (
    SELECT p.t,b.id,b.field,s.monitor,s.occurred_at FROM points p CROSS JOIN bounded b
    JOIN LATERAL (SELECT e.monitor,e.occurred_at FROM data_events e WHERE e.view_id=b.id
      AND e.occurred_at<=to_timestamp(p.t/1000.0) AND e.monitor IS NOT NULL ORDER BY e.sequence DESC LIMIT 1) s ON true
    WHERE s.occurred_at>to_timestamp((p.t-30000)/1000.0) AND s.monitor->>'attempted'='true'
  ), flags AS (
    SELECT *,monitor->>'state' AS state,
      (monitor#>>'{lastFailure,occurredAt}')::double precision>t-30000 AND (monitor#>>'{lastFailure,occurredAt}')::double precision<=t AS recent_failure,
      monitor->>'firstFrame'='true' AND (monitor->>'firstFrameAt')::double precision>t-30000 AND (monitor->>'firstFrameAt')::double precision<=t AS recent_frame,
      monitor->>'state'='ended' AND monitor->>'firstFrame'='false' AND (monitor->>'endedAt')::double precision>t-30000
        AND (monitor->>'endedAt')::double precision-(monitor->>'startedAt')::double precision>=1000 AND monitor->'lastFailure'='null'::jsonb AS abandoned
    FROM samples
  ), status AS (
    SELECT *,((state IN ('playing','startup','buffering') OR (state IN ('failed','ended') AND recent_failure))
      AND NOT(state='buffering' AND (monitor->>'bufferStartedAt')::double precision<t-300000)) AS active,
      (state='startup' OR recent_frame OR (recent_failure AND monitor#>>'{lastFailure,phase}'='startup') OR abandoned) AS startup_attempt
    FROM flags
  ), snapshots AS (
    SELECT t,field,COUNT(*) FILTER(WHERE active)::double precision AS ccv,
      COUNT(*) FILTER(WHERE state='startup')::double precision AS starting,
      COUNT(*) FILTER(WHERE startup_attempt)::double precision AS startup_attempts,
      COUNT(*) FILTER(WHERE startup_attempt AND monitor->>'startupFailure' IS NOT NULL)::double precision AS known_startup_attempts,
      COUNT(*) FILTER(WHERE active AND monitor->>'playbackFailure' IS NOT NULL)::double precision AS known_playback_views,
      COUNT(*) FILTER(WHERE recent_failure AND monitor#>>'{lastFailure,phase}'='startup' AND monitor->>'startupFailure'='true')::double precision AS startup_failures,
      COUNT(*) FILTER(WHERE active AND recent_failure AND monitor#>>'{lastFailure,phase}'='playback' AND monitor->>'playbackFailure'='true')::double precision AS playback_failures,
      COUNT(*) FILTER(WHERE abandoned)::double precision AS exits
    FROM status GROUP BY t,field
  ), raw_intervals AS (
    SELECT b.id,b.field,e.sequence,e.monitor,extract(epoch from e.occurred_at)*1000 AS finish,
      lag(e.sequence) OVER w AS previous_sequence,lag(e.monitor) OVER w AS previous,
      extract(epoch from lag(e.occurred_at) OVER w)*1000 AS begin
    FROM data_events e JOIN bounded b ON b.id=e.view_id WHERE e.monitor IS NOT NULL
      AND e.occurred_at>=to_timestamp((${from}-30000)/1000.0) AND e.occurred_at<=to_timestamp((${to}+30000)/1000.0)
    WINDOW w AS (PARTITION BY e.view_id ORDER BY e.sequence)
  ), intervals AS (
    SELECT *, (monitor->>'watchTimeMs')::double precision-(previous->>'watchTimeMs')::double precision AS dw,
      (monitor->>'rebufferTimeMs')::double precision-(previous->>'rebufferTimeMs')::double precision AS db,
      (monitor->>'playingTimeMs')::double precision-(previous->>'playingTimeMs')::double precision AS dp,
      (monitor->>'knownPlayingTimeMs')::double precision-(previous->>'knownPlayingTimeMs')::double precision AS dk,
      (monitor->>'bitrateTimeProduct')::double precision-(previous->>'bitrateTimeProduct')::double precision AS dq
    FROM raw_intervals WHERE sequence=previous_sequence+1 AND finish>begin AND finish-begin<=30000
  ), overlap_samples AS (
    SELECT p.t,i.*,((LEAST(i.finish,p.t)-GREATEST(i.begin,p.t-5000))/(i.finish-i.begin))::double precision AS fraction
    FROM points p JOIN intervals i ON i.begin<p.t AND i.finish>p.t-5000
  ), counter_stats AS (
    SELECT t,field,SUM(dw*fraction) FILTER(WHERE dw>=0 AND db>=0 AND db<=dw) AS watch_ms,
      SUM(db*fraction) FILTER(WHERE dw>=0 AND db>=0 AND db<=dw) AS buffer_ms,
      SUM(dp*fraction) FILTER(WHERE dp>=0) AS playing_ms,
      SUM(dk*fraction) FILTER(WHERE dk>=0 AND dq>=0) AS known_playing_ms,
      SUM(dq*fraction) FILTER(WHERE dk>=0 AND dq>=0) AS bitrate_product
    FROM overlap_samples GROUP BY t,field
  ), groups AS (
    SELECT t,field FROM snapshots UNION SELECT t,field FROM counter_stats
    ${breakdown ? "" : "UNION SELECT t,NULL::text FROM points"}
  ), combined AS (
    SELECT g.t,g.field,COALESCE(s.ccv,0) AS ccv,COALESCE(s.starting,0) AS starting,
      COALESCE(s.startup_attempts,0) AS startup_attempts,COALESCE(s.startup_failures,0) AS startup_failures,
      COALESCE(s.playback_failures,0) AS playback_failures,COALESCE(s.exits,0) AS exits,
      COALESCE(s.known_startup_attempts,0) AS known_startup_attempts,COALESCE(s.known_playback_views,0) AS known_playback_views,
      c.watch_ms,c.buffer_ms,c.playing_ms,c.known_playing_ms,c.bitrate_product
    FROM groups g LEFT JOIN snapshots s ON s.t=g.t AND s.field IS NOT DISTINCT FROM g.field
      LEFT JOIN counter_stats c ON c.t=g.t AND c.field IS NOT DISTINCT FROM g.field
  ), result AS (
    SELECT t,field,${metric} AS metric_value,ccv AS concurrent_viewers,starting AS starting_up_viewers,
      known_playing_ms AS known_playing_time_ms,known_playing_ms/NULLIF(playing_ms,0) AS bitrate_coverage,
      known_startup_attempts,known_playback_views
      ${includePopulation ? `,(SELECT COALESCE(jsonb_agg(p.id ORDER BY p.id),'[]'::jsonb) FROM (${population}) p) AS population_ids` : ""}
    FROM combined ${breakdown ? "WHERE ccv>0 OR startup_attempts>0 OR watch_ms>0 OR known_playing_ms>0" : ""}
  ) SELECT (SELECT count(*)>5000 FROM candidates) AS over_limit,
    COALESCE((SELECT jsonb_agg(to_jsonb(result) ORDER BY t,field) FROM result),'[]'::jsonb) AS data`;
  let result;
  try {
    const read = async (db: PoolClient) => {
      await db.query("SET LOCAL statement_timeout='5000ms'");
      return (await db.query(sql, values)).rows[0];
    };
    result = await (client ? read(client) : transaction(read));
  } catch (error) {
    if ((error as { code?: string }).code === "57014")
      throw apiError(
        429,
        "query_cost_limit",
        "Narrow the monitoring timestamp or filters.",
      );
    throw error;
  }
  if (result.over_limit)
    throw apiError(
      429,
      "query_population_limit",
      "Use filters to monitor fewer than 5000 candidate views.",
    );
  const rows = result.data as Array<{
    t: number;
    field: string | null;
    metric_value: number | null;
    concurrent_viewers: number;
    starting_up_viewers: number;
    known_playing_time_ms: number | null;
    bitrate_coverage: number | null;
    known_startup_attempts: number;
    known_playback_views: number;
    population_ids?: string[];
  }>;
  const data = breakdown
    ? rows.map((row) => ({
        ...(window ? { date: new Date(row.t).toISOString() } : {}),
        value: row.field,
        negative_impact: null,
        metric_value: row.metric_value,
        concurrent_viewers: row.concurrent_viewers,
        starting_up_viewers: row.starting_up_viewers,
        known_playing_time_ms: row.known_playing_time_ms,
        bitrate_coverage: row.bitrate_coverage,
        known_startup_attempts: row.known_startup_attempts,
        known_playback_views: row.known_playback_views,
      }))
    : rows.map((row) => ({
        value: row.metric_value,
        date: new Date(row.t).toISOString(),
        concurrent_viewers: row.concurrent_viewers,
        known_playing_time_ms: row.known_playing_time_ms,
        bitrate_coverage: row.bitrate_coverage,
        known_startup_attempts: row.known_startup_attempts,
        known_playback_views: row.known_playback_views,
        ...(includePopulation
          ? { population_ids: row.population_ids ?? [] }
          : {}),
      }));
  if (breakdown)
    data.sort((a, b) => {
      const x = a[order as keyof typeof a],
        y = b[order as keyof typeof b];
      if (x == null) return y == null ? 0 : 1;
      if (y == null) return -1;
      const comparison =
        typeof x === "number" && typeof y === "number"
          ? x - y
          : String(x).localeCompare(String(y));
      return q.direction === "ASC" ? comparison : -comparison;
    });
  return {
    data,
    total_row_count: data.length,
    timeframe: [start / 1000, end / 1000],
    meta: {
      bucket_seconds: 5,
      stale_presence_seconds: 30,
      failure_hold_seconds: 30,
      failure_population:
        "known eligible views only; unknown failure states excluded from numerator and denominator; no eligible views returns null",
      interval_estimation:
        "linear between adjacent counter samples; gaps over 30s excluded",
      dimension_metadata: "latest corrected view metadata",
      max_candidate_views: 5000,
    },
  };
}

export async function monitoringDimensions() {
  return {
    data: [...DATA_DIMENSIONS.keys()].map((name) => ({
      name,
      display_name: name,
    })),
    total_row_count: DATA_DIMENSIONS.size,
    timeframe: [],
  };
}

export async function dataMonitoringRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    app.get(prefix + "/monitoring/metrics", async () => ({
      data: MONITORING_METRICS.map(([name, display_name]) => ({
        name,
        display_name,
      })),
      total_row_count: MONITORING_METRICS.length,
      timeframe: [],
    }));
    app.get(prefix + "/monitoring/dimensions", monitoringDimensions);
    for (const kind of ["timeseries", "breakdown"] as const)
      app.get<{ Params: { metric: string } }>(
        prefix + "/monitoring/metrics/:metric/" + kind,
        (req) =>
          readMonitoring(
            req.url,
            req.tenantId,
            req.params.metric,
            kind === "breakdown",
          ),
      );
  }
}
