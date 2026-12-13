import { useEffect, useRef, useState } from "react";
import { AnalyticsPresets, summaryLabels } from "./AnalyticsPresets";
import {
  defaultAnalyticsConfig,
  type AnalyticsPresetConfig,
} from "../../../../../packages/data/src/dashboard-presets";
import {
  defaultAnalyticsPanelQueries,
  type AnalyticsPanelQueries,
} from "../../../../../packages/data/src/dashboard-panel-queries";
import { DataMetricAnalysis } from "./DataMetricAnalysis";
import { DataExports } from "./DataExports";
import { DataAlerts } from "./DataAlerts";
import { DataAnnotations } from "./DataAnnotations";
import { DataEngagement } from "./DataEngagement";
import { DataSubviews } from "./DataSubviews";
import type { AnalyticsWorkspace } from "./types";
import { measured } from "./formatters";
import { ActivityChart } from "./ActivityChart";
import { AnalyticsFilters } from "./AnalyticsFilters";
import { AnalyticsNavigation } from "./AnalyticsNavigation";
import { CollectionKeys, AnalyticsActivation } from "./CollectionKeys";
import { PlaybackHistory } from "./PlaybackHistory";
import { PlaybackDetail } from "./PlaybackDetail";
import { PlaybackErrors } from "./PlaybackErrors";
import { useAnalyticsData } from "./useAnalyticsData";
import { useAnalyticsFilters } from "./useAnalyticsFilters";
import { useCollectionKeys } from "./useCollectionKeys";
import { usePlaybackDetail } from "./usePlaybackDetail";

