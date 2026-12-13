import { useEffect, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  DataInsightResponse,
  DataMetric,
  DataMeasurement,
  DataEnvelope,
  DataView,
} from "../../../../../packages/sdk/src/data";
import { api } from "../../shared/api/asset-client";
import { DataMetricCompare, type InsightSelection } from "./DataMetricCompare";
import {
  metricNames,
  dimensionNames,
  measurementNames,
  metricValue,
  cohortLabel,
  cohortToken,
  withCohort,
  analysisScope,
  analysisFailure,
} from "./data-metric-format";
const insightMetrics = Object.keys(metricNames) as DataMetric[];
const volumeMetrics = ["views", "unique_viewers", "playing_time"];
const measurements = (id: DataMetric): DataMeasurement[] =>
  id === "views" || id === "unique_viewers"
    ? ["count"]
    : id === "playing_time"
      ? ["sum", "avg", "median", "95th", "count"]
      : ["avg", "median", "95th"];
type GroupSelection = InsightSelection & {
  aggregation: "view_start" | "view_end";
  timeframe: [number, number];
  scope: string;
};
export function DataMetricAnalysis({
  environmentId,
  videoId,
  range,
  query,
  onQueryChange,
  onInspect,
}: {
  environmentId: string;
  videoId: string | null;
  range: string;
  query: AnalyticsPanelQueries["analysis"];
  onQueryChange: (value: AnalyticsPanelQueries["analysis"]) => void;
  onInspect: (id: string, trigger: HTMLElement) => void;
}) {
  const credential = "session:" + environmentId,
    base = analysisScope(range, videoId);
  const { metric, measurement } = query;
  const [attempt, setAttempt] = useState(0),
    [page, setPage] = useState(1),
    [busy, setBusy] = useState(true),
    [error, setError] = useState("");
  const [selection, setSelection] = useState<InsightSelection | null>(null),
    [views, setViews] = useState<GroupSelection | null>(null),
    [result, setResult] = useState<{
      identity: string;
      value: DataInsightResponse;
    } | null>(null),
    inflight = useRef(false),
    nonce = useRef(0);
  const q = new URLSearchParams(base);
  q.set("measurement", measurement);
  const path = "/v1/data/metrics/" + metric + "/insights?" + q,
    identity = credential + path;
  useEffect(() => {
    setViews(null);
  }, [identity]);
  useEffect(() => {
    const controller = new AbortController();
    inflight.current = true;
    setBusy(true);
    setError("");
    setPage(1);
    api<DataInsightResponse>(credential, path, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setResult({ identity, value });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(analysisFailure(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          inflight.current = false;
          setBusy(false);
        }
      });
    return () => controller.abort();
  }, [credential, path, identity, attempt]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current) setAttempt((n) => n + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  const data = result?.identity === identity ? result.value : null,
    coverage = data?.orilla.coverage;
  const volume = volumeMetrics.includes(metric),
    contribution = volume && ["count", "sum"].includes(measurement),
    title = volume ? "Volume insights" : "Quality insights";
  function chooseMetric(value: string) {
    const id = value as DataMetric;
    onQueryChange({
      ...query,
      metric: id,
      measurement:
        id === "views" || id === "unique_viewers"
          ? "count"
          : id === "playing_time"
            ? "sum"
            : "median",
    });
    setViews(null);
    setError("");
  }
  return (
    <section
      id="analytics-metric-analysis"
      className="analytics-section metric-analysis"
      aria-labelledby="metric-analysis-title"
    >
      <h2 id="metric-analysis-title">Comparisons and insights</h2>
      <p className="analytics-help">
        Uses the selected environment, video, and period. “Entire population”
        includes all groups in this scope.
      </p>
      <DataMetricCompare
        credential={credential}
        base={base}
        range={range}
        selection={selection}
        query={query.comparison}
        onQueryChange={(value) =>
          onQueryChange({ ...query, comparison: value })
        }
      />
      <div className="analytics-section-heading">
        <h3>{title}</h3>
        <button
          className="secondary"
          disabled={busy}
          onClick={() => setAttempt((n) => n + 1)}
        >
          Refresh insights
        </button>
      </div>
      <div className="metric-controls">
        <label>
          Insights metric
          <select
            value={metric}
            onChange={(e) => {
              chooseMetric(e.target.value);
            }}
          >
            {insightMetrics.map((id) => (
              <option key={id} value={id}>
                {metricNames[id]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Measurement
          <select
            value={measurement}
            onChange={(e) => {
              onQueryChange({
                ...query,
                measurement: e.target.value as typeof measurement,
              });
              setViews(null);
            }}
          >
            {measurements(metric).map((value) => (
              <option key={value} value={value}>
                {measurementNames[value]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {busy && (
        <p role="status">
          {data ? "Refreshing insights…" : "Loading insights…"}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          <button
            className="text-button"
            disabled={busy}
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry insights
          </button>
          {data && " The last query is shown."}
        </p>
      )}
      {data && coverage && (
        <>
          <p>
            {contribution ? "Population total" : "Population value"}:{" "}
            <strong>
              {metricValue(data.orilla.baseline, data.meta?.unit as string)}
            </strong>
          </p>
          <p className="analytics-help">
            {coverage.valid_metric_views} of {coverage.selected_views} views
            with valid data.
          </p>
          <p className="analytics-help">
            {volume
              ? contribution
                ? "Share shows each group's contribution to the total; it does not indicate quality. Groups from different dimensions overlap."
                : "The difference weights the group's value against the population using its valid data. A negative value indicates a longer duration than the population; it does not identify causes or quality. Groups from different dimensions overlap."
              : "Impact weights the difference from the population using the group's valid data. A negative value indicates a worse result; it does not identify the cause. Groups from different dimensions overlap."}
          </p>
          {metric === "unique_viewers" && (
            <p className="analytics-help">
              Viewers may appear in several groups of the same dimension. Their
              shares cannot be added together; unknown identities appear in
              coverage.
            </p>
          )}
          {volume && coverage.selected_views === 0 ? (
            <p>
              There are no completed views that started in the selected period.
            </p>
          ) : coverage.valid_metric_views === 0 ? (
            <p>
              There are no valid measurements for this metric. Missing data is
              not a result of zero.
            </p>
          ) : data.data.length === 0 ? (
            <p>There are no groups with available data.</p>
          ) : (
            <>
              <div
                className="analytics-table-wrap metric-table-wrap"
                tabIndex={0}
                aria-label={"Scroll " + title.toLowerCase()}
              >
                <table className="analytics-table metric-table">
                  <caption className="sr-only">{title}</caption>
                  <thead>
                    <tr>
                      <th>Dimension and group</th>
                      <th>Value</th>
                      <th>
                        {contribution
                          ? "Share"
                          : volume
                            ? "Weighted difference"
                            : "Weighted impact"}
                      </th>
                      <th>Valid data</th>
                      <th>Inspect</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.slice((page - 1) * 25, page * 25).map((row) => (
                      <tr
                        key={JSON.stringify([
                          row.filter_column,
                          row.filter_value,
                        ])}
                      >
                        <th scope="row">
                          {dimensionNames[row.filter_column] ??
                            row.filter_column}
                          <small>{cohortLabel(row.filter_value)}</small>
                        </th>
                        <td>
                          {metricValue(row.metric, data.meta?.unit as string)}
                        </td>
                        <td>
                          {contribution
                            ? row.orilla.metric_share === null ||
                              row.orilla.metric_share === undefined
                              ? "No share"
                              : metricValue(row.orilla.metric_share, "ratio")
                            : metricValue(
                                row.negative_impact_score,
                                data.meta?.unit as string,
                              )}
                        </td>
                        <td>
                          {row.orilla.valid_metric_views} of {row.total_views}
                        </td>
                        <td>
                          <button
                            className="text-button"
                            aria-label={
                              "Compare " + cohortLabel(row.filter_value)
                            }
                            onClick={() =>
                              setSelection({
                                dimension: row.filter_column,
                                value: row.filter_value,
                                nonce: ++nonce.current,
                              })
                            }
                          >
                            Compare
                          </button>
                          <button
                            className="text-button"
                            aria-label={
                              "View playbacks for " +
                              cohortLabel(row.filter_value)
                            }
                            onClick={() =>
                              setViews({
                                dimension: row.filter_column,
                                value: row.filter_value,
                                nonce: ++nonce.current,
                                aggregation:
                                  data.meta?.aggregation === "view_start"
                                    ? "view_start"
                                    : "view_end",
                                timeframe: [
                                  data.timeframe[0],
                                  data.timeframe[1],
                                ],
                                scope: identity,
                              })
                            }
                          >
                            View playbacks
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data.data.length > 25 && (
                <div className="analytics-pagination">
                  <button
                    className="secondary"
                    disabled={page === 1}
                    onClick={() => setPage((n) => n - 1)}
                  >
                    Previous insights page
                  </button>
                  <span>
                    Page {page} of {Math.ceil(data.data.length / 25)}
                  </span>
                  <button
                    className="secondary"
                    disabled={page * 25 >= data.data.length}
                    onClick={() => setPage((n) => n + 1)}
                  >
                    Next insights page
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {views?.scope === identity && (
        <MetricGroupViews
          key={JSON.stringify([views.nonce, credential, base])}
          credential={credential}
          base={base}
          group={views}
          onInspect={onInspect}
          onClose={() => setViews(null)}
        />
      )}
    </section>
  );
}
function MetricGroupViews({
  credential,
  base,
  group,
  onInspect,
  onClose,
}: {
  credential: string;
  base: string;
  group: GroupSelection;
  onInspect: (id: string, trigger: HTMLElement) => void;
  onClose: () => void;
}) {
  const [page, setPage] = useState(1),
    [attempt, setAttempt] = useState(0),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [data, setData] = useState<DataEnvelope<DataView[]> | null>(null);
  useEffect(() => {
    const controller = new AbortController(),
      q = new URLSearchParams(base);
    q.delete("timeframe[]");
    for (const t of group.timeframe) q.append("timeframe[]", String(t));
    q.set("limit", "25");
    q.set("page", String(page));
    q.set("aggregation", group.aggregation);
    withCohort(q, group.dimension, cohortToken(group.value));
    setBusy(true);
    setError("");
    setData(null);
    api<DataEnvelope<DataView[]>>(credential, "/v1/data/video-views?" + q, {
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(
            e.status === 400 && e.code === "invalid_timeframe"
              ? "The group's period has expired. Refresh insights and open the group again."
              : analysisFailure(e),
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [
    credential,
    base,
    group.dimension,
    group.value,
    group.aggregation,
    group.timeframe,
    page,
    attempt,
  ]);
  return (
    <section
      className="analytics-section"
      aria-label="Group views"
      aria-busy={busy}
    >
      <div className="analytics-section-heading">
        <h3>Views · {cohortLabel(group.value)}</h3>
        <button className="secondary" onClick={onClose}>
          Close group views
        </button>
      </div>
      <p className="analytics-help">
        {dimensionNames[group.dimension]} · Completed views that{" "}
        {group.aggregation === "view_start" ? "started" : "ended"} in the
        selected period and video.
      </p>
      {busy && <p role="status">Loading group views…</p>}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          <button
            className="text-button"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry group views
          </button>
        </p>
      )}
      {data &&
        (data.data.length === 0 ? (
          <p>There are no completed views for this group.</p>
        ) : (
          <div
            className="analytics-table-wrap metric-table-wrap"
            tabIndex={0}
            aria-label="Scroll group views"
          >
            <table className="analytics-table metric-table">
              <caption className="sr-only">Group views</caption>
              <thead>
                <tr>
                  <th>Video</th>
                  <th>Start</th>
                  <th>Watch time</th>
                  <th>Inspect</th>
                </tr>
              </thead>
              <tbody>
                {data.data.map((view) => (
                  <tr key={view.id}>
                    <th scope="row">
                      {view.video_title ?? view.video_id ?? "Untitled"}
                    </th>
                    <td>
                      {view.view_start
                        ? new Date(view.view_start).toLocaleString("en-US")
                        : "No date"}
                    </td>
                    <td>{metricValue(view.watch_time, "ms")}</td>
                    <td>
                      <button
                        className="text-button"
                        onClick={(e) => onInspect(view.id, e.currentTarget)}
                      >
                        View details
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {data && (page > 1 || (data.total_row_count ?? 0) > 25) && (
        <div className="analytics-pagination">
          <button
            className="secondary"
            disabled={busy || page === 1}
            onClick={() => setPage((n) => n - 1)}
          >
            Previous group page
          </button>
          <span>Page {page}</span>
          <button
            className="secondary"
            disabled={busy || page * 25 >= (data.total_row_count ?? 0)}
            onClick={() => setPage((n) => n + 1)}
          >
            Next group page
          </button>
        </div>
      )}
    </section>
  );
}
