import type { RequestOptions } from "./types.js";
import { createAlertResources } from "./data-alerts.js";
import { createAnnotationResources } from "./data-annotations.js";
import { createEngagementResources } from "./data-engagement.js";
import { createSubviewResources } from "./data-subviews.js";

export type DataMetric =
  | "views"
  | "unique_viewers"
  | "playing_time"
  | "video_startup_time"
  | "aggregate_startup_time"
  | "rebuffer_count"
  | "rebuffer_duration"
  | "rebuffer_percentage"
  | "rebuffer_frequency"
  | "seek_latency"
  | "weighted_average_bitrate"
  | "playback_failure_percentage"
  | "video_startup_failure_percentage";
export type DataMeasurement = "avg" | "median" | "95th" | "count" | "sum";
export type MonitoringMetric =
  | "current-concurrent-viewers"
  | "current-rebuffering-percentage"
  | "current-average-bitrate"
  | "video-startup-failure-percentage"
  | "playback-failure-percentage"
  | "exits-before-video-start";
export interface DataEnvelope<T> {
  data: T;
  total_row_count: number | null;
  timeframe: number[];
  meta?: {
    unit?: string;
    aggregation?: string;
    measurement?: string;
    granularity?: string;
    [key: string]: unknown;
  };
}
export interface DataWindow {
  /** Epoch seconds [start,end), or e.g. ['24:hours']. Detail retention is 30 days. */
  timeframe?: readonly [number, number] | readonly [string];
  /** Scalar filters are ANDed; trace positives OR together and exclusions AND. */
  filters?: readonly string[];
  metric_filters?: readonly string[];
}
export interface DataViewExportFile {
  /** Short-lived signed URL. Use plain fetch; never forward API authorization. */
  path: string;
  type: "csv";
  version: 1;
  schema_id: "orilla.data.views.v1";
  revision_id: string;
  generation: string;
  row_count: number;
  uncompressed_bytes: number;
  compressed_bytes: number;
  sha256: string;
  snapshot_at: string;
  generated_at: string;
  expires_at: string;
  download_expires_at: string;
}
export interface DataViewExportDate {
  /** Calendar date YYYY-MM-DD; views are partitioned by end time in UTC. */
  export_date: string;
  files: DataViewExportFile[];
}
export interface DataViewExportDay {
  export_date: string;
  status: "pending" | "preparing" | "ready" | "errored";
  has_file: boolean;
  requested_generation: string;
  completed_generation: string;
  error_code: string | null;
  next_attempt_at: string;
}
export interface DataViewExportsEnvelope
  extends DataEnvelope<DataViewExportDate[]> {
  meta: {
    scope: "environment";
    timezone: "UTC";
    schema: {
      id: "orilla.data.views.v1";
      version: 1;
      columns: ReadonlyArray<{ name: string; unit: string }>;
    };
    days: DataViewExportDay[];
  };
}
export interface DataViewsQuery extends DataWindow {
  aggregation?: "view_start" | "view_end";
  dimension?: string;
  value?: string;
  missing?: true;
  page?: number;
  limit?: number;
  order_direction?: "asc" | "desc";
  /** The opaque environment-specific identity returned by this API. */
  viewer_id?: string;
  error_id?: number;
}
export interface DataMetricQuery extends DataWindow {
  measurement?: DataMeasurement;
}
export interface DataDimensionQuery extends DataWindow {
  limit?: number;
  page?: number;
}
export interface DataDimensionValue {
  value: string | null;
  total_count: number;
  display_value?: string | null;
}
export interface DataTraceElementsQuery extends DataDimensionQuery {
  order_by?: "views" | "value" | "field";
  order_direction?: "asc" | "desc";
}
export interface DataTraceElementsResponse
  extends DataEnvelope<DataDimensionValue[]> {
  page: number;
  limit: number;
  orilla: {
    algorithm: "orilla.cdn-trace.v1";
    dimension: "video_cdn_trace";
    mode: "elements" | "traces";
    coverage: {
      selected_views: number;
      observed_views: number;
      unknown_views: number;
      incomplete_trace_views: number;
    };
    max_selector_characters: number;
    partial_count_policy: "known_membership_lower_bound";
    max_views: number;
    max_trace_entries: number;
    sql_timeout_ms: number;
  };
}
export interface DataTimeseriesQuery extends DataMetricQuery {
  group_by?: "minute" | "ten_minutes" | "hour" | "day";
  order_direction?: "asc" | "desc";
}
export interface DataBreakdownQuery extends DataMetricQuery {
  group_by: string;
  order_by?: "field" | "value" | "views";
  order_direction?: "asc" | "desc";
  page?: number;
  limit?: number;
}
export type RealtimeMetric = Exclude<
  MonitoringMetric,
  "video-startup-failure-percentage"
