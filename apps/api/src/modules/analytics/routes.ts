import { dataKeyRoutes } from "./keys.js";
import { dataCollectorRoutes } from "./ingest.js";
import { dataQueryRoutes } from "./queries.js";
import { dataCdnTraceRoutes } from "./cdn-traces.js";
import { dataMonitoringRoutes } from "./monitoring.js";
import { dataMonitoringSeriesRoutes } from "./monitoring-series.js";
import { dataRealtimeRoutes } from "./realtime.js";
import { dataMetricAnalysisRoutes } from "./metric-analysis.js";
import { dataViewExportRoutes } from "./exports.js";
import { dataViewExportDownloadRoutes } from "./export-download.js";
import { dataAlertRuleRoutes } from "./alert-rules.js";
import { dataNotificationChannelRoutes } from "./notification-channels.js";
import { dataIncidentRoutes } from "./incidents.js";
import { dataAnnotationRoutes } from "./annotations.js";
import { dataEngagementRoutes } from "./engagement.js";
import { dataSubviewRoutes } from "./subviews.js";

export const analyticsRoutePlugins = [
  dataKeyRoutes,
  dataCollectorRoutes,
  dataQueryRoutes,
  dataCdnTraceRoutes,
  dataMonitoringRoutes,
  dataMonitoringSeriesRoutes,
  dataRealtimeRoutes,
  dataMetricAnalysisRoutes,
  dataViewExportRoutes,
  dataViewExportDownloadRoutes,
  dataAlertRuleRoutes,
  dataNotificationChannelRoutes,
  dataIncidentRoutes,
  dataAnnotationRoutes,
  dataEngagementRoutes,
  dataSubviewRoutes,
];
