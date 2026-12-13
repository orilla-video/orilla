import type { FastifyInstance } from "fastify";
import { apiError } from "../../shared/auth.js";
import {
  MONITORING_METRICS,
  monitoringDimensions,
  readMonitoring,
} from "./monitoring.js";
import { readMonitoringHistogram } from "./monitoring-series.js";

const legacyMetrics = MONITORING_METRICS.filter(
  ([id]) => id !== "video-startup-failure-percentage",
);
const scalarIds = new Set<string>(legacyMetrics.map(([id]) => id));
const sortFields: Record<string, string> = {
  value: "metric_value",
  views: "concurrent_viewers",
  field: "value",
};
/** Translate public legacy order names without mutating any other option or bypassing validation. */
function snapshotURL(raw: string, breakdown: boolean) {
  if (!breakdown) return raw;
  const url = new URL(raw, "http://local"),
    orders = url.searchParams.getAll("order_by");
  if (orders.length > 1)
    throw apiError(400, "unsupported_option", "Duplicate monitoring order.");
  if (orders.length) {
    const order = Object.hasOwn(sortFields, orders[0])
      ? sortFields[orders[0]]
      : undefined;
    if (order === undefined)
      throw apiError(
        400,
        "unsupported_order",
        "Unsupported legacy monitoring order.",
      );
    url.searchParams.set("order_by", order);
  }
  return url.pathname + url.search;
}
export async function dataRealtimeRoutes(app: FastifyInstance) {
  for (const prefix of ["/data/v1", "/v1/data"]) {
    const schema = {
      tags: ["Real-Time"],
      deprecated: true,
      description:
        "Deprecated Real-Time alias; use Monitoring. Reuses owned monitoring populations and limits.",
    };
    app.get(prefix + "/realtime/metrics", { schema }, async () => ({
      data: [
        ...legacyMetrics.map(([name, display_name]) => ({
          name,
          display_name,
        })),
        { name: "video-startup-time", display_name: "Video startup time" },
      ],
      total_row_count: legacyMetrics.length + 1,
      timeframe: [],
    }));
    app.get(prefix + "/realtime/dimensions", { schema }, monitoringDimensions);
    for (const kind of [
      "breakdown",
      "timeseries",
      "histogram-timeseries",
    ] as const)
      app.get<{ Params: { metric: string } }>(
        prefix + "/realtime/metrics/:metric/" + kind,
        { schema },
        (req) => {
          if (kind === "histogram-timeseries")
            return readMonitoringHistogram(
              req.url,
              req.tenantId,
              req.params.metric,
            );
          if (!scalarIds.has(req.params.metric))
            throw apiError(
              400,
              "unsupported_metric",
              "Unknown legacy monitoring metric.",
            );
          return readMonitoring(
            snapshotURL(req.url, kind === "breakdown"),
            req.tenantId,
            req.params.metric,
            kind === "breakdown",
          );
        },
      );
  }
}
