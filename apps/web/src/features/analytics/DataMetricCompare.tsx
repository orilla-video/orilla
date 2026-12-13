import { useEffect, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  DataComparisonResponse,
  DataEnvelope,
  DataComparisonGroup,
  DataMeasurement,
} from "../../../../../packages/sdk/src/data";
import { api } from "../../shared/api/asset-client";
import {
  dimensionNames,
  metricNames,
  measurementNames,
  metricValue,
  metricDelta,
  cohortToken,
  cohortLabel,
  selectedValue,
  withCohort,
  analysisFailure,
} from "./data-metric-format";
export type InsightSelection = {
  dimension: string;
  value: string | null;
  nonce: number;
};
export function DataMetricCompare({
  credential,
  base,
  range,
  selection,
  query,
  onQueryChange,
}: {
  credential: string;
  base: string;
  range: string;
  selection: InsightSelection | null;
  query: AnalyticsPanelQueries["analysis"]["comparison"];
  onQueryChange: (
    value: AnalyticsPanelQueries["analysis"]["comparison"],
  ) => void;
}) {
  const { dimension, a, b } = query;
  const [page, setPage] = useState(1),
    [options, setOptions] = useState<Array<string | null>>([]),
    [more, setMore] = useState(false),
    [catalogBusy, setCatalogBusy] = useState(true),
    [catalogError, setCatalogError] = useState(""),
    [catalogRetry, setCatalogRetry] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<{
      scope: string;
      a: DataComparisonResponse;
      b: DataComparisonResponse;
      aLabel: string;
      bLabel: string;
    } | null>(null),
    request = useRef<AbortController | null>(null),
    requestScope = useRef("");
  const scopeFor = (d: string, x: string, y: string) =>
    JSON.stringify([credential, base, range, d, x, y]);
  const scope = scopeFor(dimension, a, b);
  useEffect(() => {
    if (requestScope.current !== scope) {
      request.current?.abort();
      setBusy(false);
      setError("");
    }
  }, [scope]);
  useEffect(() => {
    setPage(1);
    setOptions([]);
  }, [dimension]);
  useEffect(() => () => request.current?.abort(), []);
  // Keep group drafts while invalidating results and paginated options for a new scope.
  useEffect(() => {
    request.current?.abort();
    setBusy(false);
    setResult(null);
    setError("");
    setPage(1);
    setOptions([]);
  }, [credential, base, range]);
  useEffect(() => {
    const controller = new AbortController(),
      q = new URLSearchParams(base);
    q.set("limit", "25");
    q.set("page", String(page));
    setCatalogBusy(true);
    setCatalogError("");
    api<DataEnvelope<Array<{ value: string | null }>>>(
      credential,
      "/v1/data/dimensions/" + encodeURIComponent(dimension) + "?" + q,
      { signal: controller.signal },
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setOptions((old) => [
          ...new Map(
            [...(page === 1 ? [] : old), ...data.data.map((r) => r.value)].map(
              (v) => [cohortToken(v), v],
            ),
          ).values(),
        ]);
        setMore(page * 25 < (data.total_row_count ?? 0));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setCatalogError(analysisFailure(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setCatalogBusy(false);
      });
    return () => controller.abort();
  }, [credential, base, dimension, page, catalogRetry]);
  function reset() {
    request.current?.abort();
    setBusy(false);
    setResult(null);
    setError("");
  }
  async function compare(nextA = a, nextB = b, nextDimension = dimension) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const startedScope = scopeFor(nextDimension, nextA, nextB);
    requestScope.current = startedScope;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const end = Math.ceil(Date.now() / 1000),
        seconds = (
          { "24:hours": 86400, "7:days": 604800, "30:days": 2592000 } as Record<
            string,
            number
          >
        )[range];
      const query = (token: string) => {
        const q = new URLSearchParams(base);
        q.delete("timeframe[]");
        q.append("timeframe[]", String(end - seconds));
        q.append("timeframe[]", String(end));
        withCohort(q, nextDimension, token);
        return q;
      };
      const values = await Promise.all(
        [nextA, nextB].map((token) =>
          api<DataComparisonResponse>(
            credential,
            "/v1/data/metrics/comparison?" + query(token),
            { signal: controller.signal },
          ),
        ),
      );
      if (!controller.signal.aborted)
        setResult({
          scope: startedScope,
          a: values[0],
          b: values[1],
          aLabel:
            nextA === "all"
              ? "Entire population"
              : cohortLabel(selectedValue(nextA)),
          bLabel: cohortLabel(selectedValue(nextB)),
        });
    } catch (e) {
      if (!controller.signal.aborted) setError(analysisFailure(e));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (selection) {
      const token = cohortToken(selection.value);
      if (selection.dimension !== dimension) {
        setPage(1);
        setOptions([]);
      }
      onQueryChange({
        ...query,
        dimension: selection.dimension,
        a: "all",
        b: token,
      });
      void compare("all", token, selection.dimension);
    }
  }, [selection?.nonce]);
  const choices = [
    ...new Map(
      [
        ...options,
        ...[a, b].filter((v) => v && v !== "all").map(selectedValue),
      ].map((v) => [cohortToken(v), v]),
    ).values(),
  ];
  const comparison = result?.scope === scope ? result : null;
  const noData =
    comparison &&
    comparison.a.data.every((m) => m.orilla.selected_views === 0) &&
    comparison.b.data.every((m) => m.orilla.selected_views === 0);
  return (
    <div className="metric-comparison" aria-busy={busy}>
      <h3>Compare groups</h3>
      <form
        className="metric-controls"
        onSubmit={(e) => {
          e.preventDefault();
          void compare();
        }}
      >
        <label>
          Group dimension
          <select
            value={dimension}
            onChange={(e) => {
              reset();
              onQueryChange({ dimension: e.target.value, a: "all", b: "" });
              setPage(1);
              setOptions([]);
            }}
          >
            {Object.entries(dimensionNames).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Group A
          <select
            value={a}
            onChange={(e) => {
              reset();
              onQueryChange({ ...query, a: e.target.value });
            }}
          >
            <option value="all">Entire population</option>
            {choices.map((value) => (
              <option key={cohortToken(value)} value={cohortToken(value)}>
                {cohortLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Group B
          <select
            value={b}
            onChange={(e) => {
              reset();
              onQueryChange({ ...query, b: e.target.value });
            }}
          >
            <option value="">Choose a group</option>
            {choices.map((value) => (
              <option key={cohortToken(value)} value={cohortToken(value)}>
                {cohortLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <button className="secondary" disabled={busy || !b || a === b}>
          {busy ? "Comparing…" : "Compare groups"}
        </button>
      </form>
      {catalogBusy && <p role="status">Loading values…</p>}
      {catalogError && (
        <p role="alert" className="error">
          {catalogError}{" "}
          <button
            className="text-button"
            onClick={() => setCatalogRetry((n) => n + 1)}
          >
            Retry values
          </button>
        </p>
      )}
      {more && (
        <button
          className="text-button"
          disabled={catalogBusy}
          onClick={() => setPage((n) => n + 1)}
        >
          More values
        </button>
      )}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          <button
            className="text-button"
            disabled={busy}
            onClick={() => void compare()}
          >
            Retry comparison
          </button>
        </p>
      )}
      {noData && <p>There are no completed views in the selected groups.</p>}
      {comparison && !noData && (
        <>
          <p className="analytics-help">
            The difference is B − A. Each measurement uses its population by
            start or end time; “No data” does not mean zero. Values include
            counts of views with valid data.
          </p>
          <ComparisonTable result={comparison} />
          <details className="analytics-chart-values">
            <summary>All measurements</summary>
            <ComparisonTable result={comparison} all />
          </details>
        </>
      )}
    </div>
  );
}
function ComparisonTable({
  result,
  all = false,
}: {
  result: {
    a: DataComparisonResponse;
    b: DataComparisonResponse;
    aLabel: string;
    bLabel: string;
  };
  all?: boolean;
}) {
  const rows = result.a.data.flatMap((group) => {
    const other = result.b.data.find((row) => row.metric === group.metric)!;
    return (
      all
        ? group.items
        : [
            group.items.find(
              (item) => item.measurement === group.orilla.measurement,
            ) ?? group.items[0],
          ]
    ).map((item) => ({
      group,
      other,
      item,
      otherValue: other.items.find((v) => v.measurement === item.measurement)
        ?.value,
    }));
  });
  const cell = (
    value: number | null | undefined,
    group: DataComparisonGroup,
    unit: string,
  ) => (
    <>
      {metricValue(value, unit)}
      <small>
        {group.orilla.valid_metric_views} of {group.orilla.selected_views} with
        data
      </small>
    </>
  );
  return (
    <div
      className="analytics-table-wrap metric-table-wrap"
      tabIndex={0}
      aria-label={all ? "Scroll all measurements" : "Scroll metric comparison"}
    >
      <table className="analytics-table metric-table">
        <caption className="sr-only">
          {all ? "All measurements" : "Metric comparison"}
        </caption>
        <thead>
          <tr>
            <th>Metric</th>
            <th>A · {result.aLabel}</th>
            <th>B · {result.bLabel}</th>
            <th>Difference B − A</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ group, other, item, otherValue }) => {
            const displayUnit =
              item.measurement === "count" ? "count" : group.orilla.unit;
            return (
              <tr key={group.metric + item.measurement}>
                <th scope="row">
                  {metricNames[group.metric]}
                  <small>
                    {measurementNames[item.measurement as DataMeasurement]}
                  </small>
                </th>
                <td>{cell(item.value, group, displayUnit)}</td>
                <td>{cell(otherValue, other, displayUnit)}</td>
                <td>{metricDelta(item.value, otherValue, displayUnit)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
