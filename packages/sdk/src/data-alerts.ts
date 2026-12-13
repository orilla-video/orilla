import type { DataEnvelope, DataRequest, MonitoringMetric } from "./data.js";
import type { RequestOptions } from "./types.js";

export interface DataAlertConfiguration {
  name: string;
  metric: MonitoringMetric;
  threshold: number;
  direction?: "above" | "below";
  interval_seconds?: number;
  minimum_concurrent_viewers?: number;
  cooldown_seconds?: number;
  severity?: "warning" | "alert";
  filters?: readonly string[];
  webhook_endpoint_ids?: readonly string[];
}
export interface DataAlertInput extends DataAlertConfiguration {
  enabled?: boolean;
  request_id?: string;
}
export interface DataAlertRule {
  id: string;
  version: number;
  enabled: boolean;
  configuration: Required<DataAlertConfiguration>;
  state: {
    lastSampleAt: number | null;
    violationSince: number | null;
    violationPeak: number | null;
    recoverySince: number | null;
    cooldownUntil: number | null;
    open: {
      startedAt: number;
      detectedAt: number;
      valueOnOpen: number;
      peakValue: number;
    } | null;
  };
  last_evaluation: {
    state: string;
    sample: DataAlertSample;
    evaluated_at: string;
  } | null;
  evaluation_error: string | null;
  next_evaluation_at: string;
  created_at: string;
  updated_at: string;
}
export interface DataAlertSample {
  at: number;
  value: number | null;
  concurrentViewers: number | null;
  averageConcurrentViewers: number | null;
  populationSize: number;
}
export interface DataAlertDestination {
  id: string;
  display_name: string;
  enabled: boolean;
}
export interface DataNotificationChannel {
  id: string;
  name: string;
  type: "email" | "slack" | "pagerduty";
  kind: "all" | "threshold" | "anomaly";
  enabled: boolean;
  version: number;
  destination_configured: true;
  created_at: string;
  updated_at: string;
}
export interface DataNotificationChannelInput {
  request_id: string;
  name: string;
  type: DataNotificationChannel["type"];
  kind: DataNotificationChannel["kind"];
  enabled: boolean;
  destination: string;
}
export type DataNotificationChannelUpdate = Omit<
  DataNotificationChannelInput,
  "request_id" | "type" | "destination"