export function Analytics({
  environmentId,
  canWrite,
  initialVideo,
}: {
  environmentId: string;
  canWrite: boolean;
  initialVideo?: { id: string; title: string };
}) {
  const apiKey = "session:" + environmentId;
  const [workspaceView, setWorkspaceView] =
    useState<AnalyticsWorkspace>("overview");
  const toolsMenu = useRef<HTMLDetailsElement>(null);
  const coreView = ["overview", "views", "errors"].includes(workspaceView);
  function showWorkspace(next: AnalyticsWorkspace) {
    setWorkspaceView(next);
    setSelected(null);
    if (toolsMenu.current?.open) {
      toolsMenu.current.open = false;
      toolsMenu.current.querySelector("summary")?.focus();
    }
    if (next === "analysis") setAnalysisOpen(true);
    if (next === "subviews") setSubviewsOpen(true);
    if (next === "engagement") setEngagementOpen(true);
    if (next === "alerts") setAlertsOpen(true);
    if (next === "annotations") setAnnotationsOpen(true);
    if (next === "exports") setExportsOpen(true);
    if (next === "configuration") setConfiguration(true);
    if (next === "views")
      setSections((current) =>
        current.includes("views") ? current : [...current, "views"],
      );
    if (next === "errors")
      setSections((current) =>
        current.includes("errors") ? current : [...current, "errors"],
      );
  }
  const [metrics, setMetrics] = useState(defaultAnalyticsConfig().metrics),
    [sections, setSections] = useState(defaultAnalyticsConfig().sections),
    [timeZone, setTimeZone] = useState<"local" | "UTC">("local");
  const [queries, setQueries] = useState(defaultAnalyticsPanelQueries);
  function updateQuery<K extends keyof AnalyticsPanelQueries>(
    panel: K,
    value: AnalyticsPanelQueries[K],
  ) {
    setQueries((current) => ({ ...current, [panel]: value }));
  }
  const clock = new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
    ...(timeZone === "UTC" ? { timeZone: "UTC" } : {}),
  });
  const eventClock = new Intl.DateTimeFormat("en-US", {
    timeStyle: "medium",
    ...(timeZone === "UTC" ? { timeZone: "UTC" } : {}),
  });
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [exportsOpen, setExportsOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [engagementOpen, setEngagementOpen] = useState(false);
  const [subviewsOpen, setSubviewsOpen] = useState(false);
  const { range, videoId, setFilters, explicitFilters } =
    useAnalyticsFilters(initialVideo);
  const [page, setPage] = useState(1),
    [errorId, setErrorId] = useState<number | null>(null);
  const [configuration, setConfiguration] = useState(false);
  const {
    keys,
    data,
    error,
    loading,
    presence,
    presenceError,
    videos,
    moreVideos,
    videosLoading,
    videosError,
    loadMoreVideos,
    refresh,
  } = useAnalyticsData(apiKey, range, videoId, page, errorId);
  const keyActions = useCollectionKeys(apiKey, refresh);
  const playback = usePlaybackDetail(apiKey);
  const { selected, setSelected, detailFocus } = playback;
  const active = keys?.some((key) => !key.revoked_at) ?? false;
  useEffect(() => {
    setPage(1);
    setErrorId(null);
    setSelected(null);
  }, [range, videoId]);
  const latestPresence = presence?.data.at(-1);
  const total = data?.metrics.views.value;
  const config: AnalyticsPresetConfig = {
    version: 2,
    range: range as AnalyticsPresetConfig["range"],
    videoId,
    metrics,
    sections,
    queries,
    panels: [
      ...(analysisOpen ? ["analysis" as const] : []),
      ...(subviewsOpen ? ["subviews" as const] : []),
      ...(engagementOpen ? ["engagement" as const] : []),
      ...(annotationsOpen ? ["annotations" as const] : []),
      ...(alertsOpen ? ["alerts" as const] : []),
      ...(exportsOpen ? ["exports" as const] : []),
    ],
  };
  function applyPreset(value: AnalyticsPresetConfig) {
    if (JSON.stringify(value.panels) !== JSON.stringify(config.panels))
      setWorkspaceView(value.panels[0] ?? "overview");
    else if (
      value.sections.length === 1 &&
      JSON.stringify(value.sections) !== JSON.stringify(sections)
    )
      setWorkspaceView(
        value.sections[0] === "activity" ? "overview" : value.sections[0],
      );
    else if (
      (workspaceView === "views" || workspaceView === "errors") &&
      !value.sections.includes(workspaceView)
    )
      setWorkspaceView(
        value.sections.includes("activity")
          ? "overview"
          : value.sections.includes("views")
            ? "views"
            : value.sections.includes("errors")
              ? "errors"
              : "overview",
      );
    setFilters(value.range, value.videoId);
    setMetrics(value.metrics);
    setQueries(
      value.version === 2
        ? structuredClone(value.queries)
        : defaultAnalyticsPanelQueries(),
    );
    setSections(value.sections);
    setAnalysisOpen(value.panels.includes("analysis"));
    setSubviewsOpen(value.panels.includes("subviews"));
    setEngagementOpen(value.panels.includes("engagement"));
    setAnnotationsOpen(value.panels.includes("annotations"));
    setAlertsOpen(value.panels.includes("alerts"));
    setExportsOpen(value.panels.includes("exports"));
    setPage(1);
    setErrorId(null);
    setSelected(null);
  }
  const statistics = metrics.map((id) => [
    summaryLabels[id],
    measured(
      data?.metrics[id]?.value,
      id === "playing_time" || id === "video_startup_time"
        ? "ms"
        : id === "rebuffer_percentage"
          ? "ratio"
          : "count",
    ),
  ]);
  return (
    <div className="analytics-page">
      <header className="analytics-heading">
        <div>
          <h1>Analytics</h1>
          <p>Understand how your videos are played.</p>
        </div>
        <details className="analytics-tools" ref={toolsMenu}>
          <summary>
            Tools{" "}
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </summary>
          <div className="analytics-tools-menu">
            <button onClick={() => showWorkspace("annotations")}>
              Annotations
            </button>
            <button onClick={() => showWorkspace("exports")}>
              Export views
            </button>
            <button onClick={() => showWorkspace("configuration")}>
              Analytics settings
            </button>
          </div>
        </details>
      </header>
      <div className="analytics-querybar">
        <AnalyticsFilters
          range={range}
          videoId={videoId}
          videos={videos}
          initialVideo={initialVideo}
          moreVideos={moreVideos}
          videosLoading={videosLoading}
          loadMoreVideos={loadMoreVideos}
          loading={loading}
          data={data}
          clock={clock}
          onFiltersChange={setFilters}
          onRefresh={() => {
            keyActions.clearError();
            refresh();
          }}
        />
        <AnalyticsPresets
          environmentId={environmentId}
          canWrite={canWrite}
          config={config}
          onApply={applyPreset}
          onTimeZone={setTimeZone}
          preserveFilters={explicitFilters}
        />
      </div>
      <AnalyticsNavigation
        workspaceView={workspaceView}
        showWorkspace={showWorkspace}
      />
      {videosError && (
        <p className="error" role="alert">
          {videosError}{" "}
          <button className="text-button" onClick={refresh}>
            Retry video list
          </button>
        </p>
      )}
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "analysis"}
      >
        {analysisOpen && (
          <DataMetricAnalysis
            key={environmentId}
            environmentId={environmentId}
            videoId={videoId || null}
            range={range}
            query={queries.analysis}
            onQueryChange={(value) => updateQuery("analysis", value)}
            onInspect={(id, trigger) => {
              detailFocus.current = trigger;
              setSelected(id);
            }}
          />
        )}
      </div>
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "annotations"}
      >
        {annotationsOpen && (
          <DataAnnotations
            key={environmentId}
            environmentId={environmentId}
            canWrite={canWrite}
            timeframe={[range]}
            query={queries.annotations}
            onQueryChange={(value) => updateQuery("annotations", value)}
          />
        )}
      </div>
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "engagement"}
      >
        {engagementOpen && (
          <DataEngagement
            key={environmentId}
            environmentId={environmentId}
            videoId={videoId || null}
            timeframe={[range]}
            query={queries.engagement}
            onQueryChange={(value) => updateQuery("engagement", value)}
          />
        )}
      </div>
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "subviews"}
      >
        {subviewsOpen && (
          <DataSubviews
            key={environmentId}
            environmentId={environmentId}
            videoId={videoId || null}
            timeframe={[range]}
            query={queries.subviews}
            onQueryChange={(value) => updateQuery("subviews", value)}
          />
        )}
      </div>
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "exports"}
      >
        {exportsOpen && (
          <DataExports key={environmentId} environmentId={environmentId} />
        )}
      </div>
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "alerts"}
      >
        {alertsOpen && (
          <DataAlerts
            key={environmentId}
            environmentId={environmentId}
            canWrite={canWrite}
            query={queries.alerts}
            onQueryChange={(value) => updateQuery("alerts", value)}
          />
        )}
      </div>
      {error && (
        <div className="notice error" role="alert">
          <span>{error}</span>
          <button className="text-button" onClick={refresh}>
            Retry analytics
          </button>
        </div>
      )}
      {keyActions.actionError && (
        <p className="error" role="alert">
          {keyActions.actionError}
        </p>
      )}
      {loading && !data && <p role="status">Loading analytics…</p>}
      {keys && !active && (
        <AnalyticsActivation
          total={total}
          canWrite={canWrite}
          actions={keyActions}
        />
      )}
      <div
        className="analytics-workspace-panel"
        hidden={workspaceView !== "configuration"}
      >
        {configuration && keys && (
          <CollectionKeys
            keys={keys}
            canWrite={canWrite}
            actions={keyActions}
          />
        )}
      </div>
      {data && (active || Boolean(total)) && (
        <>
          <section
            className="analytics-presence"
            hidden={workspaceView !== "overview"}
            aria-label="Active viewers"
          >
            <span className="analytics-presence-dot" aria-hidden="true" />
            <strong>
              {presenceError ? "—" : measured(latestPresence?.value)}
            </strong>
            <span>active viewers</span>
            <span className="analytics-help">
              {presenceError || "Presence over the last 30 seconds"}
            </span>
          </section>
          <dl
            className="analytics-statistics"
            hidden={workspaceView !== "overview"}
          >
            {statistics.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {total === 0 ? (
            <section className="analytics-empty" hidden={!coreView}>
              <h2>
                {videoId
                  ? "No views for this video in this period"
                  : "There are no views yet"}
              </h2>
              <p>
                Share a link or embed a video to get started. Library previews
                are not counted.
              </p>
              <p className="analytics-help">
                History updates after 60 seconds without events. Active viewers
                appear sooner.
              </p>
            </section>
          ) : (
            <>
              {sections.includes("activity") && (
                <section
                  className="analytics-section"
                  hidden={workspaceView !== "overview"}
                >
                  <h2>Playback activity</h2>
                  <ActivityChart points={data.series} clock={clock} />
                  <p className="analytics-help">
                    Views are grouped by their start time. Times and errors are
                    calculated from completed views in the period.
                  </p>
                </section>
              )}
              {sections.includes("views") && (
                <PlaybackHistory
                  views={data.views}
                  errorId={errorId}
                  page={page}
                  loading={loading}
                  hidden={workspaceView !== "views"}
                  clock={clock}
                  setPage={setPage}
                  onClearError={() => {
                    setErrorId(null);
                    setPage(1);
                  }}
                  onInspect={playback.inspect}
                />
              )}
              {selected && (
                <PlaybackDetail
                  playback={playback}
                  clock={clock}
                  eventClock={eventClock}
                />
              )}
              {sections.includes("errors") && (
                <PlaybackErrors
                  errors={data.errors}
                  hidden={workspaceView !== "errors"}
                  onInspect={(id) => {
                    showWorkspace("views");
                    setErrorId(id);
                    setPage(1);
                    setSelected(null);
                  }}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
