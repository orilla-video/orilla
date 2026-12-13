import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type {
  DataAlertDestination,
  DataAlertRule,
} from "../../../../../packages/sdk/src/data-alerts";
import type { MonitoringMetric } from "../../../../../packages/sdk/src/data";
import { api } from "../../shared/api/asset-client";
import { json } from "../../shared/api/dashboard-client";

export const alertMetrics: Array<{
  id: MonitoringMetric;
  name: string;
  unit: "ratio" | "viewers" | "bps";
  below: boolean;
}> = [
  {
    id: "current-rebuffering-percentage",
    name: "Buffering",
    unit: "ratio",
    below: false,
  },
  {
    id: "video-startup-failure-percentage",
    name: "Startup failures",
    unit: "ratio",
    below: false,
  },
  {
    id: "playback-failure-percentage",
    name: "Playback failures",
    unit: "ratio",
    below: false,
  },
  {
    id: "exits-before-video-start",
    name: "Exits before playback starts",
    unit: "ratio",
    below: false,
  },
  {
    id: "current-concurrent-viewers",
    name: "Concurrent viewers",
    unit: "viewers",
    below: true,
  },
  {
    id: "current-average-bitrate",
    name: "Current average bitrate",
    unit: "bps",
    below: true,
  },
];
export const alertMetric = (id: string) =>
  alertMetrics.find((metric) => metric.id === id);
