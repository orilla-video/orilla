import { useEffect, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  SubviewType,
  SubviewDimensionsResponse,
  SubviewDimensionValue,
  SubviewComparisonGroup,
  SubviewEnvelope,
} from "../../../../../packages/sdk/src/data-subviews";
import { api } from "../../shared/api/asset-client";
import { BreakdownTable } from "./SubviewBreakdownTable";
import {
  formatSubviewTime,
  subviewDimensionLabels,
  subviewFailure,
} from "./data-subview-format";

type Selection = { value: string; label: string };
const valueLabel = (row: SubviewDimensionValue) =>
  row.orilla.is_missing
    ? "No data (missing)"
    : JSON.stringify(row.orilla.display_value);
export function DataSubviewCompare({
  credential,
  type,
  baseQuery,
  groupBy,
  query,
  onQueryChange,
}: {
  credential: string;
  type: SubviewType;
  baseQuery: string;
  groupBy: readonly string[];
  query: AnalyticsPanelQueries["subviews"]["comparison"];
  onQueryChange: (
    value: AnalyticsPanelQueries["subviews"]["comparison"],
  ) => void;
}) {
  const { dimension, search } = query;
  const [dimensions, setDimensions] = useState<string[]>([]),
    [draft, setDraft] = useState(search),
    [page, setPage] = useState(1),
    [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState<{
      key: string;
      data: SubviewDimensionValue[];
      total_row_count: number;
    } | null>(null),
    [loading, setLoading] = useState(false),
    [catalogError, setCatalogError] = useState("");
  const selected: Selection[] = query.values.map((value) => ({
    value,
    label:
      value === "__empty__"
        ? "No data (missing)"
        : JSON.stringify(value.startsWith("\\") ? value.slice(1) : value),
  }));
  const [result, setResult] = useState<{
      scope: string;
      body: SubviewEnvelope<SubviewComparisonGroup[]>;
      labels: Selection[];
    } | null>(null),
    [comparing, setComparing] = useState(false),
    [error, setError] = useState("");
  const action = useRef<AbortController | null>(null),
    groupKey = JSON.stringify(groupBy),
    selectionKey = JSON.stringify(selected.map((v) => v.value)),
    scope = JSON.stringify([
      credential,
      type,
      baseQuery,
      dimension,
      groupKey,
      selectionKey,
    ]);
  const catalogQuery = new URLSearchParams(baseQuery);
  catalogQuery.set("limit", "25");
  catalogQuery.set("page", String(page));
  if (search) catalogQuery.set("query", search);
  const catalogPath = `/v1/data/subview-metrics/${type}/dimensions/${encodeURIComponent(dimension)}?${catalogQuery}`;
  useEffect(() => {
    setPage(1);
  }, [baseQuery]);
  useEffect(() => {
    setDraft(search);
    setPage(1);
  }, [dimension, search]);
  useEffect(() => {
    const controller = new AbortController();
    api<SubviewDimensionsResponse>(
      credential,
      `/v1/data/subview-metrics/${type}/dimensions`,
      { signal: controller.signal },
    )
      .then((body) => {
        if (!controller.signal.aborted)
          setDimensions([...body.data.view, ...body.data.subview]);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setCatalogError(subviewFailure(e));
      });
    return () => controller.abort();
  }, [credential, type, attempt]);
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    setLoading(true);
    setCatalogError("");
    api<SubviewEnvelope<SubviewDimensionValue[]>>(credential, catalogPath, {
      signal,
    })
      .then((body) => {
        if (!signal.aborted)
          setCatalog({
            key: catalogPath,
            data: body.data,
            total_row_count: body.total_row_count ?? 0,
          });
      })
      .catch((e) => {
        if (!signal.aborted) setCatalogError(subviewFailure(e));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [credential, catalogPath, attempt]);
  useEffect(() => {
    action.current?.abort();
    setComparing(false);
    setResult(null);
    setError("");
    return () => action.current?.abort();
  }, [scope]);
  const data = catalog?.key === catalogPath ? catalog : null,
    applied = result?.scope === scope ? result : null;
  function choose(row: SubviewDimensionValue) {
    const values = query.values.includes(row.value)
      ? query.values.filter((v) => v !== row.value)
      : query.values.length < 4
        ? [...query.values, row.value]
        : query.values;
    onQueryChange({ ...query, values });
  }
  async function compare() {
    if (!selected.length) return;
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    setComparing(true);
    setError("");
    const query = new URLSearchParams(baseQuery);
    query.set("dimension", dimension);
    for (const value of selected) query.append("values[]", value.value);
    if (type === "rendition")
      for (const key of groupBy) query.append("group_by[]", key);
    query.set("breakdown_value_limit", "10");
    try {
      const body = await api<SubviewEnvelope<SubviewComparisonGroup[]>>(
        credential,
        `/v1/data/subview-metrics/playing_time/${type}/comparison?${query}`,
        { signal: controller.signal },
      );
      if (!controller.signal.aborted)
        setResult({ scope, body, labels: [...selected] });
    } catch (e) {
      if (!controller.signal.aborted) setError(subviewFailure(e));
    } finally {
      if (!controller.signal.aborted) setComparing(false);
    }
  }
  return (
    <section
      id="subview-comparison"
      className="subview-comparison"
      aria-labelledby="subview-comparison-title"
    >
      <h3 id="subview-comparison-title">Compare values</h3>
      <p className="analytics-help">
        Choose up to four values. The comparison uses the same video and period;
        it runs when you apply your selection.
      </p>
      <div className="subview-controls">
        <label>
          Comparison dimension
          <select
            value={dimension}
            onChange={(e) => {
              onQueryChange({
                dimension: e.target.value,
                search: "",
                values: [],
              });
              setPage(1);
              setDraft("");
            }}
          >
            {[...new Set(["video_id", dimension, ...dimensions])].map(
              (value) => (
                <option key={value} value={value}>
                  {subviewDimensionLabels[value] ?? value}
                </option>
              ),
            )}
          </select>
        </label>
        <form
          className="subview-search"
          onSubmit={(e) => {
            e.preventDefault();
            onQueryChange({ ...query, search: draft });
            setPage(1);
            setAttempt((n) => n + 1);
          }}
        >
          <label>
            Search values
            <input
              value={draft}
              maxLength={512}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          <button className="secondary" disabled={loading}>
            Search values
          </button>
        </form>
      </div>
      {loading && <p role="status">Loading values…</p>}
      {catalogError && (
        <p role="alert" className="error">
          {catalogError}{" "}
          <button
            className="text-button"
            disabled={loading}
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry values
          </button>
        </p>
      )}
      {data && (
        <>
          {data.data.length === 0 ? (
            <p>There are no values with playing time in this search.</p>
          ) : (
            <div
              className="analytics-table-wrap"
              tabIndex={0}
              aria-label="Scroll comparison values"
            >
              <table className="analytics-table subview-catalog">
                <caption className="sr-only">
                  Values available for comparison
                </caption>
                <thead>
                  <tr>
                    <th>Select</th>
                    <th>Value</th>
                    <th>Playing time</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.map((row) => {
                    const checked = selected.some((v) => v.value === row.value);
                    return (
                      <tr key={row.value}>
                        <td>
                          <label className="subview-check">
                            <input
                              type="checkbox"
                              aria-label={"Compare " + valueLabel(row)}
                              checked={checked}
                              disabled={!checked && selected.length === 4}
                              onChange={() => choose(row)}
                            />
                          </label>
                        </td>
                        <th scope="row">{valueLabel(row)}</th>
                        <td>{formatSubviewTime(row.playing_time)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {(data.total_row_count > 25 || page > 1) && (
            <div className="analytics-pagination">
              <button
                className="secondary"
                disabled={page <= 1 || loading}
                onClick={() => setPage((n) => n - 1)}
              >
                Previous comparison values page
              </button>
              <span>
                Page {page} of{" "}
                {Math.max(page, Math.ceil(data.total_row_count / 25))}
              </span>
              <button
                className="secondary"
                disabled={page * 25 >= data.total_row_count || loading}
                onClick={() => setPage((n) => n + 1)}
              >
                Next comparison values page
              </button>
            </div>
          )}
        </>
      )}
      <p className="analytics-help">
        {selected.length} of 4 values selected. Quoted values are literal; No
        data indicates a missing value.
      </p>
      {selected.length > 0 && (
        <ul className="subview-selections">
          {selected.map((value) => (
            <li key={value.value}>
              <span>{value.label}</span>
              <button
                className="text-button"
                aria-label={"Remove " + value.label}
                onClick={() =>
                  onQueryChange({
                    ...query,
                    values: query.values.filter((v) => v !== value.value),
                  })
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        className="secondary"
        disabled={!selected.length || comparing}
        onClick={() => void compare()}
      >
        Apply comparison
      </button>
      {comparing && <p role="status">Loading comparison…</p>}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            disabled={comparing}
            onClick={() => void compare()}
          >
            Retry comparison
          </button>
        </p>
      )}
      {applied && (
        <div className="subview-comparison-results">
          <h3>Comparison applied</h3>
          {applied.body.orilla.status === "coverage_unavailable" && (
            <p>There are no usable intervals for this comparison.</p>
          )}
          {applied.body.data.map((item) => {
            const label =
              applied.labels.find((v) => v.value === item.dimension_value)
                ?.label ?? JSON.stringify(item.dimension_value);
            return (
              <section
                key={item.dimension_value}
                className="subview-comparison-result"
                aria-label={"Comparison: " + label}
              >
                <h4>{label}</h4>
                {item.values.length ? (
                  <BreakdownTable
                    rows={item.values}
                    keys={applied.body.meta.group_by ?? []}
                    caption={"Distribution of " + label}
                  />
                ) : (
                  <p>No time data for this value with the selected filters.</p>
                )}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
