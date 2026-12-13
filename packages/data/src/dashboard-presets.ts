import {
  type AnalyticsPanelQueries,
  defaultAnalyticsPanelQueries,
  validAnalyticsPanelQueries,
  canonicalAnalyticsPanelQueries,
} from "./dashboard-panel-queries.js";
export const summaryMetrics = [
  "views",
  "unique_viewers",
  "playing_time",
  "video_startup_time",
  "rebuffer_percentage",
] as const;
export const dashboardSections = ["activity", "views", "errors"] as const;
export const dashboardPanels = [
  "analysis",
  "subviews",
  "engagement",
  "annotations",
  "alerts",
  "exports",
] as const;
export type SummaryMetric = (typeof summaryMetrics)[number];
export type DashboardSection = (typeof dashboardSections)[number];
export type DashboardPanel = (typeof dashboardPanels)[number];
export type AnalyticsPresetConfig = {
  range: "24:hours" | "7:days" | "30:days";
  videoId: string;
  metrics: SummaryMetric[];
  sections: DashboardSection[];
  panels: DashboardPanel[];
} & ({ version: 1 } | { version: 2; queries: AnalyticsPanelQueries });
export type AnalyticsPreference = {
  time_zone: "local" | "UTC";
  active_preset_id: string | null;
  version: number;
};
export type AnalyticsPreset = {
  id: string;
  name: string;
  visibility: "personal" | "team";
  config: AnalyticsPresetConfig;
  version: number;
  mine: boolean;
  editable: boolean;
};
export type AnalyticsPresetBundle = {
  data: AnalyticsPreset[];
  preference: AnalyticsPreference;
};
export const defaultAnalyticsConfig = (): AnalyticsPresetConfig => ({
  version: 2,
  range: "24:hours",
  videoId: "",
  metrics: [...summaryMetrics],
  sections: [...dashboardSections],
  panels: [],
  queries: defaultAnalyticsPanelQueries(),
});
/** Preserve the exact legacy wire shape used in historical replay hashes. */
export function canonicalAnalyticsConfig(
  c: AnalyticsPresetConfig,
): AnalyticsPresetConfig {
  const base = {
    range: c.range,
    videoId: c.videoId,
    metrics: c.metrics,
    sections: c.sections,
    panels: c.panels,
  };
  return c.version === 1
    ? { version: 1, ...base }
    : {
        version: 2,
        ...base,
        queries: canonicalAnalyticsPanelQueries(c.queries),
      };
}
export const analyticsConfigKey = (c: AnalyticsPresetConfig) =>
  JSON.stringify([
    c.range,
    c.videoId,
    c.metrics,
    [...c.sections].sort(),
    [...c.panels].sort(),
    canonicalAnalyticsPanelQueries(
      c.version === 2 ? c.queries : defaultAnalyticsPanelQueries(),
    ),
  ]);
/** Shared shape only; the API still validates every untrusted field. */
export function validAnalyticsConfig(
  value: unknown,
): value is AnalyticsPresetConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const exact =
    Object.keys(v).sort().join(",") ===
    (v.version === 2
      ? "metrics,panels,queries,range,sections,version,videoId"
      : "metrics,panels,range,sections,version,videoId");
  const subset = (value: unknown, allowed: readonly string[], minimum = 0) =>
    Array.isArray(value) &&
    value.length >= minimum &&
    value.length <= allowed.length &&
    new Set(value).size === value.length &&
    value.every((x) => typeof x === "string" && allowed.includes(x));
  return (
    exact &&
    (v.version === 1 ||
      (v.version === 2 && validAnalyticsPanelQueries(v.queries))) &&
    ["24:hours", "7:days", "30:days"].includes(v.range as string) &&
    typeof v.videoId === "string" &&
    v.videoId.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(v.videoId) &&
    subset(v.metrics, summaryMetrics, 1) &&
    subset(v.sections, dashboardSections) &&
    subset(v.panels, dashboardPanels)
  );
}