>;
export interface RealtimeBreakdownQuery extends MonitoringQuery {
  dimension: string;
  order_by?: "value" | "views" | "field";
  order_direction?: "asc" | "desc";
}
export interface MonitoringQuery {
  timestamp?: number;
  filters?: readonly string[];
}
export interface MonitoringBreakdownQuery extends MonitoringQuery {
  dimension: string;
  order_by?: "value" | "metric_value" | "concurrent_viewers";
  order_direction?: "asc" | "desc";
}
export interface MonitoringSeriesQuery {
  dimension: string;
  timeframe?: readonly number[] | readonly string[];
  filters?: readonly string[];
  limit?: number;
  order_by?: "value" | "views" | "field";
  order_direction?: "asc" | "desc";
}
export interface MonitoringGroupedPoint {
  date: string;
  values: MonitoringBreakdown[];
}
export interface MonitoringSeriesResponse
  extends DataEnvelope<MonitoringGroupedPoint[]> {
  orilla: {
    algorithm: "orilla.monitoring-groups.v1";
    selection: "topN_per_bucket";
    limit: number;
    default_lag_seconds: number;
    private_mux_parity: false;
  };
}
export interface MonitoringHistogramPoint {
  timestamp: string;
  average: number | null;
  median: number | null;
  p95: number | null;
  sum: number;
  bucket_values: Array<{ count: number; percentage: number }>;
  max_percentage: number;
}
export interface MonitoringHistogramResponse
  extends DataEnvelope<MonitoringHistogramPoint[]> {
  meta: {
    bucket_unit: "milliseconds";
    buckets: Array<{ start: number; end: number | null }>;
  };
  orilla: {
    algorithm: "orilla.monitoring-startup.v1";
    coverage: {
      eligible_views: number;
      unknown_startup_time_views: number;
      unplaced_first_frame_views: number;
    };
    population: string;
    interval: "[start,end)";
    percentiles: "linear_interpolation";
    max_candidate_views: number;
    sql_timeout_ms: number;
    private_mux_parity: false;
  };
}
export type VolumeInsightMetric = "views" | "unique_viewers" | "playing_time";
export type QualityInsightMetric = Exclude<
  DataMetric,
  "views" | "unique_viewers" | "playing_time"
>;
export interface MetricAnalysisWindow {
  timeframe?: readonly number[] | readonly string[];
  filters?: readonly string[];
  metric_filters?: readonly string[];
}
export interface DataComparisonQuery extends MetricAnalysisWindow {
  dimension?: string;
  value?: string;
  missing?: true;
}
export interface DataComparisonGroup {
  name: string;
  metric: DataMetric;
  type: string;
  value?: number;
  items: Array<{
    name: string;
    metric: DataMetric;
    type: string;
    measurement: DataMeasurement;
    value: number | null;
  }>;
  started_views?: number;
  ended_views?: number;
  view_count?: number;
  watch_time?: number | null;
  total_playing_time?: number | null;
  orilla: {
    unit: string;
    measurement: DataMeasurement;
    aggregation: "view_start" | "view_end";
    selected_views: number;
    valid_metric_views: number;
    unknown_metric_views: number;
  };
}
export interface DataComparisonResponse
  extends DataEnvelope<DataComparisonGroup[]> {
  orilla: {
    algorithm: "orilla.metric-snapshot.v1";
    window_grace_seconds: number;
    max_views: number;
    sql_timeout_ms: number;
    selected_union_views: number;
    private_mux_parity: false;
  };
}
export interface DataInsightQuery extends MetricAnalysisWindow {
  measurement?: DataMeasurement;
  order_direction?: "asc" | "desc";
}
export type DataInsightMetricQuery<M extends DataMetric> = Omit<
  DataInsightQuery,
  "measurement"
