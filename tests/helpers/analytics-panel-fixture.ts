/** Independent literal inputs; expectations must not come from production normalizers. */
export const panelConfig = () => ({
  version: 2,
  range: "24:hours",
  videoId: "",
  metrics: [
    "views",
    "unique_viewers",
    "playing_time",
    "video_startup_time",
    "rebuffer_percentage",
  ],
  sections: ["activity", "views", "errors"],
  panels: [] as string[],
  queries: {
    analysis: {
      metric: "video_startup_time",
      measurement: "median",
      comparison: { dimension: "browser", a: "all", b: "" },
    },
    subviews: {
      type: "rendition",
      group: "resolution",
      granularity: "hour",
      compareOpen: false,
      comparison: { dimension: "video_id", search: "", values: [] as string[] },
    },
    engagement: { measure: "intensity", direction: "desc" },
    annotations: { mode: "selected" },
    alerts: { status: "open" },
  },
});
