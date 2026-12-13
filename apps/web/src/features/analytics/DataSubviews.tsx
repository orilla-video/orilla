import { BreakdownTable } from "./SubviewBreakdownTable";
import { useEffect, useId, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  SubviewType,
  SubviewTimeseriesResponse,
} from "../../../../../packages/sdk/src/data-subviews";
import { api } from "../../shared/api/asset-client";
import { DataSubviewCompare } from "./DataSubviewCompare";
import {
  qualityGroups,
  formatSubviewTime,
  subviewGroupLabel,
  subviewDate,
  subviewLiteral,
  subviewFailure,
} from "./data-subview-format";

export function DataSubviews({
  environmentId,
  videoId,
  timeframe,
  query: settings,
  onQueryChange,
}: {
  environmentId: string;
  videoId: string | null;
  timeframe: readonly string[];
  query: AnalyticsPanelQueries["subviews"];
  onQueryChange: (value: AnalyticsPanelQueries["subviews"]) => void;
}) {
  const credential = "session:" + environmentId;
  const { type, group, granularity, compareOpen } = settings;
  const [attempt, setAttempt] = useState(0),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [valuesPage, setValuesPage] = useState(1);
  const [result, setResult] = useState<{
      scope: string;
      value: SubviewTimeseriesResponse;
    } | null>(null),
    inflight = useRef(false);
  const base = new URLSearchParams();
  for (const value of timeframe) base.append("timeframe[]", value);
  if (videoId !== null)
    base.append("filters[]", "video_id:" + subviewLiteral(videoId));
  const baseQuery = base.toString(),
    query = new URLSearchParams(baseQuery);
  if (type === "rendition")
    for (const key of qualityGroups[group].keys)
      query.append("group_by[]", key);
  query.set("time_granularity", granularity);
  query.set("breakdown_value_limit", "10");
  const path = `/v1/data/subview-metrics/playing_time/${type}/breakdown-timeseries?${query}`,
    scope = JSON.stringify([credential, path]);
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    inflight.current = true;
    setLoading(true);
    setError("");
    api<SubviewTimeseriesResponse>(credential, path, { signal })
      .then((value) => {
        if (signal.aborted) return;
        if (value.orilla?.algorithm !== "orilla.subview-counters.v1")
          throw new Error("Unknown subview format.");
        setResult({ scope, value });
      })
      .catch((e) => {
        if (!signal.aborted) setError(subviewFailure(e));
      })
      .finally(() => {
        if (!signal.aborted) {
          inflight.current = false;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [credential, path, scope, attempt]);
  useEffect(() => {
    setValuesPage(1);
  }, [scope]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current) setAttempt((n) => n + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  const data = result?.scope === scope ? result.value : null,
    coverage = data?.orilla.coverage;
  const rows = data?.orilla.breakdown ?? [],
    keys = data?.meta.group_by ?? [];
  const page = Math.min(
    valuesPage,
    Math.max(1, Math.ceil((data?.data.length ?? 0) / 25)),
  );
  const complete = data ? Date.parse(data.meta.complete_through) : 0,
    pending = data ? complete < data.timeframe[1] * 1000 : false;
  return (
    <section
      id="analytics-subviews"
      className="analytics-section data-subviews"
      aria-labelledby="data-subviews-title"
      aria-busy={loading}
    >
      <div className="analytics-section-heading">
        <h2 id="data-subviews-title">Quality and mode</h2>
        <button
          className="secondary"
          disabled={loading}
          onClick={() => setAttempt((n) => n + 1)}
        >
          Refresh quality and mode
        </button>
      </div>
      <p className="analytics-help">
        View playing time by quality or mode. Uses the selected environment,
        video, and period; All covers the entire environment.
      </p>
      <div className="subview-controls">
        <label>
          Breakdown
          <select
            value={type}
            onChange={(e) =>
              onQueryChange({
                ...settings,
                type: e.target.value as SubviewType,
                comparison: { dimension: "video_id", search: "", values: [] },
              })
            }
          >
            <option value="rendition">Quality</option>
            <option value="playback_mode">Playback mode</option>
          </select>
        </label>
        {type === "rendition" && (
          <label>
            Group quality by
            <select
              value={group}
              onChange={(e) =>
                onQueryChange({
                  ...settings,
                  group: e.target.value as keyof typeof qualityGroups,
                })
              }
            >
              {Object.entries(qualityGroups).map(([value, option]) => (
                <option key={value} value={value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Intervals
          <select
            value={granularity}
            onChange={(e) =>
              onQueryChange({
                ...settings,
                granularity: e.target.value as "hour" | "day",
              })
            }
          >
            <option value="hour">Hourly</option>
            <option value="day">Daily</option>
          </select>
        </label>
      </div>
      {loading && (
        <p role="status">
          {data ? "Refreshing data…" : "Loading quality and mode…"}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          <button
            className="text-button"
            disabled={loading}
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry quality and mode
          </button>
          {data && " Data from the last query is shown."}
        </p>
      )}
      {data?.orilla.status === "no_views" && (
        <p>There are no completed views in this period.</p>
      )}
      {data?.orilla.status === "coverage_unavailable" && (
        <p>
          There are no usable playback intervals. Missing data is not zero
          playing time.
        </p>
      )}
      {data && coverage && (
        <>
          {data.orilla.status === "ready" && (
            <>
              <p className="subview-coverage">
                {coverage.excluded_views > 0 && (
                  <strong>Partial coverage. </strong>
                )}
                {coverage.usable_views} of {coverage.selected_views} views with
                usable data. Only completed views are included.
              </p>
              <p className="subview-total">
                Playing time:{" "}
                <strong>{formatSubviewTime(data.orilla.overall_ms)}</strong>
              </p>
              {coverage.unknown_group_ms > 0 && (
                <p className="analytics-help">
                  {formatSubviewTime(coverage.unknown_group_ms)} with{" "}
                  {type === "rendition"
                    ? "incomplete quality data"
                    : "unknown mode"}
                  . This time is included in the distribution.
                </p>
              )}
            </>
          )}
          {coverage.unplaced_views > 0 && (
            <p className="analytics-help">
              There is playing time without a reliable date in{" "}
              {coverage.unplaced_views}{" "}
              {coverage.unplaced_views === 1 ? "view" : "views"}; it is not
              included in this period's total.
            </p>
          )}
          <p className="analytics-help">
            Complete data through {subviewDate.format(complete)} UTC.{" "}
            {pending
              ? "The next interval may be partial; later hours are pending."
              : "The period's intervals are complete."}{" "}
            New data or corrections may update the result.
          </p>
          {data.orilla.status === "ready" && (
            <>
              <SubviewChart data={data} type={type} />
              <BreakdownTable rows={rows} keys={keys} />
              {rows.length === 0 && (
                <p>No playing time was recorded in intervals with data.</p>
              )}
              <details className="analytics-chart-values">
                <summary>View interval data</summary>
                <div
                  className="analytics-table-wrap"
                  tabIndex={0}
                  aria-label="Scroll interval times"
                >
                  <table className="analytics-table subview-times-table">
                    <caption className="sr-only">
                      Playing time by interval
                    </caption>
                    <thead>
                      <tr>
                        <th>Start (UTC)</th>
                        <th>Status</th>
                        <th>Total</th>
                        {rows.map((row) => (
                          <th key={row.breakdown_value}>
                            {subviewGroupLabel(row, keys)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.data
                        .slice((page - 1) * 25, page * 25)
                        .map((bucket) => (
                          <tr key={bucket.date}>
                            <td>
                              {subviewDate.format(Date.parse(bucket.date))}
                            </td>
                            <td>
                              {bucket.status === "complete"
                                ? "Complete"
                                : "Partial"}
                            </td>
                            <td>
                              {formatSubviewTime(
                                bucket.values.reduce(
                                  (sum, v) => sum + v.metric_value,
                                  0,
                                ),
                              )}
                            </td>
                            {rows.map((row) => (
                              <td key={row.breakdown_value}>
                                {formatSubviewTime(
                                  bucket.values.find(
                                    (v) =>
                                      v.breakdown_value === row.breakdown_value,
                                  )?.metric_value ?? 0,
                                )}
                              </td>
                            ))}
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
                {data.data.length > 25 && (
                  <div className="analytics-pagination">
                    <button
                      className="secondary"
                      disabled={page <= 1}
                      onClick={() => setValuesPage((n) => n - 1)}
                    >
                      Previous intervals page
                    </button>
                    <span>
                      Page {page} of {Math.ceil(data.data.length / 25)}
                    </span>
                    <button
                      className="secondary"
                      disabled={page * 25 >= data.data.length}
                      onClick={() => setValuesPage((n) => n + 1)}
                    >
                      Next intervals page
                    </button>
                  </div>
                )}
              </details>
            </>
          )}
        </>
      )}
      <div className="subview-compare-heading">
        <button
          className="secondary"
          aria-expanded={compareOpen}
          aria-controls="subview-comparison"
          onClick={() =>
            onQueryChange({ ...settings, compareOpen: !compareOpen })
          }
        >
          Compare values
        </button>
      </div>
      {compareOpen && (
        <DataSubviewCompare
          key={JSON.stringify([credential, type])}
          credential={credential}
          type={type}
          baseQuery={baseQuery}
          groupBy={type === "rendition" ? qualityGroups[group].keys : []}
          query={settings.comparison}
          onQueryChange={(value) =>
            onQueryChange({ ...settings, comparison: value })
          }
        />
      )}
    </section>
  );
}

function SubviewChart({
  data,
  type,
}: {
  data: SubviewTimeseriesResponse;
  type: SubviewType;
}) {
  const id = "subview-" + useId().replace(/[^\w-]/g, ""),
    rows = data.orilla.breakdown;
  const start = data.timeframe[0] * 1000,
    end = data.timeframe[1] * 1000,
    size = data.meta.time_granularity === "hour" ? 3600000 : 86400000;
  const maximum = Math.max(
    0,
    ...data.data.map((b) =>
      b.values.reduce((sum, v) => sum + v.metric_value, 0),
    ),
  );
  const x = (at: number) => ((at - start) / (end - start)) * 1000;
  const last = data.data.at(-1),
    knownEnd = last ? Math.min(end, Date.parse(last.date) + size) : start;
  const paint = (index: number) => `url(#${id}-${index})`,
    colors = ["var(--accent)", "var(--ink)", "var(--muted)"];
  return (
    <figure className="subview-plot">
      <div className="engagement-scale">
        <span>
          Playing time by{" "}
          {data.meta.time_granularity === "hour" ? "hour" : "day"}
        </span>
        <span>Scale maximum: {formatSubviewTime(maximum)}</span>
      </div>
      <svg
        viewBox="0 0 1000 180"
        preserveAspectRatio="none"
        role="img"
        aria-label={
          type === "rendition"
            ? "Playing time by quality"
            : "Playing time by mode"
        }
      >
        <desc>
          Groups are consistent across intervals. Pending later hours have a
          gray background; they are not zeros. See amounts and status in the
          interval table.
        </desc>
        <defs>
          {rows.map((row, index) => (
            <pattern
              key={row.breakdown_value}
              id={`${id}-${index}`}
              width={4 + Math.floor(index / 3) * 2}
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform={`rotate(${index % 2 ? 45 : -45})`}
            >
              <rect width="20" height="20" fill={colors[index % 3]} />
              {index >= 3 && (
                <path
                  d="M0 0V8"
                  stroke="var(--paper)"
                  strokeWidth={index >= 6 ? 2 : 1}
                />
              )}
            </pattern>
          ))}
        </defs>
        {knownEnd < end && (
          <rect
            x={x(knownEnd)}
            y="0"
            width={1000 - x(knownEnd)}
            height="180"
            fill="var(--line)"
          >
            <title>Pending intervals</title>
          </rect>
        )}
        {data.data.map((bucket) => {
          const at = Date.parse(bucket.date),
            left = x(Math.max(start, at)),
            width = Math.max(0.25, (x(Math.min(end, at + size)) - left) * 0.9);
          let bottom = 180;
          return (
            <g key={bucket.date}>
              {rows.map((row, index) => {
                const ms =
                    bucket.values.find(
                      (v) => v.breakdown_value === row.breakdown_value,
                    )?.metric_value ?? 0,
                  height = maximum ? (ms / maximum) * 176 : 0;
                bottom -= height;
                return (
                  <rect
                    key={row.breakdown_value}
                    x={left}
                    y={bottom}
                    width={width}
                    height={height}
                    fill={paint(index)}
                  >
                    <title>
                      {subviewGroupLabel(row, data.meta.group_by)} ·{" "}
                      {subviewDate.format(at)} UTC · {formatSubviewTime(ms)} ·{" "}
                      {bucket.status === "complete" ? "Complete" : "Partial"}
                    </title>
                  </rect>
                );
              })}
            </g>
          );
        })}
        <line x1="0" x2="1000" y1="179" y2="179" stroke="var(--line)" />
        {Date.parse(data.meta.complete_through) < end && (
          <line
            x1={x(Date.parse(data.meta.complete_through))}
            x2={x(Date.parse(data.meta.complete_through))}
            y1="0"
            y2="180"
            stroke="var(--ink)"
            strokeDasharray="4 3"
          />
        )}
      </svg>
      <figcaption>
        <span>{subviewDate.format(start)} UTC</span>
        <span>{subviewDate.format(end)} UTC</span>
      </figcaption>
      <ul className="subview-legend">
        {rows.map((row, index) => (
          <li key={row.breakdown_value}>
            <svg viewBox="0 0 16 12" aria-hidden="true">
              <rect width="16" height="12" fill={paint(index)} />
            </svg>
            <span>{subviewGroupLabel(row, data.meta.group_by)}</span>
          </li>
        ))}
        {knownEnd < end && (
          <li>
            <svg viewBox="0 0 16 12" aria-hidden="true">
              <rect width="16" height="12" fill="var(--line)" />
            </svg>
            <span>Pending</span>
          </li>
        )}
      </ul>
    </figure>
  );
}