> & {
  measurement?: M extends "views" | "unique_viewers"
    ? "count"
    : M extends "playing_time"
      ? DataMeasurement
      : "avg" | "median" | "95th";
};
export interface DataInsight {
  filter_column: string;
  filter_value: string | null;
  metric: number;
  negative_impact_score: number;
  total_views: number;
  total_watch_time: number | null;
  total_playing_time: number | null;
  orilla: {
    valid_metric_views: number;
    unknown_metric_views: number;
    population_share: number;
    metric_share?: number | null;
  };
}
export interface DataInsightResponse extends DataEnvelope<DataInsight[]> {
  orilla: {
    algorithm: "orilla.cohort-impact.v1" | "orilla.volume-distribution.v1";
    family?: "quality" | "volume";
    ranking?: "quality_impact" | "contribution" | "cohort_deviation";
    baseline: number | null;
    measurement: DataMeasurement;
    direction: "higher_is_better" | "lower_is_better" | "neutral";
    negative_means:
      | "worse_than_baseline"
      | "larger_contribution"
      | "above_baseline";
    coverage: {
      selected_views: number;
      valid_metric_views: number;
      unknown_metric_views: number;
    };
    max_views: number;
    max_groups: number;
    sql_timeout_ms: number;
    dimensions: string[];
    score_unit: string;
    causal: false;
    private_mux_parity: false;
  };
}
export interface DataCollectionKey {
  id: string;
  name: string;
  collection_key: string;
  collection_domain: string;
  publishable: true;
  created_at: string;
  revoked_at: string | null;
}
export interface DataView {
  id: string;
  view_id: string;
  video_id: string | null;
  viewer_id: string | null;
  video_title: string | null;
  video_cdn_trace?: string[] | null;
  /** Owned coverage flag; a missing sequence or legacy discarded metadata is incomplete. */
  video_cdn_trace_complete?: boolean;
  view_start: string | null;
  view_end: string | null;
  viewer_os_family: string | null;
  viewer_application_name: string | null;
  player_error_code: string | null;
  player_error_message: string | null;
  viewer_experience_score: null;
  watch_time: number | null;
  playback_failure: boolean | null;
  /** Owned failure status fields, including fatal errors before the first frame. */
  video_startup_failure: boolean | null;
  has_fatal_error: boolean | null;
}
export interface DataViewEvent {
  viewer_time: number;
  playback_time: number | null;
  event_time: number;
  name: string;
  details: Record<string, string | number | boolean | null>;
}
export interface DataViewDetail extends DataView {
  view_playing_time: string | null;
  video_startup_time: string | null;
  rebuffer_duration: string | null;
  rebuffer_percentage: string | null;
  events: DataViewEvent[];
  /** Owned normalized projection; canonical Mux fields remain above. */
  projection: Record<string, unknown>;
}
export interface DataOverall {
  value: number | null;
  total_views: number;
  total_watch_time: number | null;
  total_playing_time: number | null;
  valid_metric_views: number;
}
export interface DataBreakdown {
  field: string | null;
  value: number | null;
  views: number;
  total_watch_time: number | null;
  total_playing_time: number | null;
  valid_metric_views: number;
  negative_impact: null;
}
export interface DataError {
  id: number;
  count: number;
  percentage: number | null;
  code: number | null;
  player_error_code: string | null;
  message: string | null;
  last_seen: string;
  severity: string;
  business_exception: string;
  notes: null;
  description: null;
}
export interface MonitoringPoint {
  value: number | null;
  date: string;
  concurrent_viewers: number;
  known_playing_time_ms: number | null;
  bitrate_coverage: number | null;
  known_startup_attempts: number;
  known_playback_views: number;
}
export interface MonitoringBreakdown {
  value: string | null;
  metric_value: number | null;
  concurrent_viewers: number;
  starting_up_viewers: number;
  negative_impact: null;
  known_playing_time_ms: number | null;
  bitrate_coverage: number | null;
  known_startup_attempts: number;
  known_playback_views: number;
}
export interface DataCapabilities {
  metric_analysis: {
    max_views: number;
    max_insight_groups: number;
    sql_timeout_ms: number;
    comparison_algorithm: "orilla.metric-snapshot.v1";
    insight_algorithm: "orilla.cohort-impact.v1";
    insight_metrics: DataMetric[];
    volume_insight_algorithm: "orilla.volume-distribution.v1";
    volume_insight_metrics: VolumeInsightMetric[];
    insight_dimensions: string[];
  };
  subviews: {
    algorithm: "orilla.subview-counters.v1";
    metrics: ["playing_time"];
    types: ["rendition", "playback_mode"];
    default_timeframe_hours: number;
    max_timeframe_days: number;
    max_views: number;
    max_segments: number;
    max_groups: number;
    max_hour_buckets: number;
    sql_timeout_ms: number;
    query_budget_ms: number;
    watermark_delay_seconds: number;
    interval: string;
    filters: string;
    private_mux_parity: false;
  };
  engagement: {
    algorithm: "orilla.playback-ranges.v1";
    default_timeframe_days: number;
    retention_days: number;
    max_views: number;
    max_ranges: number;
    sql_timeout_ms: number;
    query_budget_ms: number;
    bucket_count: { min: number; max: number };
    hotspots_min_views: number;
    max_hotspot_limit: number;
    max_ranges_per_snapshot: number;
    max_range_snapshot_bytes: number;
    max_stored_range_bytes_per_view: number;
    intensity: string;
    retention: string;
  };
  annotations: {
    max_active: number;
    max_note_characters: number;
    max_sub_property_characters: number;
    date_unit: "unix_seconds";
    response_date: "utc_iso_string";
    past_calendar_months: number;
    future_days: number;
    default_limit: number;
    max_limit: number;
    default_order: "date_desc_id_desc";
    version_preconditions: true;
    creation_request_keys: string;
  };
  alerts: {
    metrics: Array<{ id: MonitoringMetric; unit: string; below: boolean }>;
    max_rules: number;
    max_unique_views: number;
    cadence_seconds: number;
    watermark_seconds: number;
    audience_average_seconds: number;
    interval_seconds: { min: number; max: number; multiple: number };
    cooldown_seconds: { min: number; max: number; multiple: number };
    anomaly_algorithm: "orilla.failure-buckets.v1";
    anomaly_default_enabled: false;
    channels: string[];
    population: string;
  };
  exports: {
    schema_id: "orilla.data.views.v1";
    compression: "gzip";
    generation_days: number;
    retention_days_after_generation: number;
    download_grant_seconds: number;
    max_rows: number;
    max_uncompressed_bytes: number;
    max_compressed_bytes: number;
    streaming: false;
  };
  retention_days: number;
  monitoring_retention_hours: number;
  metrics: Array<{
    id: DataMetric;
    unit: string;
    aggregation: string;
    measurement: DataMeasurement;
    measurements: DataMeasurement[];
  }>;
  dimensions: string[];
  unsupported: string[];
  policies: Record<string, string>;
}