export function alertValue(value: number | null | undefined, id: string) {
  if (value == null) return "—";
  const unit = id === "failure_rate" ? "ratio" : alertMetric(id)?.unit;
  return (
    new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(
      value * (unit === "ratio" ? 100 : unit === "bps" ? 0.001 : 1),
    ) + (unit === "ratio" ? " %" : unit === "bps" ? " kbps" : "")
  );
}
export function alertError(error: unknown) {
  const e = error as { code?: string; status?: number };
  if (e.code === "version_conflict")
    return "The configuration changed. Reload it before saving again.";
  if (e.code === "rule_limit")
    return "This environment already has 50 rules. Delete one before creating another.";
  if (e.status === 400)
    return "Check the values, filters, and selected destinations.";
  if (e.status === 403)
    return "Your account does not have permission to save these changes.";
  return "Could not confirm the save. You can try again.";
}
export function AlertDestinations({
  destinations,
  selected,
  onChange,
  disabled = false,
}: {
  destinations: DataAlertDestination[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const all = [
    ...destinations,
    ...selected
      .filter(
        (id) => !destinations.some((destination) => destination.id === id),
      )
      .map((id) => ({
        id,
        display_name: "Deleted destination",
        enabled: false,
      })),
  ];
  return (
    <fieldset className="data-alert-destinations" disabled={disabled}>
      <legend>Webhook notifications</legend>
      {all.length === 0 ? (
        <p className="analytics-help">
          No destinations configured. You can add them in Webhooks.
        </p>
      ) : (
        all.map((destination) => (
          <label className="data-alert-checkbox" key={destination.id}>
            <input
              type="checkbox"
              checked={selected.includes(destination.id)}
              disabled={
                !destination.enabled && !selected.includes(destination.id)
              }
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, destination.id]
                    : selected.filter((id) => id !== destination.id),
                )
              }
            />
            <span>
              {destination.display_name}
              {!destination.enabled ? " · Unavailable" : ""}
              <small>{destination.id}</small>
            </span>
          </label>
        ))
      )}
      <p className="analytics-help">
        With no destinations selected, incidents are shown here without sending
        external notifications.
      </p>
    </fieldset>
  );
}
export function DataAlertForm({
  environmentId,
  rule,
  duplicate,
  destinations,
  onCancel,
  onSaved,
  onReload,
}: {
  environmentId: string;
  rule?: DataAlertRule;
  duplicate?: boolean;
  destinations: DataAlertDestination[];
  onCancel: () => void;
  onSaved: () => void;
  onReload: (rule: DataAlertRule) => void;
}) {
  const cfg = rule?.configuration;
  const [name, setName] = useState(
    duplicate ? (cfg?.name ?? "").slice(0, 112) + " (copy)" : (cfg?.name ?? ""),
  );
  const [metric, setMetric] = useState<MonitoringMetric>(
    cfg?.metric ?? "current-rebuffering-percentage",
  );
  const [threshold, setThreshold] = useState(
    String(
      (cfg?.threshold ?? 0.02) *
        (alertMetric(metric)?.unit === "ratio"
          ? 100
          : alertMetric(metric)?.unit === "bps"
            ? 0.001
            : 1),
    ),
  );
  const [direction, setDirection] = useState<"above" | "below">(
    cfg?.direction ?? "above",
  );
  const [interval, setIntervalValue] = useState(
      String(cfg?.interval_seconds ?? 60),
    ),
    [audience, setAudience] = useState(
      String(cfg?.minimum_concurrent_viewers ?? 0),
    ),
    [cooldown, setCooldown] = useState(String(cfg?.cooldown_seconds ?? 60));
  const [severity, setSeverity] = useState<"warning" | "alert">(
      cfg?.severity ?? "alert",
    ),
    [filters, setFilters] = useState(cfg?.filters.join("\n") ?? ""),
    [enabled, setEnabled] = useState(rule?.enabled ?? true),
    [selected, setSelected] = useState<string[]>([
      ...(cfg?.webhook_endpoint_ids ?? []),
    ]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const lifetime = useRef<AbortController | null>(null),
    saving = useRef(false),
    request = useRef<{ signature: string; id: string } | null>(null),
    nameField = useRef<HTMLInputElement | null>(null),
    help = useId();
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    nameField.current?.focus();
    return () => controller.abort();
  }, []);
  const selectedMetric = alertMetric(metric)!;
  async function submit(event: FormEvent) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setConflict(false);
    const body = {
      name,
      metric,
      threshold:
        Number(threshold) *
        (selectedMetric.unit === "ratio"
          ? 0.01
          : selectedMetric.unit === "bps"
            ? 1000
            : 1),
      direction,
      interval_seconds: Number(interval),
      minimum_concurrent_viewers: Number(audience),
      cooldown_seconds: Number(cooldown),
      severity,
      enabled,
      filters: filters.split("\n").filter((line) => line.trim().length > 0),
      webhook_endpoint_ids: selected,
    };
    const editing = rule && !duplicate;
    const signature = JSON.stringify(body);
    if (!request.current || request.current.signature !== signature)
      request.current = { signature, id: crypto.randomUUID() };
    try {
      await api(
        "session:" + environmentId,
        "/v1/data/alert-rules" + (editing ? "/" + rule.id : ""),
        {
          ...json(
            editing ? "PUT" : "POST",
            editing
              ? { ...body, version: rule.version }
              : { ...body, request_id: request.current.id },
          ),
          signal,
        },
      );
      if (!signal.aborted) onSaved();
    } catch (e) {
      if (!signal.aborted) {
        setError(alertError(e));
        setConflict((e as { code?: string }).code === "version_conflict");
      }
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function reload() {
    const signal = lifetime.current?.signal;
    if (!signal || !rule || signal.aborted) return;
    setBusy(true);
    try {
      const response = await api<{ data: DataAlertRule }>(
        "session:" + environmentId,
        "/v1/data/alert-rules/" + rule.id,
        { signal },
      );
      if (!signal.aborted) onReload(response.data);
    } catch (e) {
      if (!signal.aborted) setError(alertError(e));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className="data-alert-form"
      aria-label="Configure rule"
      onSubmit={(event) => void submit(event)}
      aria-busy={busy}
    >
      <h3>
        {rule && !duplicate
          ? "Edit rule"
          : duplicate
            ? "Duplicate rule"
            : "New rule"}
      </h3>
      <fieldset className="data-alert-fields" disabled={busy}>
        <label className="data-alert-wide">
          Rule name
          <input
            ref={nameField}
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          Metric
          <select
            value={metric}
            onChange={(event) => {
              const next = event.target.value as MonitoringMetric;
              setMetric(next);
              setDirection("above");
              setThreshold(
                alertMetric(next)?.unit === "ratio"
                  ? "2"
                  : alertMetric(next)?.unit === "bps"
                    ? "1000"
                    : "10",
              );
            }}
          >
            {alertMetrics.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Condition
          <select
            value={direction}
            onChange={(event) =>
              setDirection(event.target.value as "above" | "below")
            }
          >
            <option value="above">Above</option>
            {selectedMetric.below && <option value="below">Below</option>}
          </select>
        </label>
        <label>
          {selectedMetric.unit === "ratio"
            ? "Threshold (%)"
            : selectedMetric.unit === "bps"
              ? "Threshold (kbps)"
              : "Threshold (viewers)"}
          <input
            required
            type="number"
            min="0"
            max={selectedMetric.unit === "ratio" ? 100 : undefined}
            step="any"
            value={threshold}
            onChange={(event) => setThreshold(event.target.value)}
          />
        </label>
        <label>
          Persistence (seconds)
          <input
            required
            type="number"
            min="60"
            max="3600"
            step="5"
            value={interval}
            onChange={(event) => setIntervalValue(event.target.value)}
          />
        </label>
        <label>
          Minimum average audience
          <input
            required
            type="number"
            min="0"
            step="any"
            value={audience}
            onChange={(event) => setAudience(event.target.value)}
          />
        </label>
        <label>
          Cooldown after closure (seconds)
          <input
            required
            type="number"
            min="0"
            max="3600"
            step="5"
            value={cooldown}
            onChange={(event) => setCooldown(event.target.value)}
          />
        </label>
        <label>
          Severity
          <select
            value={severity}
            onChange={(event) =>
              setSeverity(event.target.value as "warning" | "alert")
            }
          >
            <option value="alert">Alert</option>
            <option value="warning">Warning</option>
          </select>
        </label>
        <label className="data-alert-checkbox">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          Rule enabled
        </label>
        <label className="data-alert-wide">
          Rule filters
          <textarea
            rows={3}
            value={filters}
            onChange={(event) => setFilters(event.target.value)}
            aria-describedby={help}
          />
        </label>
      </fieldset>
      <p id={help} className="analytics-help">
        With no filters, applies to all videos. Enter one dimension:value filter
        per line, for example video_id:lesson-1. Use ! to exclude.
      </p>
      <AlertDestinations
        destinations={destinations}
        selected={selected}
        onChange={setSelected}
        disabled={busy}
      />
      <p className="analytics-help">
        The condition must persist for the interval to open or close an
        incident. The average audience over the last 60 seconds must exceed the
        minimum; with insufficient data, an open incident stays open.
      </p>
      {rule && !duplicate && (
        <p className="analytics-help">
          Saving closes the active incident and retains its history.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          {conflict && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void reload()}
            >
              Reload rule
            </button>
          )}
        </p>
      )}
      <div className="data-alert-actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save rule"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