> & { version: number; destination?: string };
export interface DataNotificationChannelsResponse {
  data: DataNotificationChannel[];
  capabilities: {
    encryption_configured: boolean;
    smtp_configured: boolean;
    max_channels: 50;
  };
}
export interface DataChannelNotification
  extends Omit<DataIncidentNotification, "endpoint_id"> {
  channel_id: string;
  channel_version: number;
  name: string;
  type: DataNotificationChannel["type"];
}
export interface DataAnomalySettings {
  enabled: boolean;
  version: number;
  algorithm: "orilla.failure-buckets.v1";
  webhook_endpoint_ids: string[];
  evaluated_at: string | null;
  evaluation_error: string | null;
  has_more: boolean;
  /** Presence at evaluated_at, not a count; pending unknown views are never classified as healthy. */
  unknown_outcomes_pending: boolean;
  consumed_views: string;
  skipped_title_views: string;
  title_capacity_exceeded: boolean;
  streams_truncated: boolean;
  streams: Array<{
    id: string;
    scope: "environment" | "title";
    title: string;
    state: {
      views: number;
      failures: number;
      baseline: { views: number; failures: number } | null;
    };
    last_member_at: string | null;
    last_bucket_at: string | null;
    last_bucket: null | {
      assessment: { state: "warmup" | "normal" | "warning" | "alert" };
      views: number;
      failures: number;
    };
    completed_buckets: string;
  }>;
  policies: Record<string, string>;
}
export interface DataIncidentQuery {
  page?: number;
  limit?: number;
  status?: "open" | "closed" | "expired";
  severity?: "warning" | "alert";
  order_by?: "value" | "views" | "field";
  order_direction?: "asc" | "desc";
}
export interface DataIncidentNotification {
  id: number;
  endpoint_id: string;
  event_id: string;
  transition: "opened" | "closed" | "expired";
  queued_at: string;
  last_attempt_at: string | null;
  delivered_at: string | null;
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  status:
    | "queued"
    | "retrying"
    | "delivered"
    | "paused"
    | "cancelled"
    | "failed"
    | "indeterminate";
}
export interface DataIncident {
  id: string;
  /** Owned cohort: unique monitored eligible views while violating; not a causal damage estimate. */
  affected_views: number;
  affected_views_per_hour: number;
  affected_views_per_hour_on_open: number;
  breakdowns: Array<{ id: string; name: string; value: string }>;
  description: string;
  error_description: string;
  impact: string;
  incident_key: string;
  measured_value: number | null;
  measured_value_on_close: number | null;
  measurement: string;
  notification_rules: Array<{
    id: string;
    action: string;
    property_id: string;
    status: string;
    rules: Array<{ id: string; name: string; value: string }>;
  }>;
  notifications: Array<{ id: number; queued_at: string; attempted_at: string }>;
  resolved_at: string | null;
  sample_size: number;
  sample_size_unit: "views";
  severity: "warning" | "alert";
  started_at: string;
  status: "open" | "closed" | "expired";
  threshold: number;
  orilla: {
    kind: "threshold" | "anomaly";
    rule_id: string;
    rule_version: number;
    detected_at: string;
    closed_at: string | null;
    resolution_reason: string | null;
    peak_value: number;
    configuration: Record<string, unknown>;
    sample: DataAlertSample;
    evidence: Record<string, unknown>;
    notifications: DataIncidentNotification[];
    channel_notifications?: DataChannelNotification[];
    population_semantics: string;
    known_failed_views: number | null;
    rate_duration_floor_seconds: number;
    related_semantics: string;
  };
}
const id = (value: string) => {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new TypeError("Invalid alert or incident ID.");
  return value;
};
export function createAlertResources(request: DataRequest) {
  return {
    /** Owned channel management; destinations are write-only. */
    notificationChannels: {
      list: (o?: RequestOptions) =>
        request<DataNotificationChannelsResponse>(
          "GET",
          "data/v1/notification-channels",
          undefined,
          o,
          undefined,
          true,
        ),
      create: (body: DataNotificationChannelInput, o?: RequestOptions) =>
        request<DataNotificationChannel>(
          "POST",
          "data/v1/notification-channels",
          body,
          o,
        ),
      update: (
        value: string,
        body: DataNotificationChannelUpdate,
        o?: RequestOptions,
      ) =>
        request<DataNotificationChannel>(
          "PUT",
          "data/v1/notification-channels/" + id(value),
          body,
          o,
        ),
      delete: (value: string, version: number, o?: RequestOptions) =>
        request<void>(
          "DELETE",
          "data/v1/notification-channels/" + id(value),
          undefined,
          o,
          { version },
        ),
    },
    alertRules: {
      list: (o?: RequestOptions) =>
        request<DataEnvelope<DataAlertRule[]>>(
          "GET",
          "data/v1/alert-rules",
          undefined,
          o,
          undefined,
          true,
        ),
      retrieve: (value: string, o?: RequestOptions) =>
        request<DataAlertRule>(
          "GET",
          "data/v1/alert-rules/" + id(value),
          undefined,
          o,
        ),
      create: (body: DataAlertInput, o?: RequestOptions) =>
        request<DataAlertRule>("POST", "data/v1/alert-rules", body, o),
      /** Full replacement. A stale version returns 409. Editing closes the active incident. */
      update: (
        value: string,
        body: Omit<DataAlertInput, "request_id"> & { version: number },
        o?: RequestOptions,
      ) =>
        request<DataAlertRule>(
          "PUT",
          "data/v1/alert-rules/" + id(value),
          body,
          o,
        ),
      delete: (value: string, version: number, o?: RequestOptions) =>
        request<void>(
          "DELETE",
          "data/v1/alert-rules/" + id(value),
          undefined,
          o,
          { version },
        ),
      destinations: (o?: RequestOptions) =>
        request<{ data: DataAlertDestination[] }>(
          "GET",
          "data/v1/alert-rules/destinations",
          undefined,
          o,
          undefined,
          true,
        ),
    },
    anomalies: {
      retrieve: (o?: RequestOptions) =>
        request<DataAnomalySettings>(
          "GET",
          "data/v1/anomaly-settings",
          undefined,
          o,
        ),
      update: (
        body: {
          enabled: boolean;
          version: number;
          webhook_endpoint_ids?: readonly string[];
        },
        o?: RequestOptions,
      ) =>
        request<DataAnomalySettings>(
          "PUT",
          "data/v1/anomaly-settings",
          body,
          o,
        ),
    },
    incidents: {
      list: (query?: DataIncidentQuery, o?: RequestOptions) =>
        request<DataEnvelope<DataIncident[]>>(
          "GET",
          "data/v1/incidents",
          undefined,
          o,
          query,
          true,
        ),
      retrieve: (value: string, o?: RequestOptions) =>
        request<DataEnvelope<DataIncident>>(
          "GET",
          "data/v1/incidents/" + id(value),
          undefined,
          o,
          undefined,
          true,
        ),
      listRelated: (
        value: string,
        query?: Omit<DataIncidentQuery, "status" | "severity">,
        o?: RequestOptions,
      ) =>
        request<DataEnvelope<DataIncident[]>>(
          "GET",
          "data/v1/incidents/" + id(value) + "/related",
          undefined,
          o,
          query,
          true,
        ),
    },
  };
}