export type DataRequest = <T>(
  method: string,
  path: string,
  body: unknown,
  options?: RequestOptions,
  query?: object,
  envelope?: boolean,
) => Promise<T>;
const resourceId = (id: string) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw new TypeError("Invalid analytics resource ID.");
  return encodeURIComponent(id);
};
function query(
  input?: object,
): Record<string, string | number | readonly (string | number)[]> | undefined {
  if (!input) return undefined;
  const out: Record<string, string | number | readonly (string | number)[]> =
    {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (["timeframe", "filters", "metric_filters"].includes(key)) {
      if (
        !Array.isArray(value) ||
        value.some((item) => !["string", "number"].includes(typeof item))
      )
        throw new TypeError("Invalid analytics array query.");
      out[key + "[]"] = value;
    } else {
      if (!["string", "number"].includes(typeof value))
        throw new TypeError("Invalid analytics query value.");
      out[key] = value;
    }
  }
  return out;
}
function cohortOptions<T extends { missing?: true }>(q: T | undefined) {
  return q?.missing === true ? { ...q, missing: "true" } : q;
}
export function createDataResources(request: DataRequest) {
  const get = <T, E = DataEnvelope<T>>(
    path: string,
    q?: object,
    o?: RequestOptions,
  ) => request<E>("GET", "data/v1/" + path, undefined, o, query(q), true);
  return {
    ...createAlertResources(request),
    ...createAnnotationResources(request),
    ...createEngagementResources(request),
    ...createSubviewResources(request),
    exports: {
      /** Daily environment-wide files. This resource deliberately accepts no analytics filters. */
      listVideoViews: (o?: RequestOptions) =>
        request<DataViewExportsEnvelope>(
          "GET",
          "data/v1/exports/views",
          undefined,
          o,
          undefined,
          true,
        ),
    },
    views: {
      list: (q?: DataViewsQuery, o?: RequestOptions) =>
        get<DataView[]>("video-views", cohortOptions(q), o),
      retrieve: (id: string, o?: RequestOptions) =>
        request<DataViewDetail>(
          "GET",
          "data/v1/video-views/" + resourceId(id),
          undefined,
          o,
        ),
    },
    metrics: {
      comparison: (q?: DataComparisonQuery, o?: RequestOptions) =>
        get<DataComparisonGroup[], DataComparisonResponse>(
          "metrics/comparison",
          cohortOptions(q),
          o,
        ),
      insights: <M extends DataMetric>(
        metric: M,
        q?: DataInsightMetricQuery<M>,
        o?: RequestOptions,
      ) =>
        get<DataInsight[], DataInsightResponse>(
          "metrics/" + resourceId(metric) + "/insights",
          q,
          o,
        ),
      overall: (metric: DataMetric, q?: DataMetricQuery, o?: RequestOptions) =>
        get<DataOverall>("metrics/" + resourceId(metric) + "/overall", q, o),
      timeseries: (
        metric: DataMetric,
        q?: DataTimeseriesQuery,
        o?: RequestOptions,
      ) =>
        get<Array<[string, number | null, number]>>(
          "metrics/" + resourceId(metric) + "/timeseries",
          q,
          o,
        ),
      breakdown: (
        metric: DataMetric,
        q: DataBreakdownQuery,
        o?: RequestOptions,
      ) =>
        get<DataBreakdown[]>(
          "metrics/" + resourceId(metric) + "/breakdown",
          q,
          o,
        ),
    },
    /** Legacy Mux filters aliases; dimensions is the current discovery resource. */
    filters: {
      list: (q?: DataWindow, o?: RequestOptions) =>
        get<{ basic: string[]; advanced: string[] }>("filters", q, o),
      values: (filter: string, q?: DataDimensionQuery, o?: RequestOptions) =>
        get<DataDimensionValue[]>("filters/" + resourceId(filter), q, o),
    },
    dimensions: {
      elements: (
        dimension: "video_cdn_trace",
        q?: DataTraceElementsQuery,
        o?: RequestOptions,
      ) =>
        get<DataDimensionValue[], DataTraceElementsResponse>(
          "dimensions/" + resourceId(dimension) + "/elements",
          q,
          o,
        ),
      list: (q?: DataWindow, o?: RequestOptions) =>
        get<{ basic: string[]; advanced: string[] }>("dimensions", q, o),
      values: (dimension: string, q?: DataDimensionQuery, o?: RequestOptions) =>
        get<DataDimensionValue[]>("dimensions/" + resourceId(dimension), q, o),
    },
    errors: {
      list: (q?: DataWindow, o?: RequestOptions) =>
        get<DataError[]>("errors", q, o),
    },
    /** @deprecated Use monitoring for new integrations. */
    realtime: {
      metrics: (o?: RequestOptions) =>
        get<
          Array<{
            name: RealtimeMetric | "video-startup-time";
            display_name: string;
          }>
        >("realtime/metrics", undefined, o),
      dimensions: (o?: RequestOptions) =>
        get<Array<{ name: string; display_name: string }>>(
          "realtime/dimensions",
          undefined,
          o,
        ),
      breakdown: (
        metric: RealtimeMetric,
        q: RealtimeBreakdownQuery,
        o?: RequestOptions,
      ) =>
        get<MonitoringBreakdown[]>(
          "realtime/metrics/" + resourceId(metric) + "/breakdown",
          q,
          o,
        ),
      timeseries: (
        metric: RealtimeMetric,
        q?: MonitoringQuery,
        o?: RequestOptions,
      ) =>
        get<MonitoringPoint[]>(
          "realtime/metrics/" + resourceId(metric) + "/timeseries",
          q,
          o,
        ),
      histogramTimeseries: (
        metric: "video-startup-time",
        q?: { filters?: readonly string[] },
        o?: RequestOptions,
      ) =>
        get<MonitoringHistogramPoint[], MonitoringHistogramResponse>(
          "realtime/metrics/" + resourceId(metric) + "/histogram-timeseries",
          q,
          o,
        ),
    },
    monitoring: {
      breakdownTimeseries: (
        metric: MonitoringMetric,
        q: MonitoringSeriesQuery,
        o?: RequestOptions,
      ) =>
        get<MonitoringGroupedPoint[], MonitoringSeriesResponse>(
          "monitoring/metrics/" + resourceId(metric) + "/breakdown-timeseries",
          q,
          o,
        ),
      histogramTimeseries: (
        metric: "video-startup-time",
        q?: { filters?: readonly string[] },
        o?: RequestOptions,
      ) =>
        get<MonitoringHistogramPoint[], MonitoringHistogramResponse>(
          "monitoring/metrics/" + resourceId(metric) + "/histogram-timeseries",
          q,
          o,
        ),
      metrics: (o?: RequestOptions) =>
        get<Array<{ name: MonitoringMetric; display_name: string }>>(
          "monitoring/metrics",
          undefined,
          o,
        ),
      dimensions: (o?: RequestOptions) =>
        get<Array<{ name: string; display_name: string }>>(
          "monitoring/dimensions",
          undefined,
          o,
        ),
      timeseries: (
        metric: MonitoringMetric,
        q?: MonitoringQuery,
        o?: RequestOptions,
      ) =>
        get<MonitoringPoint[]>(
          "monitoring/metrics/" + resourceId(metric) + "/timeseries",
          q,
          o,
        ),
      breakdown: (
        metric: MonitoringMetric,
        q: MonitoringBreakdownQuery,
        o?: RequestOptions,
      ) =>
        get<MonitoringBreakdown[]>(
          "monitoring/metrics/" + resourceId(metric) + "/breakdown",
          q,
          o,
        ),
    },
    collectionKeys: {
      create: (body: { name: string }, o?: RequestOptions) =>
        request<DataCollectionKey>("POST", "data/v1/collection-keys", body, o),
      list: (o?: RequestOptions) =>
        request<{ data: DataCollectionKey[] }>(
          "GET",
          "data/v1/collection-keys",
          undefined,
          o,
          undefined,
          true,
        ),
      delete: (id: string, o?: RequestOptions) =>
        request<void>(
          "DELETE",
          "data/v1/collection-keys/" + resourceId(id),
          undefined,
          o,
        ),
    },
    capabilities: (o?: RequestOptions) =>
      request<DataCapabilities>("GET", "data/v1/capabilities", undefined, o),
  };
}
