import { useEffect, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  DataAlertRule,
  DataAlertDestination,
  DataAnomalySettings,
  DataIncident,
} from "../../../../../packages/sdk/src/data-alerts";
import type { DataEnvelope } from "../../../../../packages/sdk/src/data";
import { api } from "../../shared/api/asset-client";
import { json } from "../../shared/api/dashboard-client";
import {
  AlertDestinations,
  DataAlertForm,
  alertMetric,
  alertValue,
  alertError,
} from "./DataAlertForm";
import { DataNotificationChannels } from "./DataNotificationChannels";

const number = new Intl.NumberFormat("en-US"),
  date = new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
  });
const time = (value: string | null) =>
  value ? date.format(Date.parse(value)) : "—";
const incidentStatus = {
  open: "Open",
  closed: "Closed",
  expired: "Expired",
};
const deliveryStatus = {
  queued: "Queued",
  retrying: "Retrying",
  delivered: "Delivered",
  paused: "Paused",
  cancelled: "Canceled",
  failed: "Failed",
  indeterminate: "Unconfirmed",
};
const reasons: Record<string, string> = {
  recovered: "Recovery confirmed",
  rule_edited: "Rule changed",
  rule_disabled: "Rule disabled",
  rule_deleted: "Rule deleted",
  inactive: "No new batch for eight days",
};
function ruleStatus(rule: DataAlertRule) {
  if (!rule.enabled) return "Disabled";
  if (rule.evaluation_error === "population_count_limit")
    return "View limit: narrow the filters";
  if (rule.evaluation_error) return "Evaluation failed; will retry";
  if (rule.state.open)
    return rule.state.recoverySince ? "Confirming recovery" : "Incident open";
  if (rule.state.violationSince !== null) return "Confirming violation";
  if (!rule.last_evaluation) return "Awaiting evaluation";
  return (
    (
      {
        healthy: "Within threshold",
        insufficient_audience: "Insufficient audience",
        no_data: "Insufficient data",
        cooldown: "Cooldown after closure",
        ignored: "Awaiting sample",
        violating: "To be confirmed",
      } as Record<string, string>
    )[rule.last_evaluation.state] ?? "Awaiting evaluation"
  );
}
type Catalogue = {
  rules: DataAlertRule[];
  settings: DataAnomalySettings;
  destinations: DataAlertDestination[];
};
export function DataAlerts({
  environmentId,
  canWrite,
  query,
  onQueryChange,
}: {
  environmentId: string;
  canWrite: boolean;
  query: AnalyticsPanelQueries["alerts"];
  onQueryChange: (value: AnalyticsPanelQueries["alerts"]) => void;
}) {
  const credential = "session:" + environmentId;
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null),
    [incidents, setIncidents] = useState<DataEnvelope<DataIncident[]> | null>(
      null,
    ),
    [loading, setLoading] = useState(true),
    [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0),
    [page, setPage] = useState(1);
  const [editor, setEditor] = useState<{
      key: string;
      rule?: DataAlertRule;
      duplicate?: boolean;
    } | null>(null),
    [confirm, setConfirm] = useState<DataAlertRule | null>(null),
    [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null),
    inflight = useRef(false),
    mutating = useRef(false),
    opener = useRef<HTMLElement | null>(null),
    title = useRef<HTMLHeadingElement | null>(null);
  const { status } = query;
  useEffect(() => {
    setPage(1);
    setIncidents(null);
    setSelected(null);
  }, [status]);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    inflight.current = true;
    setLoading(true);
    setLoadError("");
    const get = <T,>(path: string) =>
      api<T>(credential, "/v1/data/" + path, { signal });
    const query = new URLSearchParams({ page: String(page), limit: "25" });
    if (status !== "all") query.set("status", status);
    Promise.all([
      get<DataEnvelope<DataAlertRule[]>>("alert-rules"),
      get<{ data: DataAnomalySettings }>("anomaly-settings"),
      get<{ data: DataAlertDestination[] }>("alert-rules/destinations"),
      get<DataEnvelope<DataIncident[]>>("incidents?" + query),
    ])
      .then(([rules, settings, destinations, list]) => {
        if (!signal.aborted) {
          setCatalogue({
            rules: rules.data,
            settings: settings.data,
            destinations: destinations.data,
          });
          setIncidents(list);
        }
      })
      .catch(() => {
        if (!signal.aborted)
          setLoadError("Could not refresh alerts. Try again.");
      })
      .finally(() => {
        if (!signal.aborted) {
          inflight.current = false;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [environmentId, page, status, refresh]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current && !mutating.current)
        setRefresh((value) => value + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  function changed() {
    setActionError("");
    setConfirm(null);
    setRefresh((value) => value + 1);
  }
  function closeEditor() {
    setEditor(null);
    changed();
    queueMicrotask(() => title.current?.focus());
  }
  async function remove() {
    const signal = lifetime.current?.signal;
    if (!confirm || !signal || signal.aborted || mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setActionError("");
    try {
      await api(
        credential,
        "/v1/data/alert-rules/" + confirm.id + "?version=" + confirm.version,
        { method: "DELETE", signal },
      );
      if (!signal.aborted) changed();
    } catch (error) {
      if (!signal.aborted) {
        setActionError(alertError(error));
        setConfirm(null);
        setRefresh((value) => value + 1);
      }
    } finally {
      mutating.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <section
      id="analytics-alerts"
      className="analytics-section data-alerts"
      aria-labelledby="data-alerts-title"
    >
      <div className="analytics-section-heading">
        <h2 id="data-alerts-title" ref={title} tabIndex={-1}>
          Environment alerts
        </h2>
        <button
          className="secondary"
          disabled={loading || busy}
          onClick={changed}
        >
          Refresh alerts
        </button>
      </div>
      <p className="analytics-help">
        Rules monitor this environment with their own filters. Historical
        analytics video and period selections do not affect these alerts.
      </p>
      {loadError && (
        <p className="error" role="alert">
          {loadError}{" "}
          <button className="text-button" disabled={loading} onClick={changed}>
            Retry alerts
          </button>
        </p>
      )}
      {loading && !catalogue && <p role="status">Loading alerts…</p>}
      {catalogue && (
        <>
          <div className="data-alert-subheading">
            <h3>Threshold rules</h3>
            {canWrite && !editor && (
              <button
                className="secondary"
                onClick={() => setEditor({ key: crypto.randomUUID() })}
              >
                Create rule
              </button>
            )}
          </div>
          {editor && canWrite && (
            <DataAlertForm
              key={editor.key}
              environmentId={environmentId}
              rule={editor.rule}
              duplicate={editor.duplicate}
              destinations={catalogue.destinations}
              onCancel={closeEditor}
              onSaved={closeEditor}
              onReload={(rule) => setEditor({ key: crypto.randomUUID(), rule })}
            />
          )}
          {catalogue.rules.length === 0 ? (
            <p>There are no rules yet.</p>
          ) : (
            <div className="analytics-table-wrap">
              <table className="analytics-table data-alert-table">
                <caption className="sr-only">Environment alert rules</caption>
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Condition</th>
                    <th>Status</th>
                    {canWrite && <th>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {catalogue.rules.map((rule) => (
                    <tr key={rule.id}>
                      <td>
                        {rule.configuration.name}
                        <small>
                          {alertMetric(rule.configuration.metric)?.name ??
                            rule.configuration.metric}
                        </small>
                        {rule.configuration.filters.length > 0 && (
                          <small>
                            {rule.configuration.filters.join(" · ")}
                          </small>
                        )}
                      </td>
                      <td>
                        {rule.configuration.direction === "above"
                          ? "Above"
                          : "Below"}{" "}
                        {alertValue(
                          rule.configuration.threshold,
                          rule.configuration.metric,
                        )}
                        <small>
                          {rule.configuration.interval_seconds} s persistence
                        </small>
                      </td>
                      <td>
                        {ruleStatus(rule)}
                        {rule.last_evaluation && (
                          <small>
                            Latest value:{" "}
                            {alertValue(
                              rule.last_evaluation.sample.value,
                              rule.configuration.metric,
                            )}
                          </small>
                        )}
                      </td>
                      {canWrite && (
                        <td>
                          <div className="data-alert-actions">
                            <button
                              className="text-button"
                              disabled={busy || !!editor}
                              onClick={() =>
                                setEditor({ key: crypto.randomUUID(), rule })
                              }
                            >
                              Edit
                            </button>
                            <button
                              className="text-button"
                              disabled={busy || !!editor}
                              onClick={() =>
                                setEditor({
                                  key: crypto.randomUUID(),
                                  rule,
                                  duplicate: true,
                                })
                              }
                            >
                              Duplicate
                            </button>
                            <button
                              className="text-button danger"
                              disabled={busy || !!editor}
                              onClick={() => {
                                setActionError("");
                                setConfirm(rule);
                              }}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {confirm && canWrite && (
            <div className="notice">
              <p>
                Delete “{confirm.configuration.name}”? Its active incident will
                close and its history will be retained.
              </p>
              <div className="data-alert-actions">
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  Confirm deletion
                </button>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => setConfirm(null)}
                >
                  Cancel deletion
                </button>
              </div>
            </div>
          )}
          {actionError && (
            <p className="error" role="alert">
              {actionError}
            </p>
          )}
          <AnomalyConfiguration
            key={environmentId}
            settings={catalogue.settings}
            destinations={catalogue.destinations}
            environmentId={environmentId}
            canWrite={canWrite}
            onSaved={changed}
          />
          <DataNotificationChannels
            key={"channels:" + environmentId}
            environmentId={environmentId}
            canWrite={canWrite}
            refresh={refresh}
            onSaved={changed}
          />
          <div className="data-alert-subheading">
            <h3>Incidents</h3>
            <label>
              Show incidents
              <select
                value={status}
                onChange={(event) => {
                  onQueryChange({
                    status: event.target.value as typeof status,
                  });
                  setPage(1);
                  setIncidents(null);
                  setSelected(null);
                }}
              >
                <option value="open">Open</option>
                <option value="all">All</option>
                <option value="closed">Closed</option>
                <option value="expired">Expired</option>
              </select>
            </label>
          </div>
          {loading && !incidents ? (
            <p role="status">Loading incidents…</p>
          ) : incidents?.data.length === 0 ? (
            <p>There are no incidents in this selection.</p>
          ) : (
            incidents && (
              <div className="analytics-table-wrap">
                <table className="analytics-table data-alert-table">
                  <caption className="sr-only">Incident history</caption>
                  <thead>
                    <tr>
                      <th>Incident</th>
                      <th>Status</th>
                      <th>Start</th>
                      <th>Observed views</th>
                      <th>Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {incidents.data.map((incident) => (
                      <tr key={incident.id}>
                        <td>
                          {incident.description}
                          <small>
                            {incident.orilla.kind === "anomaly"
                              ? "Orilla detector"
                              : incident.severity === "alert"
                                ? "Threshold alert"
                                : "Threshold warning"}
                          </small>
                        </td>
                        <td>{incidentStatus[incident.status]}</td>
                        <td>{time(incident.started_at)}</td>
                        <td>{number.format(incident.affected_views)}</td>
                        <td>
                          <button
                            className="text-button"
                            aria-label={"View incident " + incident.description}
                            onClick={(event) => {
                              opener.current = event.currentTarget;
                              setSelected(incident.id);
                            }}
                          >
                            View incident
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}
          {(page > 1 || (incidents?.total_row_count ?? 0) > 25) && (
            <div className="analytics-pagination">
              <button
                className="secondary"
                disabled={page <= 1 || loading}
                onClick={() => {
                  setIncidents(null);
                  setPage((value) => value - 1);
                }}
              >
                Previous incidents page
              </button>
              <span>Page {page}</span>
              <button
                className="secondary"
                disabled={
                  page * 25 >= (incidents?.total_row_count ?? 0) || loading
                }
                onClick={() => {
                  setIncidents(null);
                  setPage((value) => value + 1);
                }}
              >
                Next incidents page
              </button>
            </div>
          )}
          {selected && (
            <IncidentDetail
              key={selected}
              environmentId={environmentId}
              id={selected}
              refresh={refresh}
              onClose={() => {
                setSelected(null);
                queueMicrotask(() =>
                  opener.current?.isConnected
                    ? opener.current.focus()
                    : title.current?.focus(),
                );
              }}
            />
          )}
        </>
      )}
    </section>
  );
}

function AnomalyConfiguration({
  settings,
  destinations,
  environmentId,
  canWrite,
  onSaved,
}: {
  settings: DataAnomalySettings;
  destinations: DataAlertDestination[];
  environmentId: string;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const [enabled, setEnabled] = useState(settings.enabled),
    [selected, setSelected] = useState(settings.webhook_endpoint_ids),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const dirty = useRef(false),
    lifetime = useRef<AbortController | null>(null),
    saving = useRef(false),
    version = useRef(settings.version);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!dirty.current) {
      setEnabled(settings.enabled);
      setSelected(settings.webhook_endpoint_ids);
      version.current = settings.version;
    }
  }, [settings]);
  async function save() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api<{ data: DataAnomalySettings }>(
        "session:" + environmentId,
        "/v1/data/anomaly-settings",
        {
          ...json("PUT", {
            enabled,
            version: version.current,
            webhook_endpoint_ids: selected,
          }),
          signal,
        },
      );
      if (!signal.aborted) {
        dirty.current = false;
        version.current = result.data.version;
        setEnabled(result.data.enabled);
        setSelected(result.data.webhook_endpoint_ids);
        setNotice(
          result.data.enabled ? "Detector enabled" : "Detector disabled",
        );
        onSaved();
      }
    } catch (e) {
      if (!signal.aborted) setError(alertError(e));
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  const warmup =
    settings.enabled &&
    !settings.streams.some(
      (stream) =>
        stream.last_bucket &&
        ["normal", "warning", "alert"].includes(
          stream.last_bucket.assessment.state,
        ),
    );
  return (
    <section
      className="data-alert-anomalies"
      aria-labelledby="data-alert-anomalies-title"
    >
      <h3 id="data-alert-anomalies-title">Anomaly detector</h3>
      <p className="analytics-help">
        Compares known failures with environment history using Orilla's own
        calculation. Uses batches of 1,000 views per environment and 100 per
        title; requires at least 1,000 previous views for comparison.
      </p>
      <label className="data-alert-checkbox">
        <input
          type="checkbox"
          aria-label="Anomaly detector"
          checked={enabled}
          disabled={!canWrite || busy}
          onChange={(event) => {
            dirty.current = true;
            setEnabled(event.target.checked);
            setNotice("");
          }}
        />
        Enable failure detector
      </label>
      {canWrite && (
        <details>
          <summary>Detector destinations</summary>
          <AlertDestinations
            destinations={destinations}
            selected={selected}
            disabled={busy}
            onChange={(ids) => {
              dirty.current = true;
              setSelected(ids);
            }}
          />
        </details>
      )}
      {canWrite && (
        <button
          className="secondary"
          disabled={busy || !dirty.current}
          onClick={() => void save()}
        >
          {busy ? "Saving detector…" : "Save detector"}
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            onClick={() => {
              dirty.current = false;
              setEnabled(settings.enabled);
              setSelected(settings.webhook_endpoint_ids);
              version.current = settings.version;
              setError("");
              onSaved();
            }}
          >
            Reload detector
          </button>
        </p>
      )}
      <p className="analytics-help">
        {!settings.enabled
          ? "Disabled"
          : settings.evaluation_error
            ? "Processing failed; will retry"
            : warmup
              ? "Warming up: no comparable batches yet."
              : "History available for comparison."}{" "}
        Processed views: {number.format(BigInt(settings.consumed_views))}.
      </p>
      {settings.has_more && (
        <p className="analytics-help">
          Catching up on retained views. Batch times indicate when they were
          processed.
        </p>
      )}
      {settings.enabled && settings.unknown_outcomes_pending && (
        <p className="analytics-help">
          Partial coverage: views with unknown outcomes are awaiting
          classification. They are not counted as successful views.
        </p>
      )}
      {(settings.title_capacity_exceeded ||
        Number(settings.skipped_title_views) > 0) && (
        <p className="analytics-help">
          Partial title coverage: up to 256 active titles are monitored. Views
          omitted by title: {settings.skipped_title_views}. The environment
          batch is retained.
        </p>
      )}
      <p className="analytics-help">
        Saving changes closes open incidents and resets pending batches; history
        is retained.
      </p>
    </section>
  );
}

function IncidentDetail({
  environmentId,
  id,
  refresh,
  onClose,
}: {
  environmentId: string;
  id: string;
  refresh: number;
  onClose: () => void;
}) {
  const [incident, setIncident] = useState<DataIncident | null>(null),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => heading.current?.focus(), []);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    api<DataEnvelope<DataIncident>>(
      "session:" + environmentId,
      "/v1/data/incidents/" + id,
      { signal: controller.signal },
    )
      .then((result) => {
        if (!controller.signal.aborted) setIncident(result.data);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Could not retrieve the incident. Try again.");
      });
    return () => controller.abort();
  }, [environmentId, id, refresh, retry]);
  return (
    <section
      className="admin-section data-alert-detail"
      aria-labelledby="data-alert-detail-title"
    >
      <div className="analytics-section-heading">
        <h3 id="data-alert-detail-title" ref={heading} tabIndex={-1}>
          Incident details
        </h3>
        <button className="secondary" onClick={onClose}>
          Close details
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            onClick={() => setRetry((value) => value + 1)}
          >
            Retry details
          </button>
        </p>
      )}
      {!incident && !error && <p role="status">Loading details…</p>}
      {incident && (
        <>
          <h4>{incident.description}</h4>
          <p>
            {incidentStatus[incident.status]} ·{" "}
            {incident.severity === "alert" ? "Alert" : "Warning"}
            {incident.orilla.resolution_reason
              ? " · " +
                (reasons[incident.orilla.resolution_reason] ??
                  "Closure confirmed")
              : ""}
          </p>
          <dl className="data-alert-evidence">
            <div>
              <dt>Current value</dt>
              <dd>
                {alertValue(incident.measured_value, incident.measurement)}
              </dd>
            </div>
            <div>
              <dt>Threshold at opening</dt>
              <dd>{alertValue(incident.threshold, incident.measurement)}</dd>
            </div>
            <div>
              <dt>Observed peak</dt>
              <dd>
                {alertValue(incident.orilla.peak_value, incident.measurement)}
              </dd>
            </div>
            <div>
              <dt>Observed views</dt>
              <dd>{number.format(incident.affected_views)}</dd>
            </div>
            <div>
              <dt>Start</dt>
              <dd>{time(incident.started_at)}</dd>
            </div>
            <div>
              <dt>Opening confirmed</dt>
              <dd>{time(incident.orilla.detected_at)}</dd>
            </div>
            <div>
              <dt>Recovery or closure</dt>
              <dd>{time(incident.resolved_at)}</dd>
            </div>
            <div>
              <dt>Closure confirmed</dt>
              <dd>{time(incident.orilla.closed_at)}</dd>
            </div>
          </dl>
          <p className="analytics-help">
            Unique views observed during the violation; concurrent viewers are
            not added together. The latest sample contains{" "}
            {number.format(incident.sample_size)} views.
          </p>
          {incident.orilla.configuration.filters instanceof Array &&
            incident.orilla.configuration.filters.length > 0 && (
              <p className="analytics-help">
                Filters at opening:{" "}
                {incident.orilla.configuration.filters.join(" · ")}
              </p>
            )}
          {incident.orilla.kind === "anomaly" && (
            <p className="analytics-help">
              Orilla detector.{" "}
              {incident.orilla.known_failed_views === null
                ? ""
                : `${number.format(incident.orilla.known_failed_views)} known failures in anomalous batches.`}{" "}
              Times reflect processing, including catchup on retained data.
            </p>
          )}
          <h4>Notifications</h4>
          {incident.orilla.notifications.length === 0 ? (
            <p>No available destinations were selected for this transition.</p>
          ) : (
            <ul className="data-alert-notifications">
              {incident.orilla.notifications.map((notification) => (
                <li key={notification.id}>
                  <strong>{deliveryStatus[notification.status]}</strong> ·{" "}
                  {notification.transition === "opened"
                    ? "Opening"
                    : notification.transition === "closed"
                      ? "Closure"
                      : "Expiration"}{" "}
                  · {notification.attempts} attempts
                  <small>
                    Last attempt: {time(notification.last_attempt_at)}
                    {notification.last_status
                      ? " · HTTP " + notification.last_status
                      : ""}
                  </small>
                  {notification.status === "indeterminate" && (
                    <small>
                      The attempt started but its outcome was not confirmed; the
                      notification may have arrived. It is not retried
                      automatically after twelve attempts.
                    </small>
                  )}
                </li>
              ))}
            </ul>
          )}
          <h4>Direct channels</h4>
          {!incident.orilla.channel_notifications?.length ? (
            <p>There are no direct notifications for this incident.</p>
          ) : (
            <ul className="data-alert-notifications">
              {incident.orilla.channel_notifications.map((n) => (
                <li key={n.id}>
                  <strong>
                    {n.status === "delivered"
                      ? "Accepted by provider"
                      : n.status === "failed"
                        ? "Acceptance unconfirmed"
                        : deliveryStatus[n.status]}
                  </strong>{" "}
                  · {n.name} ·{" "}
                  {n.type === "email"
                    ? "Email"
                    : n.type === "slack"
                      ? "Slack"
                      : "PagerDuty"}{" "}
                  ·{" "}
                  {n.transition === "opened"
                    ? "Opening"
                    : n.transition === "closed"
                      ? "Closure"
                      : "Expiration"}
                  <small>
                    {n.attempts} attempts · Last attempt:{" "}
                    {time(n.last_attempt_at)}
                    {n.last_status ? " · HTTP " + n.last_status : ""}
                  </small>
                  {n.status === "indeterminate" && (
                    <small>
                      The attempt's outcome was not confirmed; the notification
                      may have arrived.
                    </small>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
